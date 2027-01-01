import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheDir } from '../paths.js';
import { holds, retryTransient, tryLock, unlock, type LockOptions } from '../system/filelock.js';
import {
  COST_TIERS, DEMANDS, TIERS,
  type AgentId, type Confidence, type CostTier, type Decision, type Demand, type Effort, type HistoryConfig, type Needs, type QuotaStatus,
  type RouteRequest, type RouteSelection, type Tier,
} from '../types.js';
import { EFFORT_LADDER } from './effort.js';
import { NEEDS } from './needs.js';
import { displayPool } from './quota.js';
import type { ReleaseOutcome } from './reservations.js';

// Opt-in local history of routing decisions. Lives beside `reservations.json` in the cache folder, uses the
// same exclusive lock and atomic temp-file rename pattern, prunes on every write and read so the file stays
// bounded, and never costs a route when it cannot be locked, read or written.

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
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';
const nullableNum = (v: unknown): number | null | undefined => (v === null ? null : finite(v) ? v : undefined);
const nullableStr = (v: unknown): string | null | undefined => (v === null ? null : nonEmpty(v) ? v : undefined);

export const newDecisionId = (): string => `dec_${randomBytes(6).toString('hex')}`;

// --- sanitization ---------------------------------------------------------------------------

/** A plain agent id (no paths, emails, whitespace, or key=value pairs). */
const SAFE_AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
/** A model id such as `claude-sonnet-5-5`, `openai/gpt-6.1-sol`, or `gemma4:12b`, never an absolute path or email. */
const SAFE_MODEL_ID = /^(?![\\/]|~[\\/]|[a-zA-Z]:[\\/])[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

const TIER_REASON_LINE = /^task tier (?:light|daily|advanced|frontier): /;
const QUOTED_ABS_PATH_SINGLE = /'(?:[A-Za-z]:[\\/][^']*|\\\\[^\\']+\\[^']*|~[\\/][^']*|file:\/\/[^']*|\/[A-Za-z0-9._~-][^']*)'/g;
const QUOTED_ABS_PATH_DOUBLE = /"(?:[A-Za-z]:[\\/][^"]*|\\\\[^\\"]+\\[^"]*|~[\\/][^"]*|file:\/\/[^"]*|\/[A-Za-z0-9._~-][^"]*)"/g;
const FILE_URL = /\bfile:\/\/[^\s"'`,;)}\]]+/gi;
const WIN_ABS_PATH = /\b[A-Za-z]:[\\/][^\s"'`,;)}\]]*/g;
const UNC_PATH = /\\\\[^\s\\"'`,;)}\]]+\\[^\s"'`,;)}\]]*/g;
const HOME_PATH = /(^|[\s"'`(\[=:,])~[\\/][^\s"'`,;)}\]]*/g;
const POSIX_ABS_PATH = /(^|[\s"'`(\[=:,])\/[A-Za-z0-9._~-][^\s"'`,;)}\]]*/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const TOKEN_PREFIX = /\b(?:sk-(?:ant-|proj-|live-|test-)?|gh[pousr]_|github_pat_|AIza|xox[baprs]-|AKIA|glpat-|npm_|ya29\.)[A-Za-z0-9._~+/=-]{6,}\b/g;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SECRET_ASSIGNMENT = /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|bearer[_-]?token|authorization|password|secret|token|account[_-]?id|user[_-]?id|org[_-]?id|email)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;)}\]]+)/gi;
const ENV_ASSIGNMENT = /\b[A-Z][A-Z0-9_]{2,}=(?:"[^"]*"|'[^']*'|[^\s,;)}\]]+)/g;
const RAW_LAUNCH_CMD = /\borca\s+orchestration\s+worker-start\b[\s\S]*/gi;
const RAW_PROMPT_FLAG = /--(?:spec|tier-reason)\s+(?:"[^"]*"|'[^']*'|\S+)/gi;

/**
 * Strips or redacts any sensitive content before it can enter `history.json`: raw launch commands, prompt flags,
 * absolute paths, emails, tokens, and environment assignments. Preserves normal routing explanations such as
 * `--use claude/model`, `$4.00/M`, `low/medium/high`, and `coding=high`.
 */
export function sanitizeText(input: string): string {
  return input
    .replace(RAW_LAUNCH_CMD, '[redacted]')
    .replace(RAW_PROMPT_FLAG, '[redacted]')
    .replace(QUOTED_ABS_PATH_SINGLE, "'[redacted]'")
    .replace(QUOTED_ABS_PATH_DOUBLE, '"[redacted]"')
    .replace(FILE_URL, '[redacted]')
    .replace(UNC_PATH, '[redacted]')
    .replace(WIN_ABS_PATH, '[redacted]')
    .replace(HOME_PATH, '$1[redacted]')
    .replace(POSIX_ABS_PATH, '$1[redacted]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(JWT, '[redacted]')
    .replace(TOKEN_PREFIX, '[redacted]')
    .replace(SECRET_ASSIGNMENT, '[redacted]')
    .replace(ENV_ASSIGNMENT, '[redacted]')
    .replace(EMAIL, '[redacted]');
}

export function sanitizePoolName(pool: string): string {
  const clean = sanitizeText(displayPool(pool)).trim();
  return clean === '' || clean === '[redacted]' ? 'pool' : clean;
}

function sanitizeAgentId(id: string): AgentId | undefined {
  const trimmed = id.trim().toLowerCase();
  return SAFE_AGENT_ID.test(trimmed) ? trimmed : undefined;
}

function sanitizeModelId(id: string): string | undefined {
  const trimmed = id.trim();
  if (!SAFE_MODEL_ID.test(trimmed)) return undefined;
  if (sanitizeText(trimmed) !== trimmed) return undefined;
  return trimmed;
}

/** Builds a sanitized, immutable history record from a route decision as it was made. */
export function buildHistoryRecord(
  req: RouteRequest,
  decision: Decision,
  selection: RouteSelection | undefined,
  now: number,
  id: string = newDecisionId(),
): HistoryRecord {
  const agents = req.agents?.map(sanitizeAgentId).filter((a): a is AgentId => a !== undefined);
  const excludeAgents = req.excludeAgents?.map(sanitizeAgentId).filter((a): a is AgentId => a !== undefined);
  const useAgent = req.use ? sanitizeAgentId(req.use.agent) : undefined;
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
  const result: HistoryResult = {
    status: decision.status,
    agent: ok ? decision.route!.agent : null,
    model: ok ? decision.route!.model : null,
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

  const tierReasonLine = req.tierReason ? `task tier ${decision.requestedTier}: ${req.tierReason}` : undefined;
  const reasons = decision.reasons
    .filter((line) => line !== tierReasonLine && !TIER_REASON_LINE.test(line))
    .map((line) => sanitizeText(line));
  const warnings = decision.warnings.map((line) => sanitizeText(line));
  const alternatives: HistoryAlternative[] = decision.alternatives.map((a) => ({
    agent: a.agent,
    model: a.model,
    effort: a.effort,
    costTier: a.tier,
    confidence: a.confidence,
    blocked: a.blocked,
    reason: sanitizeText(a.reason),
  }));
  const skipped: HistorySkipped[] = decision.skipped.map((s) => {
    const agent = sanitizeAgentId(s.agent) ?? '[redacted]';
    const model = s.model !== undefined ? (sanitizeModelId(s.model) ?? '[redacted]') : undefined;
    return {
      agent,
      ...(model !== undefined ? { model } : {}),
      reason: sanitizeText(s.reason),
    };
  });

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
    reservationId: decision.reservation?.id ?? null,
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
  if (!isObj(v) || !nonEmpty(v.id) || !finite(v.at)) return undefined;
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
  const endedAt = nullableNum(v.endedAt);
  if (reservationId === undefined || dispatchId === undefined || launch === undefined || outcome === undefined || endedAt === undefined) return undefined;
  return {
    id: v.id, at: v.at, request, result, quota,
    reasons: [...v.reasons], warnings: [...v.warnings], alternatives, skipped,
    reservationId, dispatchId, launch, outcome, endedAt,
  };
}

/**
 * Parses `history.json`, dropping malformed entries and duplicate decision ids. `corrupt` says why a file that
 * exists is not a valid history store at all.
 */
export function inspectHistory(text: string | undefined): { store: HistoryStore; corrupt?: string } {
  const store = emptyStore();
  if (text === undefined) return { store };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { store, corrupt: 'not valid JSON' };
  }
  if (!isObj(raw)) return { store, corrupt: 'not a history object' };
  if (raw.version !== 1) return { store, corrupt: `unknown history version ${JSON.stringify(raw.version) ?? 'missing'}` };
  if (!Array.isArray(raw.records)) return { store, corrupt: 'records is not a list' };
  if (raw.enabledAt !== undefined && raw.enabledAt !== null && !finite(raw.enabledAt)) {
    return { store, corrupt: 'enabledAt is not a number or null' };
  }
  store.enabledAt = finite(raw.enabledAt) ? raw.enabledAt : null;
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
    return readFileSync(file, 'utf8');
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

// --- locking & atomic write -----------------------------------------------------------------

function replaceFile(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text);
    retryTransient(() => renameSync(tmp, file), 60, 10);
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed, or never written */ }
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
 * One atomic change to `history.json`: takes `history.lock` with a bounded wait, reads the file, runs `change`
 * on it, checks lock ownership, and replaces the file atomically through a temp file. A corrupt file is copied
 * to `history.json.corrupt` (replacing any earlier copy) and started fresh.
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
  io('locked', () => mkdirSync(dir, { recursive: true }));
  for (let attempt = 1; ; attempt++) {
    const held = tryLock(lock, {
      staleMs, liveOwnerMaxMs, waitMs, createParent: false,
      ...(timing.alive ? { alive: timing.alive } : {}),
    });
    if (!held) {
      throw new HistoryLockError(`the decision history stayed locked for ${waitMs / 1000}s`);
    }
    try {
      const text = io('read', () => readOptional(file));
      const { store, corrupt } = inspectHistory(text);
      if (corrupt !== undefined) {
        try { copyFileSync(file, join(dir, CORRUPT_HISTORY_FILE)); } catch { /* best effort: fresh file is written regardless */ }
      }
      const result = change(store, corrupt !== undefined ? { recovered: corrupt } : {});
      const next = serialize(store);
      if (next === text) return result;
      if (holds(held)) {
        io('written', () => replaceFile(file, next));
        return result;
      }
    } finally {
      unlock(held);
    }
    if (attempt >= COMMIT_ATTEMPTS) {
      throw new HistoryLockError(`the decision history lock was taken over ${COMMIT_ATTEMPTS} times before the change could be written`);
    }
  }
}

/** Lock-free read of `history.json` (atomic rename ensures every read sees a whole file). */
export function readHistoryState(dir: string = cacheDir()): { store: HistoryStore; exists: boolean; corrupt?: string; error?: string } {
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

// --- high-level operations ------------------------------------------------------------------

/**
 * Appends one route decision to `history.json` and prunes by retention. Never throws: if locking, reading, or
 * writing fails, returns a warning so the route itself proceeds unchanged.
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
  const record = buildHistoryRecord(req, decision, selection, now);
  try {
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
 * Never creates `history.json` when none exists, and avoids locking when nothing needs pruning.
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

/** Records the time recording was enabled (preserving an existing timestamp when already on). */
export function markHistoryEnabled(
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { enabledAt: number | null; warning?: string } {
  try {
    return withHistory(dir, (store, info) => {
      if (store.enabledAt === null) store.enabledAt = now;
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

/** Updates only the matching reservation's history record after `verify`. Never creates a missing file or throws. */
export function recordVerifyLifecycle(
  update: { reservationId: string; dispatchId: string; launch: HistoryLaunchState },
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { updated: boolean; warning?: string } {
  const preview = readHistoryState(dir);
  if (!preview.exists) return { updated: false };
  if (preview.corrupt === undefined && preview.error === undefined) {
    const pruned = pruneRecords(preview.store.records, now, retention);
    const hasMatch = pruned.some((r) => r.reservationId === update.reservationId);
    if (!hasMatch && pruned.length === preview.store.records.length) return { updated: false };
  }
  try {
    return withHistory(dir, (store, info) => {
      let updated = false;
      store.records = pruneRecords(store.records, now, retention);
      const record = store.records.find((r) => r.reservationId === update.reservationId);
      if (record && (record.dispatchId === null || record.dispatchId === update.dispatchId)) {
        if (record.dispatchId !== update.dispatchId) {
          record.dispatchId = update.dispatchId;
          updated = true;
        }
        if ((update.launch === 'confirmed' || update.launch === 'refused') && record.launch !== update.launch) {
          record.launch = update.launch;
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

/** Updates only the matching reservation's history record after `release`. Never creates a missing file or throws. */
export function recordReleaseLifecycle(
  update: { reservationId?: string; dispatchId?: string; outcome: HistoryOutcome; endedAt: number },
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { updated: boolean; warning?: string } {
  if (!update.reservationId && !update.dispatchId) return { updated: false };
  const preview = readHistoryState(dir);
  if (!preview.exists) return { updated: false };
  if (preview.corrupt === undefined && preview.error === undefined) {
    const pruned = pruneRecords(preview.store.records, now, retention);
    const hasMatch = update.reservationId
      ? pruned.some((r) => r.reservationId === update.reservationId)
      : pruned.some((r) => r.dispatchId === update.dispatchId);
    if (!hasMatch && pruned.length === preview.store.records.length) return { updated: false };
  }
  try {
    return withHistory(dir, (store, info) => {
      let updated = false;
      store.records = pruneRecords(store.records, now, retention);
      const record = update.reservationId
        ? store.records.find((r) => r.reservationId === update.reservationId)
        : store.records.find((r) => r.dispatchId === update.dispatchId);
      if (record && (!update.dispatchId || record.dispatchId === null || record.dispatchId === update.dispatchId)) {
        if (update.dispatchId && record.dispatchId === null) {
          record.dispatchId = update.dispatchId;
          updated = true;
        }
        if (record.outcome === null) {
          record.outcome = update.outcome;
          record.endedAt = update.endedAt;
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

/** Removes all records, or only records strictly before `beforeMs`. */
export function clearHistory(
  beforeMs: number | undefined,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { removed: number; remaining: number; warning?: string } {
  if (!existsSync(join(dir, HISTORY_FILE))) return { removed: 0, remaining: 0 };
  return withHistory(dir, (store, info) => {
    const beforeCount = store.records.length;
    if (beforeMs === undefined) {
      store.records = [];
    } else {
      store.records = store.records.filter((r) => r.at >= beforeMs);
    }
    return {
      removed: beforeCount - store.records.length,
      remaining: store.records.length,
      ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}),
    };
  }, timing);
}
