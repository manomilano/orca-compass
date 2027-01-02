import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { cacheDir } from '../paths.js';
import { DEMANDS, readCostTier, type AgentId, type AgentUsage, type Config, type Demand, type Effort, type Needs, type UsagePool } from '../types.js';
import { EFFORT_LADDER } from './effort.js';
import { NEEDS } from './needs.js';
import {
  applyWorkerStates, BUFFER_EFFORTS, BUFFER_TIERS, confirmedLiveDispatches, isCarried, isLive, isPoolTotal, poolKey, reconcile, RESERVATION_STATES, scopeOf,
  type BufferEffort, type BufferTier, type Reservation, type ReservationState, type WorkerState,
} from './quota.js';

// The reservation ledger: every allocated worker's lifecycle record, plus the last valid usage snapshot of
// each provider. It lives in the cache folder and is shared by every OrcaCompass process on the machine, so
// each change is one read-modify-write under an exclusive lock file, written through a temp file and an
// atomic rename. A crashed process leaves at most a stale lock, which the next one takes over.

export const LEDGER_FILE = 'reservations.json';
/** Where an unreadable ledger file is kept before a fresh one replaces it. */
export const CORRUPT_LEDGER_FILE = `${LEDGER_FILE}.corrupt`;
export const LOCK_FILE = 'reservations.lock';
/** Held for the instant an abandoned lock is taken over, so that one process at a time removes one. */
export const TAKEOVER_FILE = `${LOCK_FILE}.takeover`;
/** A lock of another host, or one that names no owner, is taken over once it is this old. */
export const STALE_LOCK_MS = 20_000;
/** A takeover file is held for an instant: one this old was left by a process that crashed or froze. */
export const TAKEOVER_STALE_MS = 5_000;
/** A lock of a live process on this host is respected this long: longer, the pid was reused or the process froze. */
export const LIVE_OWNER_MAX_MS = 30_000;
const LOCK_TIMEOUT_MS = 20_000;
/** A change whose lock was taken over before it could commit is run again on a fresh read, at most this often. */
const COMMIT_ATTEMPTS = 3;

/** Lock timing, for tests; the defaults apply to every field left out. */
export interface LockTiming {
  timeoutMs?: number;
  staleMs?: number;
  liveOwnerMaxMs?: number;
}

export interface Ledger {
  version: 2;
  reservations: Reservation[];
  /**
   * The last snapshot of each provider that held valid usage, merged window by window: it stands in when Orca
   * cannot be read, and an older read never replaces it.
   */
  snapshots: Record<AgentId, AgentUsage>;
}

/** What `withLedger` found besides the ledger itself. */
export interface LedgerInfo {
  /** Set when the file was unreadable (why): it was kept as `reservations.json.corrupt` and `change` got an empty ledger. */
  recovered?: string;
}

/** The ledger could not be locked, read or written: nothing was changed. */
export class LedgerError extends Error {}
/** The ledger stayed locked by another process, or the lock was taken over before the change could be written. */
export class LedgerLockError extends LedgerError {}

const emptyLedger = (): Ledger => ({ version: 2, reservations: [], snapshots: {} });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((p) => typeof p === 'string');

function parseNeedsMeta(v: unknown): Needs | undefined {
  if (!isObj(v)) return undefined;
  if (!NEEDS.includes(v.coding as Needs['coding']) || !NEEDS.includes(v.agentic as Needs['agentic']) || !NEEDS.includes(v.reasoning as Needs['reasoning'])) {
    return undefined;
  }
  return { coding: v.coding as Needs['coding'], agentic: v.agentic as Needs['agentic'], reasoning: v.reasoning as Needs['reasoning'] };
}

function parseReservation(v: unknown): Reservation | undefined {
  if (!isObj(v)) return undefined;
  const { id, state, agent, model, tier, effort, scope, pools, createdAt } = v;
  if (typeof id !== 'string' || id === '' || typeof agent !== 'string' || typeof model !== 'string' || typeof scope !== 'string') return undefined;
  // A record written before the cost tiers had names of their own holds the tier name of its buffer row.
  const row: BufferTier | undefined = BUFFER_TIERS.includes(tier as BufferTier) ? (tier as BufferTier) : readCostTier(tier);
  if (!RESERVATION_STATES.includes(state as ReservationState) || row === undefined || !BUFFER_EFFORTS.includes(effort as BufferEffort)) return undefined;
  if (!strings(pools) || !finite(createdAt)) return undefined;
  const routeEffort = v.routeEffort === null ? null : EFFORT_LADDER.includes(v.routeEffort as Effort) ? (v.routeEffort as Effort) : undefined;
  const needs = parseNeedsMeta(v.needs);
  const demand = DEMANDS.includes(v.demand as Demand) ? (v.demand as Demand) : undefined;
  return {
    id, state: state as ReservationState, agent, model, tier: row, effort: effort as BufferEffort, scope, pools: [...new Set(pools)],
    ...(routeEffort !== undefined ? { routeEffort } : {}),
    ...(needs !== undefined ? { needs } : {}),
    ...(demand !== undefined ? { demand } : {}),
    ...(strings(v.settled) && v.settled.length > 0 ? { settled: [...new Set(v.settled)] } : {}),
    ...(nonEmpty(v.account) ? { account: v.account } : {}),
    ...(nonEmpty(v.plan) ? { plan: v.plan } : {}),
    ...(nonEmpty(v.dispatchId) ? { dispatchId: v.dispatchId } : {}),
    createdAt,
    ...(finite(v.startedAt) ? { startedAt: v.startedAt } : {}),
    ...(finite(v.endedAt) ? { endedAt: v.endedAt } : {}),
    ...(v.inferred === true ? { inferred: true as const } : {}),
    snapshotAt: finite(v.snapshotAt) ? v.snapshotAt : null,
    ...(typeof v.note === 'string' ? { note: v.note } : {}),
  };
}

/** A stored window. One without `observedAt`/`seenAt` (a version 1 ledger) was read at the snapshot's own time. */
function parseWindow(p: Record<string, unknown> & { name: string; kind: UsagePool['kind'] }, updatedAt: number): UsagePool {
  return {
    name: p.name, kind: p.kind,
    usedPercent: finite(p.usedPercent) ? p.usedPercent : null,
    windowMinutes: finite(p.windowMinutes) ? p.windowMinutes : null,
    resetsAt: finite(p.resetsAt) ? p.resetsAt : null,
    ...(nonEmpty(p.group) ? { group: p.group } : {}),
    observedAt: finite(p.observedAt) ? p.observedAt : updatedAt,
    seenAt: finite(p.seenAt) ? p.seenAt : updatedAt,
  };
}

/** Removes a window that is only the total of the pools beside it (see `isPoolTotal`). */
function dropPoolTotals(agent: AgentId, pools: Record<string, UsagePool>): void {
  const all = Object.values(pools);
  for (const [key, p] of Object.entries(pools)) if (isPoolTotal(agent, p.name, all)) delete pools[key];
}

function parseSnapshot(v: unknown): AgentUsage | undefined {
  if (!isObj(v) || typeof v.agent !== 'string' || v.status !== 'ok' || !finite(v.updatedAt) || !isObj(v.pools)) return undefined;
  const updatedAt = v.updatedAt;
  const pools: Record<string, UsagePool> = {};
  for (const [name, p] of Object.entries(v.pools)) {
    if (!isObj(p) || typeof p.name !== 'string' || (p.kind !== 'session' && p.kind !== 'long')) continue;
    pools[name] = parseWindow(p as Record<string, unknown> & { name: string; kind: UsagePool['kind'] }, updatedAt);
  }
  // A ledger written when Cursor's total still counted holds `monthly` beside the pools. It is dropped on load:
  // a reading of the same snapshot, or a stand-in while Orca cannot be read, returns the stored windows as they are.
  dropPoolTotals(v.agent, pools);
  return {
    agent: v.agent, status: 'ok', pools, updatedAt,
    ...(typeof v.scope === 'string' ? { scope: v.scope } : {}),
    ...(typeof v.plan === 'string' ? { plan: v.plan } : {}),
    ...(nonEmpty(v.account) ? { account: v.account } : {}),
    ...(nonEmpty(v.source) ? { source: v.source } : {}),
  };
}

/**
 * Parses the ledger file (version 1 or 2; always written as 2), dropping malformed entries and duplicate
 * reservation ids. `corrupt` says why a file that exists is not a ledger at all: not JSON, not an object, an
 * unknown version, or lists of the wrong type. A malformed entry inside a valid file is only dropped.
 */
export function inspectLedger(text: string | undefined): { ledger: Ledger; corrupt?: string } {
  const ledger = emptyLedger();
  if (text === undefined) return { ledger };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ledger, corrupt: 'not valid JSON' };
  }
  if (!isObj(raw)) return { ledger, corrupt: 'not a ledger object' };
  if (raw.version !== 1 && raw.version !== 2) return { ledger, corrupt: `unknown ledger version ${JSON.stringify(raw.version) ?? 'missing'}` };
  if (!Array.isArray(raw.reservations)) return { ledger, corrupt: 'reservations is not a list' };
  if (raw.snapshots !== undefined && !isObj(raw.snapshots)) return { ledger, corrupt: 'snapshots is not an object' };
  const seen = new Set<string>();
  for (const entry of raw.reservations) {
    const r = parseReservation(entry);
    // A worker recorded twice is one worker: the first record stands.
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    ledger.reservations.push(r);
  }
  if (isObj(raw.snapshots)) {
    for (const [agent, entry] of Object.entries(raw.snapshots)) {
      const s = parseSnapshot(entry);
      if (s && s.agent === agent) ledger.snapshots[agent] = s;
    }
  }
  return { ledger };
}

/** Parses the ledger file leniently: empty when missing or invalid. */
export function parseLedger(text: string | undefined): Ledger {
  return inspectLedger(text).ledger;
}

/** The ledger as `withLedger` writes it. */
const serialize = (ledger: Ledger): string => `${JSON.stringify(ledger, null, 2)}\n`;

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/**
 * A read without the lock: a consistent copy, since the file is only ever replaced whole. `corrupt` is set when
 * the file is not a ledger, `error` when it could not be read at all.
 */
export function readLedgerState(dir: string = cacheDir()): { ledger: Ledger; corrupt?: string; error?: string } {
  try {
    return inspectLedger(readOptional(join(dir, LEDGER_FILE)));
  } catch (e) {
    return { ledger: emptyLedger(), error: (e as Error).message };
  }
}

/** A read without the lock; empty when the file is missing, unreadable or corrupt. */
export function readLedger(dir: string = cacheDir()): Ledger {
  return readLedgerState(dir).ledger;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// --- the lock ------------------------------------------------------------------------------

/** Who holds a lock: a JSON record, or a legacy `<pid>` line, read as a process on this host. */
function lockOwner(content: string): { pid: number; host: string } | undefined {
  const legacy = /^\s*(\d+)\s*$/.exec(content);
  if (legacy) return { pid: Number(legacy[1]), host: hostname() };
  try {
    const v: unknown = JSON.parse(content);
    if (isObj(v) && Number.isSafeInteger(v.pid) && (v.pid as number) > 0 && nonEmpty(v.host)) return { pid: v.pid as number, host: v.host };
  } catch { /* not a lock this version wrote */ }
  return undefined;
}

/** `process.kill(pid, 0)` only tests for existence, on Windows and POSIX alike: ESRCH means no such process. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Whether a lock found in place may be taken over: its owner on this host is dead or is this very process (at
 * once), a live owner on this host has held it past `liveOwnerMaxMs`, or a lock of another host or without an
 * owner is past `staleMs`.
 *
 * A lock of this process is always an orphan: `withLedger` is synchronous and never nested, so a process that
 * is acquiring holds no lock. It is left behind when an attempt concluded its lock was lost while the file was
 * only out of place for a moment (see `retire`); waiting on it would be waiting on ourselves.
 */
function abandoned(content: string, ageMs: number, staleMs: number, liveOwnerMaxMs: number): boolean {
  const owner = lockOwner(content);
  if (owner !== undefined && owner.host === hostname()) return owner.pid === process.pid || !processAlive(owner.pid) || ageMs > liveOwnerMaxMs;
  return ageMs > staleMs;
}

/** What Windows reports for a moment while another process creates, renames or deletes the file. */
const transient = (e: unknown): boolean => ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');

/** The lock's content and age; undefined when it vanished or could not be read (try again). */
function inspectLock(lock: string): { content: string; ageMs: number } | undefined {
  try {
    // Content first: a newer lock replacing it in between then looks younger, never older, than it is.
    const content = readFileSync(lock, 'utf8');
    return { content, ageMs: Date.now() - statSync(lock).mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * The only way a lock file is removed, for a takeover and for a release. The lock is renamed away, then its
 * content is checked: when it is not the lock that was judged (another process replaced it meanwhile) it is
 * put back with a hard link, which fails harmlessly when a new lock already exists.
 *
 * Putting it back is a safety net, not a guarantee: while the file is away its owner may conclude it lost the
 * lock, and another process may create one. So a takeover only gets here through `takeOver`, which makes sure
 * the lock removed is the one that was judged.
 */
function retire(lock: string, expected: string): 'retired' | 'mismatch' | 'missing' | 'busy' {
  const dead = `${lock}.${randomBytes(6).toString('hex')}.dead`;
  try {
    renameSync(lock, dead);
  } catch (e) {
    // ENOENT: another process got there first. EPERM, EACCES, EBUSY: transient on Windows, try again.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'busy';
  }
  let moved: string | undefined;
  try { moved = readFileSync(dead, 'utf8'); } catch { /* unreadable: treat as another lock */ }
  const matched = moved === expected;
  if (!matched) {
    try { linkSync(dead, lock); } catch { /* a new lock is already in place */ }
  }
  try { unlinkSync(dead); } catch { /* removed already */ }
  return matched ? 'retired' : 'mismatch';
}

/** A lock file this process created: the lock itself, or the takeover file. */
interface Held {
  lock: string;
  content: string;
}

/** A record no other lock file carries: this process, and a token of its own. */
const ownRecord = (): string => JSON.stringify({ pid: process.pid, host: hostname(), token: randomBytes(8).toString('hex'), at: Date.now() });

/** Creates the lock file; false when one is in place already (or, on Windows, is being removed right now). */
function create(held: Held): boolean {
  let fd: number;
  try {
    // 'wx' creates the file only when it does not exist: one process wins.
    fd = openSync(held.lock, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST' || transient(e)) return false;
    throw e;
  }
  try {
    writeFileSync(fd, held.content);
  } catch (e) {
    closeSync(fd);
    try { unlinkSync(held.lock); } catch { /* best effort */ }
    throw e;
  }
  closeSync(fd);
  return true;
}

/**
 * Removes the lock when it is abandoned: true when it was, and the lock is free to compete for. Exported for
 * the tests.
 *
 * Many processes can judge the same dead lock at the same moment. Were each to remove "the lock" on that
 * judgment, a slower one would move away the fresh lock of the process that won. So removing is exclusive: it
 * is done holding the takeover file, and on a judgment made again under it. A lock a winner created meanwhile
 * is live and is never touched.
 *
 * The takeover file can never block a takeover for long: found in place, it is removed when its owner on this
 * host is dead or is this process, or once it is `TAKEOVER_STALE_MS` old.
 */
export function takeOver(lock: string, staleMs: number = STALE_LOCK_MS, liveOwnerMaxMs: number = LIVE_OWNER_MAX_MS): boolean {
  const claim: Held = { lock: `${lock}.takeover`, content: ownRecord() };
  if (!create(claim)) {
    const left = inspectLock(claim.lock);
    if (left !== undefined && abandoned(left.content, left.ageMs, TAKEOVER_STALE_MS, TAKEOVER_STALE_MS)) retire(claim.lock, left.content);
    // Another process is taking over, or just did: wait and look again.
    return false;
  }
  try {
    const found = inspectLock(lock);
    return found !== undefined && abandoned(found.content, found.ageMs, staleMs, liveOwnerMaxMs) && retire(lock, found.content) === 'retired';
  } finally {
    release(claim);
  }
}

function acquire(dir: string, timing: LockTiming): Held {
  const held: Held = { lock: join(dir, LOCK_FILE), content: ownRecord() };
  mkdirSync(dir, { recursive: true });
  const timeoutMs = timing.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = timing.staleMs ?? STALE_LOCK_MS;
  const liveOwnerMaxMs = timing.liveOwnerMaxMs ?? LIVE_OWNER_MAX_MS;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (create(held)) return held;
    const found = inspectLock(held.lock);
    // Taken over: compete for the lock again like anyone else.
    if (found !== undefined && abandoned(found.content, found.ageMs, staleMs, liveOwnerMaxMs) && takeOver(held.lock, staleMs, liveOwnerMaxMs)) continue;
    if (Date.now() >= deadline) throw new LedgerLockError(`the reservation ledger stayed locked for ${timeoutMs / 1000}s (${held.lock})`);
    sleepSync(8 + Math.floor(Math.random() * 25));
  }
}

/**
 * Whether the lock is still the one this process created. A lock that is missing or unreadable is read again
 * twice before it counts as lost: it may only be out of place for a moment (see `retire`).
 */
function holds(held: Held): boolean {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(held.lock, 'utf8') === held.content;
    } catch (e) {
      if (attempt >= 2 || ((e as NodeJS.ErrnoException).code !== 'ENOENT' && !transient(e))) return false;
      sleepSync(3);
    }
  }
}

/** Removes the lock when it is still ours; a holder that was taken over removes nothing. */
function release(held: Held): void {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!holds(held)) return;
    if (retire(held.lock, held.content) !== 'busy') return;
    sleepSync(5);
  }
}

function replaceFile(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text);
    // Windows refuses the rename for a moment while another process has the target open.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, file);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 60 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw e;
        sleepSync(10);
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed, or never written */ }
  }
}

/** Runs one step of the ledger's I/O and turns its failure into a `LedgerError`. */
function io<T>(what: string, step: () => T): T {
  try {
    return step();
  } catch (e) {
    if (e instanceof LedgerError) throw e;
    throw new LedgerError(`the reservation ledger could not be ${what}: ${(e as Error).message}`, { cause: e });
  }
}

/**
 * One atomic change to the ledger: takes the lock, reads the file, runs `change` on it and writes the result
 * when it differs. Everything `change` decides is decided on the ledger no other process can alter meanwhile.
 *
 * - Locking, reading or writing that fails throws a `LedgerError` (`LedgerLockError` for the lock); nothing is
 *   written. An error thrown by `change` passes through untouched.
 * - A file that is not a ledger (see `inspectLedger`) is copied to `reservations.json.corrupt` and replaced by
 *   a fresh one; `change` gets an empty ledger and `info.recovered` says why.
 * - Right before writing, the lock is checked again. When another process took it over, nothing is written and
 *   the whole change runs again on a fresh read, at most three times.
 */
export function withLedger<T>(dir: string, change: (ledger: Ledger, info: LedgerInfo) => T, timing: LockTiming = {}): T {
  const file = join(dir, LEDGER_FILE);
  for (let attempt = 1; ; attempt++) {
    const held = io('locked', () => acquire(dir, timing));
    try {
      const text = io('read', () => readOptional(file));
      const { ledger, corrupt } = inspectLedger(text);
      if (corrupt !== undefined) {
        try { copyFileSync(file, join(dir, CORRUPT_LEDGER_FILE)); } catch { /* best effort: the fresh ledger is written regardless */ }
      }
      const result = change(ledger, corrupt !== undefined ? { recovered: corrupt } : {});
      const next = serialize(ledger);
      if (next === text) return result;
      if (holds(held)) {
        io('written', () => replaceFile(file, next));
        return result;
      }
    } finally {
      release(held);
    }
    if (attempt >= COMMIT_ATTEMPTS) {
      throw new LedgerLockError(`the reservation ledger lock was taken over ${COMMIT_ATTEMPTS} times before the change could be written`);
    }
  }
}

export const newReservationId = (): string => `rsv_${randomBytes(6).toString('hex')}`;

// --- usage snapshots -----------------------------------------------------------------------

const sameReading = (a: UsagePool, b: UsagePool): boolean =>
  a.usedPercent === b.usedPercent && a.resetsAt === b.resetsAt && a.windowMinutes === b.windowMinutes;

/** Orca's tightest-across-groups windows, read only while a provider reports no quota groups (see orca-usage.ts). */
const AGGREGATE_WINDOWS: readonly string[] = ['session', 'weekly'];

/**
 * The snapshot to store for a readable reading, merged window by window into `prev` (same quota identity) or
 * stored whole (`prev` undefined).
 * - A window read now is observed at the reading's time, except one Orca carries forward (`CARRIED_WINDOWS`):
 *   unchanged, it keeps its earlier `observedAt`; changed, it was re-read after the previous reading was last
 *   seen; never stored, its observation time is unknown (0).
 * - A window missing from the reading is kept while its reset is ahead (or unknown) and the last reading of it
 *   is at most four times `usageStaleMinutes` old.
 * - Not kept: the ungrouped `session` and `weekly` of a reading without quota groups, once a reading reports
 *   grouped windows (Antigravity). They were only the tightest value across the groups, and the groups now say
 *   it themselves; kept, a stale aggregate would stand against a group that is empty again.
 * - Never beside Cursor's named pools: its `monthly`, which is only their total. It goes when a reading reports
 *   the pools, and a reading of `monthly` alone does not bring it back while stored pools are still kept.
 * - A window that already carries `seenAt` comes from an earlier merge and is kept as it is.
 */
function mergedSnapshot(u: AgentUsage & { updatedAt: number }, prev: AgentUsage | undefined, now: number, config: Config): AgentUsage {
  const at = u.updatedAt;
  const pools: Record<string, UsagePool> = {};
  const previous = (name: string): UsagePool | undefined => (prev ? Object.values(prev.pools).find((p) => poolKey(p.name) === poolKey(name)) : undefined);
  for (const p of Object.values(u.pools)) {
    const { name, kind, usedPercent, windowMinutes, resetsAt, group } = p;
    const base: UsagePool = { name, kind, usedPercent, windowMinutes, resetsAt, ...(group !== undefined ? { group } : {}) };
    if (p.seenAt !== undefined) {
      pools[name] = { ...base, observedAt: p.observedAt ?? p.seenAt, seenAt: p.seenAt };
      continue;
    }
    let observedAt = at;
    if (isCarried(u.agent, u.source, name)) {
      const old = previous(name);
      const oldSeen = old?.seenAt ?? prev?.updatedAt ?? 0;
      observedAt = old === undefined ? 0 : sameReading(old, p) ? old.observedAt ?? oldSeen : oldSeen;
    }
    pools[name] = { ...base, observedAt, seenAt: at };
  }
  const keepMs = 4 * config.usageStaleMinutes * 60_000;
  const grouped = Object.values(u.pools).some((p) => p.group !== undefined);
  for (const old of Object.values(prev?.pools ?? {})) {
    if (Object.values(pools).some((p) => poolKey(p.name) === poolKey(old.name))) continue;
    if (grouped && old.group === undefined && AGGREGATE_WINDOWS.includes(poolKey(old.name))) continue;
    const seen = old.seenAt ?? prev!.updatedAt ?? 0;
    if ((old.resetsAt !== null && old.resetsAt <= now) || now - seen > keepMs) continue;
    pools[old.name] = old;
  }
  dropPoolTotals(u.agent, pools);
  return {
    agent: u.agent, status: 'ok', pools, updatedAt: at,
    ...(u.scope !== undefined ? { scope: u.scope } : {}),
    ...(u.plan !== undefined ? { plan: u.plan } : {}),
    ...(u.account !== undefined ? { account: u.account } : {}),
    ...(u.source !== undefined ? { source: u.source } : {}),
  };
}

/**
 * Folds one agent's reading into the ledger's snapshot (mutating the ledger) and returns the usage to route on.
 * Monotonic: an older reading never replaces a newer stored one, so a process that read usage before another
 * stored a later reading neither rolls usage back nor releases a reservation on it.
 *
 * | Reading | Ledger | Returned |
 * | --- | --- | --- |
 * | unreachable (or a stand-in), same account | none | stored, `retained` and `standIn`, with the error |
 * | reachable, another account, older than stored (both timed) | none | stored |
 * | reachable, another account, otherwise | stored snapshot deleted, then as below | |
 * | `unavailable` | stored snapshot deleted | the reading |
 * | `unknown` without windows, same account (a failed fetch) | none | stored, `retained` and `standIn`, with the error |
 * | any other `unknown`, or `ok` without `updatedAt` | none | the reading |
 * | `ok`, same scope, not newer than stored | none | stored |
 * | `ok`, same scope, newer | merged window by window | merged |
 * | `ok`, another scope (plan changed), not older | replaced whole | new |
 * | `ok`, another scope, older | none | stored |
 *
 * A reading of the stored account without a plan inherits the stored plan and scope. `retained` and `error`
 * of the reading are copied onto what is returned.
 *
 * A failed fetch is Orca answering for the account with `error` and no windows left to keep. Unlike
 * `unavailable` (signed out, no credentials) it says nothing about the quota, so the last valid snapshot of
 * that account keeps standing: a bucket known to be at 100% stays blocked.
 */
function mergeReading(ledger: Ledger, agent: AgentId, u: AgentUsage, now: number, config: Config): AgentUsage {
  let stored = Object.hasOwn(ledger.snapshots, agent) ? ledger.snapshots[agent] : undefined;
  const otherAccount = (s: AgentUsage): boolean => s.account !== u.account;
  const mark = u.noQuota ? { noQuota: true as const } : {};
  const standingIn = (s: AgentUsage): AgentUsage => ({ ...s, retained: true, standIn: true, ...(u.error ? { error: u.error } : {}), ...mark });
  if (u.standIn || (u.unreachable && u.status === 'unknown')) {
    // An unreadable agent of a known other account gets nothing of the stored one, and a stand-in whose
    // snapshot is gone from the ledger meanwhile (another account, signed out) is unknown again.
    if (!stored || (u.account !== undefined && otherAccount(stored))) {
      return u.standIn
        ? { agent, status: 'unknown', pools: {}, ...(u.account !== undefined ? { account: u.account } : {}), ...(u.error ? { error: u.error } : {}), unreachable: true, ...mark }
        : u;
    }
    return standingIn(stored);
  }
  if (stored && otherAccount(stored)) {
    // A reading of the previous account that was still in flight when the newer snapshot was stored: it
    // neither deletes nor replaces it.
    if (u.updatedAt !== undefined && stored.updatedAt !== undefined && u.updatedAt < stored.updatedAt) return stored;
    delete ledger.snapshots[agent];
    stored = undefined;
  }
  if (u.status === 'unavailable') {
    delete ledger.snapshots[agent];
    return u;
  }
  if (stored && u.account !== undefined && u.status === 'unknown' && Object.keys(u.pools).length === 0) return standingIn(stored);
  if (u.status !== 'ok' || u.updatedAt === undefined) return u;
  const view = (s: AgentUsage): AgentUsage => ({ ...s, ...(u.retained ? { retained: true } : {}), ...(u.error ? { error: u.error } : {}) });
  let reading = u as AgentUsage & { updatedAt: number };
  if (stored && reading.plan === undefined && stored.plan !== undefined) reading = { ...reading, plan: stored.plan, ...(stored.scope !== undefined ? { scope: stored.scope } : {}) };
  const storedAt = stored?.updatedAt ?? Number.NEGATIVE_INFINITY;
  let next: AgentUsage;
  if (!stored) next = mergedSnapshot(reading, undefined, now, config);
  else if (scopeOf(reading) === scopeOf(stored)) {
    if (reading.updatedAt <= storedAt) return view(stored);
    next = mergedSnapshot(reading, stored, now, config);
  } else {
    if (reading.updatedAt < storedAt) return view(stored);
    next = mergedSnapshot(reading, undefined, now, config);
  }
  ledger.snapshots[agent] = next;
  return view(next);
}

/**
 * Folds what Orca reported into the ledger (mutating it) and returns the usage to route on (see `mergeReading`):
 * - each provider's reading is merged into the stored snapshot, never rolling it back;
 * - when an agent could not be read, the stored snapshot of the same account stands in, marked `retained`:
 *   valid usage is never replaced by nothing, and a retained snapshot never reconciles a reservation;
 * - a live record reserved under the `default` scope (usage was unknown) adopts the agent's stored scope,
 *   unless it was reserved on an account the stored snapshot is not known to be of;
 * - a live record reserved on the stored account before Orca reported its plan moves to the scope and plan
 *   the account has now. A record that names a plan never moves to another one;
 * - the reservations are brought up to date with the workers Orca reports and with the snapshots. A running
 *   worker Orca confirms live is never closed for running too long.
 */
export function syncLedger(
  ledger: Ledger,
  usage: Record<AgentId, AgentUsage>,
  now: number,
  config: Config,
  workers?: { states: WorkerState[]; complete: boolean },
): Record<AgentId, AgentUsage> {
  const merged: Record<AgentId, AgentUsage> = {};
  for (const [agent, u] of Object.entries(usage)) merged[agent] = mergeReading(ledger, agent, u, now, config);
  let list: readonly Reservation[] = ledger.reservations.map((r) => {
    const s = Object.hasOwn(ledger.snapshots, r.agent) ? ledger.snapshots[r.agent] : undefined;
    if (!isLive(r) || s?.scope === undefined || s.scope === 'default' || r.scope === s.scope) return r;
    // Reserved on a known account: it follows that account only, never one that is unknown or another.
    if (r.account !== undefined && r.account !== s.account) return r;
    if (r.scope === 'default') return { ...r, scope: s.scope };
    // The account disclosed its plan after the capacity was reserved: the same quota under its full identity.
    if (r.account !== undefined && r.plan === undefined && s.plan !== undefined) return { ...r, scope: s.scope, plan: s.plan };
    return r;
  });
  if (workers) list = applyWorkerStates(list, workers.states, now, workers.complete);
  ledger.reservations = reconcile(list, merged, now, config.reservations, workers ? confirmedLiveDispatches(workers.states) : undefined);
  return merged;
}

/** The ledger's live reservations: those that count against their buckets. */
export const liveReservations = (ledger: Ledger): Reservation[] => ledger.reservations.filter(isLive);

export type ReleaseOutcome = 'completed' | 'cancelled' | 'failed-before-launch';

/**
 * Ends a reservation: `failed-before-launch` consumed nothing and stops counting at once; `completed` and
 * `cancelled` keep counting until a fresh snapshot covers what the worker used. Idempotent.
 *
 * An end that was only inferred from a timeout gives way to the explicit one, as of now: a pending record
 * abandoned after `pendingMinutes` that turns out to have failed before launch is released at once, and
 * windows settled against the inferred end count again until a snapshot after the real one covers them.
 */
export function endReservation(r: Reservation, outcome: ReleaseOutcome, now: number, note?: string): Reservation {
  const ended = r.state === 'completed' || r.state === 'cancelled_after_consumption';
  if (!isLive(r) || (ended && !r.inferred)) return r;
  const state: ReservationState = outcome === 'failed-before-launch' ? 'failed_before_launch' : outcome === 'cancelled' ? 'cancelled_after_consumption' : 'completed';
  if (!r.inferred) return { ...r, state, endedAt: now, ...(note ? { note } : {}) };
  const { inferred: _inferred, settled: _settled, note: _note, ...rest } = r;
  return { ...rest, state, endedAt: now, ...(note ? { note } : {}) };
}

/**
 * Whose reservation to find. `models` lists every id the launch is known by, the requested one first: Orca can
 * report a launch of `x-high` as model `x` with effort `high`. Without it, `model` is the one id.
 */
export interface ReservationQuery { reservationId?: string; dispatchId?: string; agent?: string; model?: string; models?: readonly string[] }

/**
 * The reservation a Dispatch belongs to: the one already bound to it, else the given id, else the oldest
 * unbound pending reservation for the same agent and launch model (under the first of its ids that has one).
 * When none is pending, the oldest unbound one abandoned after `pendingMinutes` and still counting: its
 * launch was merely confirmed late.
 */
export function findReservation(list: readonly Reservation[], q: ReservationQuery): Reservation | undefined {
  if (q.dispatchId) {
    const bound = list.find((r) => r.dispatchId === q.dispatchId);
    if (bound) return bound;
  }
  if (q.reservationId) return list.find((r) => r.id === q.reservationId);
  const ids = q.models?.length ? q.models : q.model ? [q.model] : [];
  if (!q.agent || ids.length === 0) return undefined;
  const unbound = list
    .filter((r) => !r.dispatchId && r.agent === q.agent && ids.includes(r.model))
    .sort((a, b) => ids.indexOf(a.model) - ids.indexOf(b.model) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  return unbound.find((r) => r.state === 'pending') ?? unbound.find((r) => r.inferred && r.state === 'cancelled_after_consumption');
}

/** Replaces the record with the same id. */
export function putReservation(ledger: Ledger, r: Reservation): void {
  ledger.reservations = ledger.reservations.map((x) => (x.id === r.id ? r : x));
}
