import { randomBytes } from 'node:crypto';
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheDir } from '../paths.js';
import { holds, processAlive, retryTransient, sleepSync, tryLock, unlock, type LockOptions } from '../system/filelock.js';
import { AGENT_IDS, DEMANDS, type AgentId, type Demand, type Effort, type HistoryConfig, type Needs } from '../types.js';
import { EFFORT_LADDER } from './effort.js';
import { NEEDS } from './needs.js';

// Lean local history of launched workers (`history.json` beside `reservations.json` in the cache folder).
// Written once per launched worker (at `verify`, with a fallback on `release` if `verify` was skipped) and
// deduplicated by `dispatchId`, so existing records are never mutated. Holds only structured identifiers and
// request metadata — no free text, no quota snapshots, no paths, no credentials.

export const HISTORY_FILE = 'history.json';
/** Single set-aside copy of an unreadable history file; a later set-aside replaces it. */
export const CORRUPT_HISTORY_FILE = `${HISTORY_FILE}.corrupt`;
export const HISTORY_LOCK_FILE = 'history.lock';
/** Bounded lock wait so a contended or stuck lock never delays verification or release for long. */
export const HISTORY_LOCK_WAIT_MS = 2_000;
/** A lock of another host, or one naming no owner, is taken over once it is this old. */
export const HISTORY_STALE_LOCK_MS = 20_000;
/** A lock of a live process on this host is respected this long before takeover. */
export const HISTORY_LIVE_OWNER_MAX_MS = 30_000;
const COMMIT_ATTEMPTS = 3;
const DAY_MS = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
/** Temp or retired-lock artifacts older than this (or owned by a dead local process) are swept under the lock. */
const ORPHAN_TEMP_AGE_MS = 60_000;
const ORPHAN_DEAD_LOCK_AGE_MS = 5_000;

export interface HistoryLockTiming {
  waitMs?: number;
  staleMs?: number;
  liveOwnerMaxMs?: number;
  alive?: LockOptions['alive'];
}

export interface HistoryRecord {
  dispatchId: string;
  agent: AgentId;
  model: string;
  effort: Effort | null;
  at: number;
  needs: Needs | null;
  demand: Demand | null;
}

export interface HistoryInput {
  dispatchId: string;
  agent: string;
  model: string;
  effort: Effort | null;
  at: number;
  needs?: Needs | null;
  demand?: Demand | null;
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
const validEpoch = (v: unknown): v is number => finite(v) && Math.abs(v) <= MAX_DATE_MS;

// --- strict identifier validation (allowlist only, no free text) ----------------------------

/** Model id such as `claude-sonnet-5-5`, `openai/gpt-6.1-sol`, or `gemma4:12b`: no paths, emails or whitespace. */
const SAFE_MODEL_ID = /^(?![\\/]|~[\\/]|[a-zA-Z]:[\\/])(?!.*\/\/)[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
/** Dispatch id: plain identifier characters only, never padded, never a path, email or whitespace. */
const SAFE_DISPATCH_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
const ACCOUNT_ID_PREFIX = /(?<![A-Za-z0-9])(?:acct|org|usr|cus)_[A-Za-z0-9_-]{4,}/i;
const TOKEN_PREFIX = /(?<![A-Za-z0-9])(?:sk-(?:ant-|proj-|live-|test-)[A-Za-z0-9._~+/=-]{6,}|sk_(?:live|test)_[A-Za-z0-9._~+/=-]{6,}|rk_(?:live|test)_[A-Za-z0-9._~+/=-]{6,}|pk_(?:live|test)_[A-Za-z0-9._~+/=-]{6,}|gh[pousr]_[A-Za-z0-9._~+/=-]{6,}|github_pat_[A-Za-z0-9._~+/=-]{6,}|AIza[A-Za-z0-9._~+/=-]{6,}|xox[baprs]-[A-Za-z0-9._~+/=-]{6,}|AKIA[A-Za-z0-9._~+/=-]{6,}|glpat-[A-Za-z0-9._~+/=-]{6,}|ya29\.[A-Za-z0-9._~+/=-]{6,}|(?:sk-|xai-|hf_|gsk_|npm_)[A-Za-z0-9]{12,}(?![A-Za-z0-9-]))/;

const looksSensitive = (s: string): boolean =>
  TOKEN_PREFIX.test(s) || ACCOUNT_ID_PREFIX.test(s) || JWT.test(s) || EMAIL.test(s);

export function sanitizeKnownAgentId(id: string): AgentId | undefined {
  const lower = id.trim().toLowerCase();
  return AGENT_IDS.includes(lower) ? lower : undefined;
}

export function sanitizeModelId(id: string): string | undefined {
  if (!SAFE_MODEL_ID.test(id) || looksSensitive(id)) return undefined;
  return id;
}

export function sanitizeDispatchId(id: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  if (!SAFE_DISPATCH_ID.test(id) || looksSensitive(id)) return undefined;
  return id;
}

function parseNeedsObj(v: unknown): Needs | null | undefined {
  if (v === null || v === undefined) return null;
  if (!isObj(v)) return undefined;
  if (!NEEDS.includes(v.coding as Needs['coding']) || !NEEDS.includes(v.agentic as Needs['agentic']) || !NEEDS.includes(v.reasoning as Needs['reasoning'])) {
    return undefined;
  }
  return { coding: v.coding as Needs['coding'], agentic: v.agentic as Needs['agentic'], reasoning: v.reasoning as Needs['reasoning'] };
}

/** Validates and builds one lean, immutable history record; returns undefined when required identifiers are invalid. */
export function buildHistoryRecord(input: HistoryInput): HistoryRecord | undefined {
  const dispatchId = sanitizeDispatchId(input.dispatchId);
  const agent = sanitizeKnownAgentId(input.agent);
  const model = sanitizeModelId(input.model);
  if (!dispatchId || !agent || !model || !validEpoch(input.at)) return undefined;
  const effort = input.effort === null ? null : EFFORT_LADDER.includes(input.effort) ? input.effort : null;
  const needs = parseNeedsObj(input.needs) ?? null;
  const demand = input.demand && DEMANDS.includes(input.demand) ? input.demand : null;
  return { dispatchId, agent, model, effort, at: input.at, needs, demand };
}

// --- parsing & serialization ----------------------------------------------------------------

function parseRecord(v: unknown): HistoryRecord | undefined {
  if (!isObj(v) || typeof v.dispatchId !== 'string' || typeof v.agent !== 'string' || typeof v.model !== 'string' || !validEpoch(v.at)) {
    return undefined;
  }
  const dispatchId = sanitizeDispatchId(v.dispatchId);
  const agent = sanitizeKnownAgentId(v.agent);
  const model = sanitizeModelId(v.model);
  if (!dispatchId || !agent || !model) return undefined;
  const effort = v.effort === null ? null : EFFORT_LADDER.includes(v.effort as Effort) ? (v.effort as Effort) : undefined;
  const needs = parseNeedsObj(v.needs);
  const demand = v.demand === null || v.demand === undefined ? null : DEMANDS.includes(v.demand as Demand) ? (v.demand as Demand) : undefined;
  if (effort === undefined || needs === undefined || demand === undefined) return undefined;
  return { dispatchId, agent, model, effort, at: v.at, needs, demand };
}

/**
 * Parses `history.json`, dropping malformed entries and duplicate `dispatchId`s. `unsupportedVersion` is set
 * when the file is valid JSON for a newer schema version so readers leave it untouched instead of resetting it.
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
    if (!r || seen.has(r.dispatchId)) continue;
    seen.add(r.dispatchId);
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
 * Appends one launched worker record to `history.json` (idempotent by `dispatchId`) and prunes by retention.
 * Never throws: if locking, reading, or writing fails, returns a warning so the caller proceeds unchanged.
 */
export function recordWorkerHistory(
  input: HistoryInput,
  now: number,
  retention: Pick<HistoryConfig, 'maxRecords' | 'maxDays'>,
  dir: string = cacheDir(),
  timing: HistoryLockTiming = {},
): { record?: HistoryRecord; warning?: string } {
  try {
    const record = buildHistoryRecord(input);
    if (!record) return {};
    const preview = readHistoryState(dir);
    if (preview.exists && preview.unsupportedVersion !== undefined) {
      return { warning: unsupportedVersionMessage(preview.unsupportedVersion) };
    }
    if (preview.exists && preview.corrupt === undefined && preview.error === undefined) {
      const pruned = pruneRecords(preview.store.records, now, retention);
      if (pruned.some((r) => r.dispatchId === record.dispatchId) && pruned.length === preview.store.records.length) {
        return {};
      }
    }
    return withHistory(dir, (store, info) => {
      if (store.enabledAt === null) store.enabledAt = now;
      const already = store.records.some((r) => r.dispatchId === record.dispatchId);
      const next = already ? store.records : [...store.records, record];
      store.records = pruneRecords(next, now, retention);
      return {
        ...(!already ? { record } : {}),
        ...(info.recovered !== undefined ? { warning: recoveredMessage(info.recovered) } : {}),
      };
    }, timing);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { warning: `the decision history could not be recorded: ${message}` };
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
    return { store: emptyStore(), warning: `the decision history could not be read: ${state.error}` };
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
      warning: `the decision history could not be pruned: ${message}`,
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
    return { enabledAt: null, warning: `the decision history could not be updated: ${message}` };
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
    return { warning: `the decision history could not be updated: ${message}` };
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
