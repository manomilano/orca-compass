import { randomBytes } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheDir } from '../paths.js';
import { holds, processAlive, retryTransient, sleepSync, tryLock, unlock, type LockOptions } from '../system/filelock.js';
import {
  AGENT_IDS, COST_TIERS, DEMANDS, TIERS,
  type AgentId, type Confidence, type CostTier, type Decision, type Demand, type Effort, type HistoryConfig, type Needs, type QuotaStatus,
  type RouteRequest, type RouteSelection, type Tier,
} from '../types.js';
import { EFFORT_LADDER } from './effort.js';
import { NEEDS } from './needs.js';
import { displayPool } from './quota.js';
import type { ReleaseOutcome } from './reservations.js';

// Local history of routing decisions (on by default, opt-out via `history disable`). Lives beside
// `reservations.json` in the cache folder, uses the same exclusive lock and atomic temp-file rename pattern,
// prunes on every write and read so the file stays bounded, and never costs a route when it cannot be locked,
// read or written.

export const HISTORY_FILE = 'history.json';
/** Single set-aside copy of an unreadable history file; a later set-aside replaces it. */
export const CORRUPT_HISTORY_FILE = `${HISTORY_FILE}.corrupt`;
export const HISTORY_LOCK_FILE = 'history.lock';
/** Bounded lock wait so a contended or stuck lock never delays routing for long. */
export const HISTORY_LOCK_WAIT_MS = 2_000;
/** A lock of another host, or one naming no owner, is taken over once it is this old. */
export const HISTORY_STALE_LOCK_MS = 20_000;
/** A lock of a live process on this host is respected this long before takeover. */
export const HISTORY_LIVE_OWNER_MAX_MS = 30_000;
const COMMIT_ATTEMPTS = 3;
const DAY_MS = 86_400_000;
/** Temp or retired-lock artifacts older than this (or owned by a dead local process) are swept under the lock. */
const ORPHAN_TEMP_AGE_MS = 60_000;
const ORPHAN_DEAD_LOCK_AGE_MS = 5_000;

export interface HistoryLockTiming {
  waitMs?: number;
  staleMs?: number;
  liveOwnerMaxMs?: number;
  alive?: LockOptions['alive'];
}

export type HistoryLaunchState = 'unknown' | 'confirmed' | 'refused';
export type HistoryOutcome = ReleaseOutcome;

const LAUNCH_STATES: readonly HistoryLaunchState[] = ['unknown', 'confirmed', 'refused'];
const OUTCOMES: readonly HistoryOutcome[] = ['completed', 'cancelled', 'failed-before-launch'];
const SELECTIONS: readonly RouteSelection[] = ['automatic', 'preferred', 'use'];
const DECISION_STATUSES: readonly Decision['status'][] = ['ok', 'decide', 'none'];
const CONFIDENCES: readonly Confidence[] = ['high', 'medium', 'low'];
const QUOTA_STATUSES: readonly QuotaStatus[] = ['available', 'caution', 'high', 'reserved', 'exhausted', 'unknown'];

export interface HistoryRequest {
  tier?: Tier;
  needs?: Needs;
  demand?: Demand;
  effort?: Effort;
  agents?: AgentId[];
  excludeAgents?: AgentId[];
  use?: { agent: AgentId; model: string };
}

export interface HistoryResult {
  status: Decision['status'];
  agent: AgentId | null;
  model: string | null;
  effort: Effort | null;
  costTier: CostTier | null;
  confidence: Confidence | null;
  selection: RouteSelection | null;
}

export interface HistoryQuotaBucket {
  pool: string;
  window: 'session' | 'long';
  windowMinutes: number | null;
  reported: number | null;
  reserved: number;
  buffer: number;
  prospective: number | null;
  elapsed: number | null;
  score: number | null;
  binding: boolean;
}

export interface HistoryQuota {
  status: QuotaStatus;
  binding: string | null;
  score: number | null;
  buckets: HistoryQuotaBucket[];
}

export interface HistoryAlternative {
  agent: AgentId;
  model: string;
  effort: Effort | null;
  costTier: CostTier;
  confidence: Confidence;
  blocked: boolean;
  reason: string;
}

export interface HistorySkipped {
  agent: AgentId;
  model?: string;
  reason: string;
}

export interface HistoryRecord {
  id: string;
  at: number;
  request: HistoryRequest;
  result: HistoryResult;
  quota: HistoryQuota | null;
  reasons: string[];
  warnings: string[];
  alternatives: HistoryAlternative[];
  skipped: HistorySkipped[];
  reservationId: string | null;
  dispatchId: string | null;
  launch: HistoryLaunchState | null;
  outcome: HistoryOutcome | null;
  endedAt: number | null;
}

export interface HistoryStore {
  version: 1;
  enabledAt: number | null;
  records: HistoryRecord[];
}

export interface HistoryInfo {
  recovered?: string;
}

export class HistoryError extends Error {}
export class HistoryLockError extends HistoryError {}

const emptyStore = (): HistoryStore => ({ version: 1, enabledAt: null, records: [] });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const MAX_DATE_MS = 8_640_000_000_000_000;
const validEpoch = (v: unknown): v is number => finite(v) && Math.abs(v) <= MAX_DATE_MS;
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';
const nullableNum = (v: unknown): number | null | undefined => (v === null ? null : finite(v) ? v : undefined);
const nullableEpoch = (v: unknown): number | null | undefined => (v === null ? null : validEpoch(v) ? v : undefined);
const nullableStr = (v: unknown): string | null | undefined => (v === null ? null : nonEmpty(v) ? v : undefined);

export const newDecisionId = (): string => `dec_${randomBytes(6).toString('hex')}`;

// --- sanitization & identifier validation ---------------------------------------------------

/** Known agent aliases accepted for typo suggestions; anything else unknown is redacted. */
const KNOWN_AGENT_ALIASES = new Set(['cursor-agent', 'agy', 'claude-code']);
/** Model id such as `claude-sonnet-5-5`, `openai/gpt-6.1-sol`, or `gemma4:12b`: no leading slash, double slash, backslash, email or whitespace. */
const SAFE_MODEL_ID = /^(?![\\/]|~[\\/]|[a-zA-Z]:[\\/])(?!.*\/\/)[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
/** Dispatch / reservation id: plain identifier characters only, never a path, email or whitespace. */
const SAFE_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
/** Allowlisted pool label characters: plain words, spaces, digits, and safe separators (never paths or URLs). */
const SAFE_POOL_LABEL = /^(?!.*\/\/)[a-zA-Z0-9][a-zA-Z0-9 _().+/&-]{0,63}$/;

const TIER_REASON_LINE = /^task tier (?:light|daily|advanced|frontier): /;
const QUOTED_ABS_PATH_SINGLE = /'(?:[A-Za-z]:[\\/][^']*|\\\\[^\\']+\\[^']*|\/\/[^/'\s]+\/[^']*|~[\\/][^']*|file:\/\/[^']*|\/[A-Za-z0-9._~-][^']*)'/g;
const QUOTED_ABS_PATH_DOUBLE = /"(?:[A-Za-z]:[\\/][^"]*|\\\\[^\\"]+\\[^"]*|\/\/[^/"\s]+\/[^"]*|~[\\/][^"]*|file:\/\/[^"]*|\/[A-Za-z0-9._~-][^"]*)"/g;
const QUOTED_ABS_PATH_TICK = /`(?:[A-Za-z]:[\\/][^`]*|\\\\[^\\`]+\\[^`]*|\/\/[^/`\s]+\/[^`]*|~[\\/][^`]*|file:\/\/[^`]*|\/[A-Za-z0-9._~-][^`]*)`/g;
const FILE_URL = /\bfile:\/\/[^"'`,;)}\]><|\r\n]+/gi;
/** Unquoted absolute paths consume to the end of the line or closing quote/delimiter so spaces, parens and commas inside folder/user names never leak their tail. */
const UNC_PATH = /\\\\[^\s\\"`<>|\r\n]+\\[^"`<>|\r\n]*/g;
const SLASH_UNC_PATH = /(^|[\s"'`(\[=,<{|])(?<![A-Za-z0-9]:)\/\/[^\s/"'`<>|\r\n]+\/[^"`<>|\r\n]*/g;
const WIN_ABS_PATH = /\b[A-Za-z]:[\\/][^"`<>|\r\n]*/g;
const HOME_PATH = /(^|[\s"'`(\[=:,<{|>])~[\\/][^"`<>|\r\n]*/g;
const POSIX_ABS_PATH = /(^|[\s"'`(\[=:,<{|>])\/[A-Za-z0-9._~-][^"`<>|\r\n]*/g;

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER_AUTH = /\bBearer\s+[^\s"'`,;)}\]><|\r\n]{6,}/gi;
/** Case-sensitive Basic/Token/Digest credentials require a single credential-shaped token so ordinary prose ("access token expired", "basic models") stays readable. */
const AUTH_SCHEME = /\b(?:Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{16,}/g;
const HEADER_SECRET = /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*[^\r\n]+/gi;
const ACCOUNT_ID_PREFIX = /(?<![A-Za-z0-9])(?:acct|org|usr|cus)_[A-Za-z0-9_-]{4,}/gi;
const TOKEN_PREFIX = /(?<![A-Za-z0-9])(?:sk-(?:ant-|proj-|live-|test-)[A-Za-z0-9._~+/=-]{6,}|sk_(?:live|test)_[A-Za-z0-9._~+/=-]{6,}|rk_(?:live|test)_[A-Za-z0-9._~+/=-]{6,}|pk_(?:live|test)_[A-Za-z0-9._~+/=-]{6,}|gh[pousr]_[A-Za-z0-9._~+/=-]{6,}|github_pat_[A-Za-z0-9._~+/=-]{6,}|AIza[A-Za-z0-9._~+/=-]{6,}|xox[baprs]-[A-Za-z0-9._~+/=-]{6,}|AKIA[A-Za-z0-9._~+/=-]{6,}|glpat-[A-Za-z0-9._~+/=-]{6,}|ya29\.[A-Za-z0-9._~+/=-]{6,}|(?:sk-|xai-|hf_|gsk_|npm_)[A-Za-z0-9]{12,}(?![A-Za-z0-9-]))/g;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SECRET_KEYWORD = '(?:[A-Za-z0-9_-]*(?:api[_-]?key|apikey|access[_-]?key|private[_-]?key|signing[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|bearer[_-]?token|authorization|credential|password|passwd|secret|token|cookie|account[_-]?id|user[_-]?id|org[_-]?id|subject|email|username))';
const SECRET_ASSIGNMENT = new RegExp(`(?<![A-Za-z0-9])(["']?)${SECRET_KEYWORD}\\1\\s*[:=]\\s*(?:"[^"]*"|'[^']*'|[^,;)}\\r\\n]+)`, 'gi');
const ENV_ASSIGNMENT = /(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]{2,}=(?:"[^"]*"|'[^']*'|[^\s,;)}\]\r\n]+)/g;
const RAW_LAUNCH_CMD = /\borca\s+orchestration\s+worker-start\b[\s\S]*/gi;
const RAW_PROMPT_FLAG = /--(?:spec|tier-reason|prompt|task)(?:\s*=|\s+)(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi;

const hasSecretOrToken = (s: string): boolean => {
  TOKEN_PREFIX.lastIndex = 0;
  ACCOUNT_ID_PREFIX.lastIndex = 0;
  JWT.lastIndex = 0;
  EMAIL.lastIndex = 0;
  return TOKEN_PREFIX.test(s) || ACCOUNT_ID_PREFIX.test(s) || JWT.test(s) || EMAIL.test(s);
};

export function sanitizeKnownAgentId(id: string): AgentId | undefined {
  const trimmed = id.trim().toLowerCase();
  return AGENT_IDS.includes(trimmed) ? trimmed : undefined;
}

export function sanitizeModelId(id: string): string | undefined {
  if (!SAFE_MODEL_ID.test(id)) return undefined;
  if (hasSecretOrToken(id)) return undefined;
  if (sanitizeTextCore(id) !== id) return undefined;
  return id;
}

export function sanitizeDispatchId(id: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  if (!SAFE_IDENTIFIER.test(id) || hasSecretOrToken(id)) return undefined;
  return id;
}

export function sanitizeReservationId(id: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  if (!SAFE_IDENTIFIER.test(id) || hasSecretOrToken(id)) return undefined;
  return id;
}

/**
 * Redacts untrusted CLI flag values echoed in prose (`unknown agent "<raw>" in --agent`,
 * `--use <agent>/<raw>: ...`) when the value is not a valid known identifier.
 */
function redactFlagEchoes(text: string): string {
  return text
    .replace(/\bunknown agent "([^"]*)" in (--(?:exclude-)?agent)\b/g, (_m, raw: string, flag: string) => {
      const lower = raw.trim().toLowerCase();
      const safe = AGENT_IDS.includes(lower) || KNOWN_AGENT_ALIASES.has(lower);
      return `unknown agent "${safe ? raw : '[redacted]'}" in ${flag}`;
    })
    .replace(/^--use\s+([\s\S]+?)(?=: (?:not available|quota exhausted)\b)/g, (_m, spec: string) => {
      const slash = spec.indexOf('/');
      if (slash <= 0 || slash === spec.length - 1) return '--use [redacted]';
      const agent = sanitizeKnownAgentId(spec.slice(0, slash));
      const model = sanitizeModelId(spec.slice(slash + 1));
      return agent && model ? `--use ${agent}/${model}` : '--use [redacted]';
    })
    .replace(/^--use\s+([\s\S]+?)(?=: )/g, (_m, spec: string) => {
      const slash = spec.indexOf('/');
      if (slash <= 0 || slash === spec.length - 1) return '--use [redacted]';
      const agent = sanitizeKnownAgentId(spec.slice(0, slash));
      const model = sanitizeModelId(spec.slice(slash + 1));
      return agent && model ? `--use ${agent}/${model}` : '--use [redacted]';
    })
    .replace(/--use\s+([^\s:;,)]+)/g, (_m, spec: string) => {
      const slash = spec.indexOf('/');
      if (slash <= 0 || slash === spec.length - 1) return '--use [redacted]';
      const agent = sanitizeKnownAgentId(spec.slice(0, slash));
      const model = sanitizeModelId(spec.slice(slash + 1));
      return agent && model ? `--use ${agent}/${model}` : '--use [redacted]';
    });
}

/**
 * Reduces opaque external diagnostic suffixes (Orca/provider errors, discovery notes, refusal messages) to a
 * safe category whenever sanitization touched them, preventing partial-redaction tail leaks.
 */
function reduceOpaqueDiagnostics(raw: string, sanitized: string): string {
  const reduced = (prefix: string): string => `${prefix}: [redacted]`;
  for (const prefix of ['not signed in or unavailable', 'no models']) {
    if (raw.startsWith(`${prefix}: `)) {
      const rawTail = raw.slice(prefix.length + 2);
      const cleanTail = sanitizeTextCore(rawTail);
      return cleanTail !== rawTail ? reduced(prefix) : `${prefix}: ${cleanTail}`;
    }
  }
  const refused = /^(refused by [a-z0-9_-]+ [0-9a-z]+ ago): ([\s\S]*)$/i.exec(raw);
  if (refused) {
    const cleanTail = sanitizeTextCore(refused[2]!);
    return cleanTail !== refused[2]! ? reduced(refused[1]!) : `${refused[1]!}: ${cleanTail}`;
  }
  const unknownUsage = /^(usage of [a-z0-9_-]+ is unknown): ([\s\S]*)$/i.exec(raw);
  if (unknownUsage) {
    const tail = unknownUsage[2]!;
    const suffixMatch = /(; routed without a (?:complete )?quota check)$/.exec(tail);
    const note = suffixMatch ? tail.slice(0, -suffixMatch[1]!.length) : tail;
    const cleanNote = sanitizeTextCore(note);
    const safeNote = cleanNote !== note ? '[redacted]' : cleanNote;
    return `${unknownUsage[1]!}: ${safeNote}${suffixMatch ? suffixMatch[1]! : ''}`;
  }
  const usageParens = /^(usage unknown) \(([\s\S]*)\)$/i.exec(raw);
  if (usageParens) {
    const cleanInner = sanitizeTextCore(usageParens[2]!);
    return cleanInner !== usageParens[2]! ? `${usageParens[1]!} ([redacted])` : `${usageParens[1]!} (${cleanInner})`;
  }
  const noQuota = /^((?:.+? )?no quota data) \(([\s\S]*)\)([^()]*)$/i.exec(raw);
  if (noQuota) {
    const cleanInner = sanitizeTextCore(noQuota[2]!);
    const safeInner = cleanInner !== noQuota[2]! ? '[redacted]' : cleanInner;
    return `${sanitizeTextCore(noQuota[1]!)} (${safeInner})${sanitizeTextCore(noQuota[3]!)}`;
  }
  return sanitized;
}

function sanitizeTextCore(input: string): string {
  return redactFlagEchoes(input)
    .replace(RAW_LAUNCH_CMD, '[redacted]')
    .replace(RAW_PROMPT_FLAG, '[redacted]')
    .replace(QUOTED_ABS_PATH_SINGLE, "'[redacted]'")
    .replace(QUOTED_ABS_PATH_DOUBLE, '"[redacted]"')
    .replace(QUOTED_ABS_PATH_TICK, '`[redacted]`')
    .replace(FILE_URL, '[redacted]')
    .replace(UNC_PATH, '[redacted]')
    .replace(SLASH_UNC_PATH, '$1[redacted]')
    .replace(WIN_ABS_PATH, '[redacted]')
    .replace(HOME_PATH, '$1[redacted]')
    .replace(POSIX_ABS_PATH, '$1[redacted]')
    .replace(HEADER_SECRET, '[redacted]')
    .replace(BEARER_AUTH, '[redacted]')
    .replace(AUTH_SCHEME, '[redacted]')
    .replace(JWT, '[redacted]')
    .replace(TOKEN_PREFIX, '[redacted]')
    .replace(ACCOUNT_ID_PREFIX, '[redacted]')
    .replace(SECRET_ASSIGNMENT, '[redacted]')
    .replace(ENV_ASSIGNMENT, '[redacted]')
    .replace(EMAIL, '[redacted]');
}

/**
 * Sanitizes text before it can enter `history.json`: redacts raw launch commands, prompt flags, absolute paths
 * (including unquoted paths with spaces), emails, tokens, Basic/Bearer credentials, JSON/prefixed secret fields,
 * and environment assignments, while preserving normal routing explanations (`--use claude/model`, `$4.00/M`,
 * `low/medium/high`, `coding=high`).
 */
export function sanitizeText(input: string): string {
  const sanitized = sanitizeTextCore(input);
  return reduceOpaqueDiagnostics(input, sanitized);
}

export function sanitizePoolName(pool: string): string {
  const label = displayPool(pool).trim();
  if (!SAFE_POOL_LABEL.test(label) || hasSecretOrToken(label)) return 'pool';
  const clean = sanitizeTextCore(label).trim();
  return clean !== label || clean === '' || clean.includes('[redacted]') ? 'pool' : clean;
}

/** Builds a sanitized, immutable history record from a route decision as it was made. */
export function buildHistoryRecord(
  req: RouteRequest,
  decision: Decision,
  selection: RouteSelection | undefined,
  now: number,
  id: string = newDecisionId(),
): HistoryRecord {
  const agents = req.agents?.map(sanitizeKnownAgentId).filter((a): a is AgentId => a !== undefined);
  const excludeAgents = req.excludeAgents?.map(sanitizeKnownAgentId).filter((a): a is AgentId => a !== undefined);
  const useAgent = req.use ? sanitizeKnownAgentId(req.use.agent) : undefined;
  const useModel = req.use ? sanitizeModelId(req.use.model) : undefined;
  const request: HistoryRequest = {
    ...(req.tier !== undefined ? { tier: req.tier } : { needs: { ...req.needs! } }),
    ...(req.demand !== undefined ? { demand: req.demand } : {}),
    ...(req.effort !== undefined ? { effort: req.effort } : {}),
    ...(agents && agents.length > 0 ? { agents } : {}),
    ...(excludeAgents && excludeAgents.length > 0 ? { excludeAgents } : {}),
    ...(useAgent && useModel ? { use: { agent: useAgent, model: useModel } } : {}),
  };

  const ok = decision.status === 'ok' && decision.route !== undefined;
  const resultAgent = ok ? sanitizeKnownAgentId(decision.route!.agent) ?? null : null;
  const resultModel = ok ? sanitizeModelId(decision.route!.model) ?? null : null;
  const result: HistoryResult = {
    status: decision.status,
    agent: resultAgent,
    model: resultModel,
    effort: ok ? decision.route!.effort : null,
    costTier: ok ? decision.tier ?? null : null,
    confidence: ok ? decision.confidence ?? null : null,
    selection: ok ? selection ?? null : null,
  };

  let quota: HistoryQuota | null = null;
  if (decision.quota) {
    const bindingId = decision.quota.binding;
    const buckets: HistoryQuotaBucket[] = decision.quota.buckets.map((b) => ({
      pool: sanitizePoolName(b.pool),
      window: b.kind,
      windowMinutes: b.windowMinutes,
      reported: b.reported,
      reserved: b.reserved,
      buffer: b.buffer,
      prospective: b.prospective,
      elapsed: b.elapsed,
      score: b.score,
      binding: bindingId !== null && b.id === bindingId,
    }));
    const bindingBucket = buckets.find((b) => b.binding);
    quota = {
      status: decision.quota.status,
      binding: bindingBucket?.pool ?? null,
      score: decision.quota.score,
      buckets,
    };
  }

  const skipped: HistorySkipped[] = decision.skipped.map((s) => {
    const agent = sanitizeKnownAgentId(s.agent) ?? 'unknown';
    const model = s.model !== undefined ? (sanitizeModelId(s.model) ?? '[redacted]') : undefined;
    return {
      agent,
      ...(model !== undefined ? { model } : {}),
      reason: sanitizeText(s.reason),
    };
  });

  const unsafeUseLiteral = req.use && (!useAgent || !useModel) ? `--use ${req.use.agent}/${req.use.model}` : undefined;
  const scrubLine = (line: string): string => {
    const replaced = unsafeUseLiteral ? line.split(unsafeUseLiteral).join('--use [redacted]') : line;
    return sanitizeText(replaced);
  };
  const rebuiltSkippedLine = skipped.length > 0
    ? `skipped: ${skipped.map((s) => `${s.agent}${s.model ? ` ${s.model}` : ''} (${s.reason})`).join(', ')}`
    : undefined;

  const tierReasonLine = req.tierReason ? `task tier ${decision.requestedTier}: ${req.tierReason}` : undefined;
  const reasons = decision.reasons
    .filter((line) => line !== tierReasonLine && !TIER_REASON_LINE.test(line))
    .map((line) => (line.startsWith('skipped: ') ? (rebuiltSkippedLine ?? 'skipped: none') : scrubLine(line)));
  const warnings = decision.warnings.map((line) => scrubLine(line));
  const alternatives: HistoryAlternative[] = decision.alternatives
    .map((a): HistoryAlternative | undefined => {
      const agent = sanitizeKnownAgentId(a.agent);
      const model = sanitizeModelId(a.model);
      if (!agent || !model) return undefined;
      return {
        agent,
        model,
        effort: a.effort,
        costTier: a.tier,
        confidence: a.confidence,
        blocked: a.blocked,
        reason: scrubLine(a.reason),
      };
    })
    .filter((a): a is HistoryAlternative => a !== undefined);

  return {
    id,
    at: now,
    request,
    result,
    quota,
    reasons,
    warnings,
    alternatives,
    skipped,
    reservationId: sanitizeReservationId(decision.reservation?.id) ?? null,
    dispatchId: null,
    launch: ok ? 'unknown' : null,
    outcome: null,
    endedAt: null,
  };
}

// --- parsing & serialization ----------------------------------------------------------------

function parseNeedsObj(v: unknown): Needs | undefined {
  if (!isObj(v)) return undefined;
  if (!NEEDS.includes(v.coding as Needs['coding']) || !NEEDS.includes(v.agentic as Needs['agentic']) || !NEEDS.includes(v.reasoning as Needs['reasoning'])) {
    return undefined;
  }
  return { coding: v.coding as Needs['coding'], agentic: v.agentic as Needs['agentic'], reasoning: v.reasoning as Needs['reasoning'] };
}

function parseRequest(v: unknown): HistoryRequest | undefined {
  if (!isObj(v)) return undefined;
  const tier = v.tier !== undefined ? (TIERS.includes(v.tier as Tier) ? (v.tier as Tier) : undefined) : undefined;
  const needs = v.needs !== undefined ? parseNeedsObj(v.needs) : undefined;
  if ((tier === undefined) === (needs === undefined)) return undefined;
  const out: HistoryRequest = tier !== undefined ? { tier } : { needs: needs! };
  if (v.demand !== undefined) {
    if (!DEMANDS.includes(v.demand as Demand)) return undefined;
    out.demand = v.demand as Demand;
  }
  if (v.effort !== undefined) {
    if (!EFFORT_LADDER.includes(v.effort as Effort)) return undefined;
    out.effort = v.effort as Effort;
  }
  if (v.agents !== undefined) {
    if (!Array.isArray(v.agents) || !v.agents.every(nonEmpty)) return undefined;
    out.agents = [...v.agents];
  }
  if (v.excludeAgents !== undefined) {
    if (!Array.isArray(v.excludeAgents) || !v.excludeAgents.every(nonEmpty)) return undefined;
    out.excludeAgents = [...v.excludeAgents];
  }
  if (v.use !== undefined) {
    if (!isObj(v.use) || !nonEmpty(v.use.agent) || !nonEmpty(v.use.model)) return undefined;
    out.use = { agent: v.use.agent, model: v.use.model };
  }
  return out;
}

function parseResult(v: unknown): HistoryResult | undefined {
  if (!isObj(v) || !DECISION_STATUSES.includes(v.status as Decision['status'])) return undefined;
  const agent = nullableStr(v.agent);
  const model = nullableStr(v.model);
  const effort = v.effort === null ? null : EFFORT_LADDER.includes(v.effort as Effort) ? (v.effort as Effort) : undefined;
  const costTier = v.costTier === null ? null : COST_TIERS.includes(v.costTier as CostTier) ? (v.costTier as CostTier) : undefined;
  const confidence = v.confidence === null ? null : CONFIDENCES.includes(v.confidence as Confidence) ? (v.confidence as Confidence) : undefined;
  const selection = v.selection === null ? null : SELECTIONS.includes(v.selection as RouteSelection) ? (v.selection as RouteSelection) : undefined;
  if (agent === undefined || model === undefined || effort === undefined || costTier === undefined || confidence === undefined || selection === undefined) {
    return undefined;
  }
  return { status: v.status as Decision['status'], agent, model, effort, costTier, confidence, selection };
}

function parseQuotaBucket(v: unknown): HistoryQuotaBucket | undefined {
  if (!isObj(v) || !nonEmpty(v.pool) || (v.window !== 'session' && v.window !== 'long')) return undefined;
  const windowMinutes = nullableNum(v.windowMinutes);
  const reported = nullableNum(v.reported);
  const prospective = nullableNum(v.prospective);
  const elapsed = nullableNum(v.elapsed);
  const score = nullableNum(v.score);
  if (windowMinutes === undefined || reported === undefined || !finite(v.reserved) || !finite(v.buffer)
    || prospective === undefined || elapsed === undefined || score === undefined || typeof v.binding !== 'boolean') {
    return undefined;
  }
  return { pool: v.pool, window: v.window, windowMinutes, reported, reserved: v.reserved, buffer: v.buffer, prospective, elapsed, score, binding: v.binding };
}

function parseQuota(v: unknown): HistoryQuota | null | undefined {
  if (v === null) return null;
  if (!isObj(v) || !QUOTA_STATUSES.includes(v.status as QuotaStatus) || !Array.isArray(v.buckets)) return undefined;
  const binding = nullableStr(v.binding);
  const score = nullableNum(v.score);
  if (binding === undefined || score === undefined) return undefined;
  const buckets = v.buckets.map(parseQuotaBucket);
  if (buckets.some((b) => b === undefined)) return undefined;
  return { status: v.status as QuotaStatus, binding, score, buckets: buckets as HistoryQuotaBucket[] };
}

function parseAlternative(v: unknown): HistoryAlternative | undefined {
  if (!isObj(v) || !nonEmpty(v.agent) || !nonEmpty(v.model) || !COST_TIERS.includes(v.costTier as CostTier)
    || !CONFIDENCES.includes(v.confidence as Confidence) || typeof v.blocked !== 'boolean' || typeof v.reason !== 'string') {
    return undefined;
  }
  const effort = v.effort === null ? null : EFFORT_LADDER.includes(v.effort as Effort) ? (v.effort as Effort) : undefined;
  if (effort === undefined) return undefined;
  return { agent: v.agent, model: v.model, effort, costTier: v.costTier as CostTier, confidence: v.confidence as Confidence, blocked: v.blocked, reason: v.reason };
}

function parseSkipped(v: unknown): HistorySkipped | undefined {
  if (!isObj(v) || !nonEmpty(v.agent) || typeof v.reason !== 'string') return undefined;
  if (v.model !== undefined && !nonEmpty(v.model)) return undefined;
  return { agent: v.agent, ...(v.model !== undefined ? { model: v.model } : {}), reason: v.reason };
}

function parseRecord(v: unknown): HistoryRecord | undefined {
  if (!isObj(v) || !nonEmpty(v.id) || !validEpoch(v.at)) return undefined;
  const request = parseRequest(v.request);
  const result = parseResult(v.result);
  const quota = parseQuota(v.quota);
  if (!request || !result || quota === undefined) return undefined;
  if (!Array.isArray(v.reasons) || !v.reasons.every((s) => typeof s === 'string')) return undefined;
  if (!Array.isArray(v.warnings) || !v.warnings.every((s) => typeof s === 'string')) return undefined;
  if (!Array.isArray(v.alternatives) || !Array.isArray(v.skipped)) return undefined;
  const alternatives = v.alternatives.map(parseAlternative).filter((a): a is HistoryAlternative => a !== undefined);
  const skipped = v.skipped.map(parseSkipped).filter((s): s is HistorySkipped => s !== undefined);
  const reservationId = nullableStr(v.reservationId);
  const dispatchId = nullableStr(v.dispatchId);
  const launch = v.launch === null ? null : LAUNCH_STATES.includes(v.launch as HistoryLaunchState) ? (v.launch as HistoryLaunchState) : undefined;
  const outcome = v.outcome === null ? null : OUTCOMES.includes(v.outcome as HistoryOutcome) ? (v.outcome as HistoryOutcome) : undefined;
  const endedAt = nullableEpoch(v.endedAt);
  if (reservationId === undefined || dispatchId === undefined || launch === undefined || outcome === undefined || endedAt === undefined) return undefined;
  return {
    id: v.id, at: v.at, request, result, quota,
    reasons: [...v.reasons], warnings: [...v.warnings], alternatives, skipped,
    reservationId, dispatchId, launch, outcome, endedAt,
  };
}

/**
 * Parses `history.json`, dropping malformed entries and duplicate decision ids. `unsupportedVersion` is set
 * when the file is valid JSON for a newer schema version so readers can leave it untouched instead of resetting it.
 */
export function inspectHistory(text: string | undefined): { store: HistoryStore; corrupt?: string; unsupportedVersion?: number } {
  const store = emptyStore();
  if (text === undefined) return { store };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { store, corrupt: 'not valid JSON' };
  }
  if (!isObj(raw)) return { store, corrupt: 'not a history object' };
  if (typeof raw.version === 'number' && Number.isSafeInteger(raw.version) && raw.version > 1) {
    return { store, unsupportedVersion: raw.version };
  }
  if (raw.version !== 1) return { store, corrupt: `unknown history version ${JSON.stringify(raw.version) ?? 'missing'}` };
  if (!Array.isArray(raw.records)) return { store, corrupt: 'records is not a list' };
  if (raw.enabledAt !== undefined && raw.enabledAt !== null && !validEpoch(raw.enabledAt)) {
    return { store, corrupt: 'enabledAt is not a valid timestamp or null' };
  }
  store.enabledAt = validEpoch(raw.enabledAt) ? raw.enabledAt : null;
  const seen = new Set<string>();
  for (const entry of raw.records) {
    const r = parseRecord(entry);
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    store.records.push(r);
  }
  return { store };
}

const serialize = (store: HistoryStore): string => `${JSON.stringify(store, null, 2)}\n`;

function readOptional(file: string): string | undefined {
  try {
    return retryTransient(() => readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** Prunes records older than `maxDays` and trims to the newest `maxRecords`, keeping chronological order. */
export function pruneRecords(records: readonly HistoryRecord[], now: number, retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>): HistoryRecord[] {
  const cutoff = now - retention.maxDays * DAY_MS;
  const kept = records.filter((r) => r.at >= cutoff).sort((a, b) => a.at - b.at);
  return kept.length > retention.maxRecords ? kept.slice(kept.length - retention.maxRecords) : kept;
}

// --- locking, atomic write & orphan cleanup -------------------------------------------------

const HISTORY_TEMP_NAME = /^history\.json\.(\d+)\.[0-9a-f]+\.tmp$/;
const HISTORY_DEAD_LOCK_NAME = /^history\.lock(?:\.takeover)?\.[0-9a-f]+\.dead$/;

/** Sweeps abandoned temp files and dead-lock artifacts left by crashed writers so nothing accumulates on disk. */
function sweepOrphanArtifacts(dir: string, alive: (pid: number) => boolean): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    const temp = HISTORY_TEMP_NAME.exec(name);
    if (temp) {
      const pid = Number(temp[1]);
      const full = join(dir, name);
      try {
        const ageMs = now - statSync(full).mtimeMs;
        if ((pid !== process.pid && !alive(pid)) || ageMs > ORPHAN_TEMP_AGE_MS) {
          retryTransient(() => unlinkSync(full), 5, 5);
        }
      } catch { /* vanished or busy */ }
      continue;
    }
    if (HISTORY_DEAD_LOCK_NAME.test(name)) {
      const full = join(dir, name);
      try {
        if (now - statSync(full).mtimeMs > ORPHAN_DEAD_LOCK_AGE_MS) {
          retryTransient(() => unlinkSync(full), 5, 5);
        }
      } catch { /* vanished or busy */ }
    }
  }
}

/**
 * Atomically replaces `file` via a temp file while verifying lock ownership immediately before every rename
 * attempt. Returns `false` if lock ownership was lost before commit (never overwriting a successor).
 */
function replaceFileFenced(file: string, text: string, assertHeld: () => boolean): boolean {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text);
    for (let attempt = 0; ; attempt++) {
      if (!assertHeld()) return false;
      try {
        renameSync(tmp, file);
        return true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 60 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw e;
        sleepSync(10);
      }
    }
  } finally {
    try {
      retryTransient(() => unlinkSync(tmp), 10, 5);
    } catch { /* renamed, or never written */ }
  }
}

function io<T>(what: string, step: () => T): T {
  try {
    return step();
  } catch (e) {
    if (e instanceof HistoryError) throw e;
    throw new HistoryError(`the decision history could not be ${what}: ${(e as Error).message}`, { cause: e });
  }
}

/**
 * One atomic change to `history.json`: takes `history.lock` with one shared bounded wait across retries, reads
 * the file, sweeps abandoned temp files, runs `change` on it, checks lock ownership immediately before every
 * rename attempt, and replaces the file atomically. A corrupt file is copied to `history.json.corrupt`
 * (replacing any earlier copy) before reset; if the backup copy fails, the original file is preserved.
 */
export function withHistory<T>(
  dir: string,
  change: (store: HistoryStore, info: HistoryInfo) => T,
  timing: HistoryLockTiming = {},
): T {
  const file = join(dir, HISTORY_FILE);
  const lock = join(dir, HISTORY_LOCK_FILE);
  const waitMs = timing.waitMs ?? HISTORY_LOCK_WAIT_MS;
  const staleMs = timing.staleMs ?? HISTORY_STALE_LOCK_MS;
  const liveOwnerMaxMs = timing.liveOwnerMaxMs ?? HISTORY_LIVE_OWNER_MAX_MS;
  const alive = timing.alive ?? processAlive;
  const deadline = Date.now() + waitMs;
  io('locked', () => {
    mkdirSync(dir, { recursive: true });
    if (process.platform !== 'win32') accessSync(dir, constants.W_OK);
  });
  for (let attempt = 1; ; attempt++) {
    const remainingMs = Math.max(0, deadline - Date.now());
    const held = tryLock(lock, { staleMs, liveOwnerMaxMs, waitMs: remainingMs, createParent: false, alive });
    if (!held) {
      let writable = true;
      try {
        accessSync(dir, constants.W_OK);
      } catch {
        writable = false;
      }
      if (!writable) {
        throw new HistoryError('the decision history could not be locked: cache folder is not writable');
      }
      throw new HistoryLockError(`the decision history stayed locked for ${waitMs / 1000}s`);
    }
    let committed = false;
    let result!: T;
    try {
      sweepOrphanArtifacts(dir, alive);
      const text = io('read', () => readOptional(file));
      const { store, corrupt, unsupportedVersion } = inspectHistory(text);
      if (unsupportedVersion !== undefined) {
        throw new HistoryError(unsupportedVersionMessage(unsupportedVersion));
      }
      if (corrupt !== undefined) {
        io('backed up before reset', () => retryTransient(() => copyFileSync(file, join(dir, CORRUPT_HISTORY_FILE)), 10, 10));
      }
      result = change(store, corrupt !== undefined ? { recovered: corrupt } : {});
      const next = serialize(store);
      if (next === text) return result;
      committed = io('written', () => replaceFileFenced(file, next, () => holds(held)));
    } finally {
      unlock(held);
    }
    if (committed) return result;
    if (attempt >= COMMIT_ATTEMPTS || Date.now() >= deadline) {
      throw new HistoryLockError(`the decision history lock was taken over ${attempt} time${attempt === 1 ? '' : 's'} before the change could be written`);
    }
  }
}

/** Lock-free read of `history.json` (atomic rename + transient retry ensure every read sees a whole file). */
export function readHistoryState(dir: string = cacheDir()): { store: HistoryStore; exists: boolean; corrupt?: string; unsupportedVersion?: number; error?: string } {
  try {
    const text = readOptional(join(dir, HISTORY_FILE));
    if (text === undefined) return { store: emptyStore(), exists: false };
    return { ...inspectHistory(text), exists: true };
  } catch (e) {
    return { store: emptyStore(), exists: true, error: (e as Error).message };
  }
}

const recoveredMessage = (why: string): string =>
  `the decision history was unreadable (${why}) and was reset; the old file is kept as ${CORRUPT_HISTORY_FILE}`;

const unsupportedVersionMessage = (version: number): string =>
  `the decision history uses a newer format (version ${version}) than this OrcaCompass supports; upgrade OrcaCompass to read it`;

// --- high-level operations ------------------------------------------------------------------

/**
 * Appends one route decision to `history.json` and prunes by retention. Never throws: if building, locking,
 * reading, or writing fails, returns a warning so the route itself proceeds unchanged.
 */
export function recordDecision(
  req: RouteRequest,
  decision: Decision,
  selection: RouteSelection | undefined,
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { record?: HistoryRecord; warning?: string } {
  try {
    const record = buildHistoryRecord(req, decision, selection, now);
    return withHistory(dir, (store, info) => {
      if (store.enabledAt === null) store.enabledAt = now;
      store.records = pruneRecords([...store.records, record], now, retention);
      return { record, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
    }, timing);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { warning: sanitizeText(`the decision history could not be recorded: ${message}`) };
  }
}

/**
 * Reads the history store and self-cleans expired or excess records on disk (even when recording is disabled).
 * Never creates `history.json` when none exists, leaves newer format versions untouched with a warning, and
 * avoids locking when nothing needs pruning.
 */
export function readAndPruneHistory(
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { store: HistoryStore; warning?: string } {
  const state = readHistoryState(dir);
  if (!state.exists) return { store: state.store };
  if (state.error !== undefined) {
    return { store: emptyStore(), warning: sanitizeText(`the decision history could not be read: ${state.error}`) };
  }
  if (state.unsupportedVersion !== undefined) {
    return { store: emptyStore(), warning: unsupportedVersionMessage(state.unsupportedVersion) };
  }
  const pruned = pruneRecords(state.store.records, now, retention);
  const needsWrite = state.corrupt !== undefined || pruned.length !== state.store.records.length;
  if (!needsWrite) return { store: state.store };
  try {
    return withHistory(dir, (store, info) => {
      store.records = pruneRecords(store.records, now, retention);
      return {
        store: { ...store, records: [...store.records] },
        ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}),
      };
    }, timing);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      store: { ...state.store, records: pruned },
      warning: sanitizeText(`the decision history could not be pruned: ${message}`),
    };
  }
}

/** Records the time recording was enabled (resetting if transitioning from disabled, preserving if already on). */
export function markHistoryEnabled(
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
  resetEnabledAt = false,
): { enabledAt: number | null; warning?: string } {
  try {
    return withHistory(dir, (store, info) => {
      if (resetEnabledAt || store.enabledAt === null) store.enabledAt = now;
      store.records = pruneRecords(store.records, now, retention);
      return { enabledAt: store.enabledAt, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
    }, timing);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { enabledAt: null, warning: sanitizeText(`the decision history could not be updated: ${message}`) };
  }
}

/** Clears `enabledAt` when recording is disabled, keeping previously recorded decisions intact. */
export function markHistoryDisabled(
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { warning?: string } {
  if (!existsSync(join(dir, HISTORY_FILE))) return {};
  try {
    return withHistory(dir, (store, info) => {
      store.enabledAt = null;
      store.records = pruneRecords(store.records, now, retention);
      return info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {};
    }, timing);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { warning: sanitizeText(`the decision history could not be updated: ${message}`) };
  }
}

/**
 * Updates only the matching reservation's history record after `verify`. Never creates a missing file or throws.
 * Launch transitions are final once `confirmed` or `refused`, and terminal verdicts (`rejected`, `reported`,
 * `failed`) also record `outcome` and `endedAt`.
 */
export function recordVerifyLifecycle(
  update: {
    reservationId: string;
    dispatchId: string;
    launch: HistoryLaunchState;
    outcome?: HistoryOutcome;
    endedAt?: number;
  },
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { updated: boolean; warning?: string } {
  const safeReservationId = sanitizeReservationId(update.reservationId);
  const hasRawDispatch = update.dispatchId !== undefined && update.dispatchId !== '';
  const safeDispatchId = sanitizeDispatchId(update.dispatchId);
  if (!safeReservationId) return { updated: false };
  const preview = readHistoryState(dir);
  if (!preview.exists) return { updated: false };
  if (preview.unsupportedVersion !== undefined) return { updated: false, warning: unsupportedVersionMessage(preview.unsupportedVersion) };
  if (preview.corrupt === undefined && preview.error === undefined) {
    const pruned = pruneRecords(preview.store.records, now, retention);
    const hasMatch = pruned.some((r) => r.reservationId === safeReservationId);
    if (!hasMatch && pruned.length === preview.store.records.length) return { updated: false };
  }
  try {
    return withHistory(dir, (store, info) => {
      let updated = false;
      store.records = pruneRecords(store.records, now, retention);
      const record = store.records.find((r) => r.reservationId === safeReservationId);
      const dispatchTakenElsewhere = safeDispatchId !== undefined
        && store.records.some((r) => r !== record && r.dispatchId === safeDispatchId);
      const dispatchMatches = safeDispatchId !== undefined
        ? (record !== undefined && (record.dispatchId === null || record.dispatchId === safeDispatchId))
        : (record !== undefined && (!hasRawDispatch || record.dispatchId === null));
      if (record && !dispatchTakenElsewhere && dispatchMatches) {
        if (safeDispatchId !== undefined && record.dispatchId !== safeDispatchId) {
          record.dispatchId = safeDispatchId;
          updated = true;
        }
        // Once confirmed or refused, launch is final; only unknown transitions into a terminal launch state.
        if ((update.launch === 'confirmed' || update.launch === 'refused') && record.launch === 'unknown') {
          record.launch = update.launch;
          updated = true;
        }
        if (update.outcome !== undefined && record.outcome === null) {
          record.outcome = update.outcome;
          record.endedAt = update.endedAt ?? now;
          updated = true;
        }
      }
      return { updated, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
    }, timing);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { updated: false, warning: sanitizeText(`the decision history could not be updated: ${message}`) };
  }
}

/**
 * Updates only the matching reservation's history record after `release`. Never creates a missing file or throws.
 * When `matchedLedger` is false (the reservation ledger had no matching record), no new `dispatchId` binding is
 * invented: if both `reservationId` and `dispatchId` were supplied, both must already match the same record.
 */
export function recordReleaseLifecycle(
  update: {
    reservationId?: string;
    dispatchId?: string;
    outcome: HistoryOutcome;
    endedAt: number;
    matchedLedger?: boolean;
  },
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { updated: boolean; warning?: string } {
  const safeReservationId = sanitizeReservationId(update.reservationId);
  const safeDispatchId = sanitizeDispatchId(update.dispatchId);
  if (update.reservationId !== undefined && !safeReservationId) return { updated: false };
  if (!update.matchedLedger && update.dispatchId !== undefined && !safeDispatchId) return { updated: false };
  if (!safeReservationId && !safeDispatchId) return { updated: false };
  const preview = readHistoryState(dir);
  if (!preview.exists) return { updated: false };
  if (preview.unsupportedVersion !== undefined) return { updated: false, warning: unsupportedVersionMessage(preview.unsupportedVersion) };
  if (preview.corrupt === undefined && preview.error === undefined) {
    const pruned = pruneRecords(preview.store.records, now, retention);
    const hasMatch = safeReservationId
      ? pruned.some((r) => r.reservationId === safeReservationId)
      : pruned.some((r) => r.dispatchId === safeDispatchId);
    if (!hasMatch && pruned.length === preview.store.records.length) return { updated: false };
  }
  try {
    return withHistory(dir, (store, info) => {
      let updated = false;
      store.records = pruneRecords(store.records, now, retention);
      const record = safeReservationId
        ? store.records.find((r) => r.reservationId === safeReservationId)
        : store.records.find((r) => r.dispatchId === safeDispatchId);
      if (!record) return { updated: false, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
      const dispatchTakenElsewhere = safeDispatchId !== undefined
        && store.records.some((r) => r !== record && r.dispatchId === safeDispatchId);
      if (dispatchTakenElsewhere) {
        return { updated: false, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
      }
      if (update.matchedLedger) {
        // Authoritative ledger match: allow binding dispatchId if unbound, never move an already-bound dispatch.
        if (safeDispatchId !== undefined && record.dispatchId !== null && record.dispatchId !== safeDispatchId) {
          return { updated: false, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
        }
        if (safeDispatchId !== undefined && record.dispatchId === null) {
          record.dispatchId = safeDispatchId;
          updated = true;
        }
      } else {
        // Unmatched ledger: never invent a new reservation <-> dispatch binding; require exact existing match when both are given.
        if (safeReservationId !== undefined && safeDispatchId !== undefined && record.dispatchId !== safeDispatchId) {
          return { updated: false, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
        }
      }
      if (record.outcome === null) {
        record.outcome = update.outcome;
        record.endedAt = update.endedAt;
        updated = true;
      }
      return { updated, ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}) };
    }, timing);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { updated: false, warning: sanitizeText(`the decision history could not be updated: ${message}`) };
  }
}

/** Removes all records, or records strictly before `beforeMs` plus any records expired/excess under `retention`. */
export function clearHistory(
  beforeMs: number | undefined,
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { removed: number; removedByBefore: number; removedByRetention: number; remaining: number; warning?: string } {
  if (!existsSync(join(dir, HISTORY_FILE))) return { removed: 0, removedByBefore: 0, removedByRetention: 0, remaining: 0 };
  return withHistory(dir, (store, info) => {
    const beforeCount = store.records.length;
    let removedByBefore = 0;
    let removedByRetention = 0;
    if (beforeMs === undefined) {
      store.records = [];
    } else {
      const afterCutoff = store.records.filter((r) => r.at >= beforeMs);
      removedByBefore = beforeCount - afterCutoff.length;
      store.records = pruneRecords(afterCutoff, now, retention);
      removedByRetention = afterCutoff.length - store.records.length;
    }
    return {
      removed: beforeCount - store.records.length,
      removedByBefore,
      removedByRetention,
      remaining: store.records.length,
      ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}),
    };
  }, timing);
}
