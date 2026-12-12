import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestRelease } from './install.js';
import { compareVersions, isNewerStable, isStableVersion } from './semver.js';
import { holds, retryTransient, sleepSync, tryLock, unlock, type Held, type LockOptions } from './system/filelock.js';
import { runCommand, spawnDetached, type Detach, type Runner } from './system/run.js';
import type { UpdateConfig, UpdateMode } from './types.js';

// The update check: at most once per interval OrcaCompass asks npm for the latest release and records
// the answer in update.json in the cache folder; commands read that file and pass a notice on. In notify
// mode, commands that already perform async I/O (route, status, verify, refresh) run a due lookup in-process
// in parallel and record the answer after printing output, aborting immediately and falling back to a detached
// process if the command finishes first; fast commands and auto mode use the detached process directly.
// The separately authorized installer uses these same state transactions.
//
// Every change of update.json is one short transaction under update.json.lock: the file is read again inside
// it, only the transaction's own fields change, and it is replaced through a temp file and a rename. A
// foreground command never waits for that lock; it skips its update work instead. The npm lookup runs under
// another lock, update.lock, and never holds the state lock while it waits for npm.
//
// Each check is an attempt with a random id and a sequence number, claimed in a transaction. An answer is
// recorded only when it belongs to a later attempt than the answer already recorded, so a late or displaced
// lookup never replaces a newer answer, whatever the clock says.
//
// Clock changes: a last attempt more than CLOCK_SLACK_MS in the future (the clock was set back) makes a check
// due at once and the new attempt replaces it; a clock set far forward makes one check due, after which the
// interval runs from the new time. The same holds for the notice repeat: a notice time in the future no longer
// holds the notice back, and a jump forward of 7 days or more lets it be shown again.

const HOUR = 3_600_000;
/** A notice the user has seen is repeated after this long if they still have not updated. */
export const NOTICE_REPEAT_MS = 7 * 24 * HOUR;
/** The npm lookup is killed after this long. */
export const LOOKUP_TIMEOUT_MS = 20_000;
/** The background process ends itself after this long, whatever it is doing. */
export const BACKGROUND_DEADLINE_MS = 2 * 60_000;
/** Times this far in the future are taken as a clock that was set back. */
const CLOCK_SLACK_MS = 60_000;
/** update.json is a few hundred bytes; anything larger than this, or not a regular file, is no state. */
export const STATE_MAX_BYTES = 64 * 1024;
/** A stored error message is cut to this length. */
export const ERROR_MAX_CHARS = 500;
/** The releases whose notice was shown, newest first, kept so a `latest` tag moving back and forth does not repeat it. */
const NOTIFIED_KEEP = 8;

/** The state lock is held for a read and a rename: one held this long was left by a frozen or dead process. */
const STATE_LOCK: LockOptions = { staleMs: 10_000, liveOwnerMaxMs: 10_000 };
/**
 * The lookup lock is held while npm answers, at most LOOKUP_TIMEOUT_MS: by an in-process notify lookup
 * until its command finishes (recording or aborting it), or by a detached process which ends after
 * BACKGROUND_DEADLINE_MS. A live owner is respected far longer than that: only a reused pid (another program
 * that got the same id) or a frozen process holds a lock for 30 minutes, and then it is taken over.
 */
export const LOOKUP_LOCK: LockOptions = { staleMs: 30 * 60_000, liveOwnerMaxMs: 30 * 60_000 };

/** The hidden command the detached process runs. */
export const BACKGROUND_COMMAND = '__update-check';

/** The commands to tell the user: one for a Skill installed for the user, one for a Skill installed in a project. */
export const UPDATE_COMMANDS = { global: 'orcacompass update --global --yes', project: 'orcacompass update --yes' } as const;
export const SKILL_COMMANDS = { global: 'orcacompass install --global --yes --skill-only', project: 'orcacompass install --yes --skill-only' } as const;

export const statePath = (dir: string): string => join(dir, 'update.json');
export const stateLockPath = (dir: string): string => join(dir, 'update.json.lock');
export const lookupLockPath = (dir: string): string => join(dir, 'update.lock');

/**
 * What the update check does by default: start a real detached process and run real npm. The test setup
 * replaces both for every test file, so no test can start either.
 */
export const updateEffects: { spawn: Detach; run: Runner } = { spawn: spawnDetached, run: runCommand };

// --- mode -----------------------------------------------------------------------------------

export interface EffectiveMode {
  mode: UpdateMode;
  source: 'config' | 'default' | 'environment';
  /** The environment variable that turned checks off. */
  variable?: string;
}

const falsy = (v: string): boolean => ['', '0', 'false', 'no', 'off'].includes(v.trim().toLowerCase());

/** The mode after the environment switches, which can only turn checks off. */
export function effectiveMode(update: Pick<UpdateConfig, 'mode' | 'modeSource'>, env: NodeJS.ProcessEnv): EffectiveMode {
  const off = (variable: string): EffectiveMode => ({ mode: 'off', source: 'environment', variable });
  if (env.ORCACOMPASS_UPDATE !== undefined && env.ORCACOMPASS_UPDATE.trim().toLowerCase() === 'off') return off('ORCACOMPASS_UPDATE');
  if (env.NO_UPDATE_NOTIFIER) return off('NO_UPDATE_NOTIFIER');
  if (env.CI !== undefined && !falsy(env.CI)) return off('CI');
  return { mode: update.mode, source: update.modeSource };
}

// --- state ----------------------------------------------------------------------------------

/** One check: a random id, and a number that grows with every attempt claimed. */
export interface Attempt {
  id: string;
  seq: number;
}

export interface AutoResult {
  kind: 'installed' | 'failed';
  from: string;
  version: string | null;
  at: number;
  stage: string;
  error?: string;
  count: number;
  nextAttemptAt?: number;
  stopped?: boolean;
  skillRefresh?: string;
  operation?: string;
}
export interface AutoState {
  recoveryError?: { at: number; path: string; message: string };
  highest?: string;
  pausedAt?: string;
  pauseNotice?: boolean;
  eligible?: boolean;
  root?: string;
  eligibilityReason?: string;
  candidate?: string;
  reason?: string;
  phase?: 'waiting' | 'deferred' | 'installing' | 'idle';
  lastResult?: AutoResult;
  pending?: AutoResult[];
  failures?: Record<string, { count: number; next: number }>;
  /** With `deferred` because the machine was busy: a check is due again from this time, not a full interval later. */
  retryAt?: number;
  /** How many background checks in a row found an interrupted update's journal to finish; gone once none is left. */
  recoveryTries?: number;
}
export interface UpdateState {
  automatic?: AutoState;
  /** When the last attempt was claimed, successful or not. */
  lastAttemptAt?: number;
  /** The last attempt claimed. */
  attempt?: Attempt;
  /** When the recorded answer came. */
  lastCheckAt?: number;
  /** The attempt the recorded answer belongs to. */
  answerSeq?: number;
  /** The stable release npm's `latest` tag pointed at on the recorded answer; absent when it pointed at none. */
  latest?: string;
  lastError?: { at: number; message: string; seq: number };
  /** The releases the user was told about and when, newest first. */
  notified?: { version: string; at: number }[];
  skillNotified?: { current: string; stamp: string; at: number }[];
}

const pauseReason = (current: string, highest: string) =>
  `Installed CLI ${current} is older than the previously observed ${highest}. Automatic updates are paused until a manual upgrade or auto-update enable.`;

/** Update the observed version only on a transition. A manual upgrade from a paused version
 * starts a new baseline, just as explicit re-enablement does. */
export function observedVersion(state: UpdateState, current?: string): UpdateState {
  if (!current || !isStableVersion(current)) return state;
  const a = state.automatic;
  if (!a?.highest || isNewerStable(current, a.highest) || (a.pausedAt && isNewerStable(current, a.pausedAt))) {
    return { ...state, automatic: { ...a, highest: current, pausedAt: undefined, pauseNotice: undefined,
      reason: a?.pausedAt ? undefined : a?.reason } };
  }
  if (current !== a.pausedAt && isNewerStable(a.highest, current)) {
    return { ...state, automatic: { ...a, phase: 'deferred', pausedAt: current, pauseNotice: true,
      reason: pauseReason(current, a.highest) } };
  }
  return state;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** One line of at most ERROR_MAX_CHARS characters. */
export const clipMessage = (message: string): string => {
  const line = message.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return line.length > ERROR_MAX_CHARS ? `${line.slice(0, ERROR_MAX_CHARS - 1)}…` : line;
};

/**
 * The file's text when it is a regular file of at most STATE_MAX_BYTES; never blocks on a pipe or a device.
 * A file that cannot be read is no file, unless `strict`: then only a missing one is, and any other error is
 * thrown, so a caller about to replace the file does not take "could not read it just now" for "it is empty".
 */
export function readSmallFile(path: string, strict = false): string | undefined {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > STATE_MAX_BYTES) return undefined;
    // O_NONBLOCK: a FIFO swapped in after the check above does not wait for a writer (not defined on Windows).
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const f = fstatSync(fd);
      if (!f.isFile() || f.size > STATE_MAX_BYTES) return undefined;
      const buf = Buffer.alloc(Math.min(f.size, STATE_MAX_BYTES) + 1);
      const n = readSync(fd, buf, 0, buf.length, 0);
      return n > STATE_MAX_BYTES ? undefined : buf.toString('utf8', 0, n);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (strict && code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
    return undefined;
  }
}

/**
 * A missing, oversized, truncated or invalid file is no state; a field of the wrong shape is left out.
 * With `strict`, a file that is there and cannot be read throws instead (see readSmallFile).
 */
export function readUpdateState(dir: string, strict = false): UpdateState {
  const text = readSmallFile(statePath(dir), strict);
  if (text === undefined) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isObj(raw)) return {};
  const s: UpdateState = {};
  if (isTime(raw.lastAttemptAt)) s.lastAttemptAt = raw.lastAttemptAt;
  const a = raw.attempt;
  if (isObj(a) && typeof a.id === 'string' && /^[0-9a-f]{1,64}$/.test(a.id) && isSeq(a.seq)) s.attempt = { id: a.id, seq: a.seq };
  if (isTime(raw.lastCheckAt)) s.lastCheckAt = raw.lastCheckAt;
  if (isSeq(raw.answerSeq)) s.answerSeq = raw.answerSeq;
  if (typeof raw.latest === 'string' && isStableVersion(raw.latest)) s.latest = raw.latest;
  const e = raw.lastError;
  if (isObj(e) && isTime(e.at) && typeof e.message === 'string') s.lastError = { at: e.at, message: clipMessage(e.message), seq: isSeq(e.seq) ? e.seq : 0 };
  // Earlier versions kept one notice as an object.
  const notified: unknown = isObj(raw.notified) ? [raw.notified] : raw.notified;
  if (Array.isArray(notified)) {
    const seen = new Set<string>();
    const list = notified.filter((n): n is { version: string; at: number } =>
      isObj(n) && typeof n.version === 'string' && isStableVersion(n.version) && isTime(n.at) && !seen.has(n.version) && Boolean(seen.add(n.version)));
    if (list.length > 0) s.notified = list.slice(0, NOTIFIED_KEEP).map(({ version, at }) => ({ version, at }));
  }
  if (Array.isArray(raw.skillNotified)) {
    s.skillNotified = raw.skillNotified.filter((n): n is NonNullable<UpdateState['skillNotified']>[number] =>
      isObj(n) && typeof n.current === 'string' && n.current.length <= 256 &&
      typeof n.stamp === 'string' && n.stamp.length <= 256 && isTime(n.at))
      .slice(0, NOTIFIED_KEEP).map(({ current, stamp, at }) => ({ current, stamp, at }));
  }
  if (isObj(raw.automatic)) s.automatic = parseAuto(raw.automatic);
  return s;
}

function parseAuto(raw: Record<string, unknown>): AutoState {
  const a: AutoState = {};
  if (isObj(raw.recoveryError) && isTime(raw.recoveryError.at) && typeof raw.recoveryError.message === 'string' && typeof raw.recoveryError.path === 'string')
    a.recoveryError = { at: raw.recoveryError.at, path: raw.recoveryError.path, message: clipMessage(raw.recoveryError.message) };
  for (const k of ['highest', 'pausedAt'] as const) if (typeof raw[k] === 'string' && isStableVersion(raw[k])) a[k] = raw[k];
  if (raw.pauseNotice === true) a.pauseNotice = true;
  if (typeof raw.eligible === 'boolean') a.eligible = raw.eligible;
  if (typeof raw.root === 'string') a.root = raw.root;
  if (typeof raw.eligibilityReason === 'string') a.eligibilityReason = clipMessage(raw.eligibilityReason);
  if (typeof raw.candidate === 'string' && isStableVersion(raw.candidate)) a.candidate = raw.candidate;
  if (typeof raw.reason === 'string') a.reason = clipMessage(raw.reason);
  if (raw.phase === 'waiting' || raw.phase === 'deferred' || raw.phase === 'installing' || raw.phase === 'idle') a.phase = raw.phase;
  if (isTime(raw.retryAt)) a.retryAt = raw.retryAt;
  if (isSeq(raw.recoveryTries)) a.recoveryTries = raw.recoveryTries;
  const result = (v: unknown): AutoResult | undefined => {
    if (!isObj(v) || (v.kind !== 'installed' && v.kind !== 'failed') ||
        typeof v.from !== 'string' || !isStableVersion(v.from) ||
        !(typeof v.version === 'string' && isStableVersion(v.version) || v.kind === 'failed' && v.version === null) ||
        !isTime(v.at) || !isTime(v.count) || typeof v.stage !== 'string') return undefined;
    return { kind: v.kind, from: v.from, version: v.version, at: v.at, count: v.count, stage: clipMessage(v.stage),
      ...(typeof v.operation === 'string' && /^[0-9a-f-]{36}$/.test(v.operation) && { operation: v.operation }),
      ...(typeof v.error === 'string' && { error: v.stage === 'rollback' && typeof v.repair === 'string' ? 'Rollback failed' : clipMessage(v.error) }),
      ...(v.kind === 'installed' && typeof v.skillRefresh === 'string' && { skillRefresh: clipMessage(v.skillRefresh) }),
      ...(v.stopped === true && { stopped: true }), ...(isTime(v.nextAttemptAt) && { nextAttemptAt: v.nextAttemptAt }) };
  };
  const last = result(raw.lastResult);
  if (last) a.lastResult = last;
  if (last?.stage === 'rollback') a.reason = 'Rollback failed';
  if (Array.isArray(raw.pending)) a.pending = raw.pending.map(result).filter((v): v is AutoResult => v !== undefined).slice(-16);
  if (isObj(raw.failures)) a.failures = Object.fromEntries(Object.entries(raw.failures).filter(
    (e): e is [string, { count: number; next: number }] => (isStableVersion(e[0]) || e[0] === 'lookup') &&
      isObj(e[1]) && isSeq(e[1].count) && isTime(e[1].next)).map(([key, { count, next }]) => [key, { count, next }]));
  return a;
}

function replaceState(dir: string, next: UpdateState): void {
  const file = statePath(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    // Windows refuses the rename for a moment while another process has the target open.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, file);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 20 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw e;
        sleepSync(5);
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* renamed, or never written */ }
  }
}

/**
 * A transaction that did nothing says why when it was the file and not another process: with `error`,
 * update.json is there and could not be read, or the new state could not be written. Without it, another
 * process held the state lock, or took it over.
 */
export type Transaction<T> = { ok: true; result: T } | { ok: false; error?: string };

/**
 * One change of update.json: takes the state lock (at once, or within `waitMs`), reads the file again, and
 * writes `next` when `change` returns one. `ok: false` when the lock could not be taken, the lock was lost, the
 * file is there and could not be read, or the write failed; nothing was changed then that anyone may rely on.
 * Never throws.
 */
export function transact<T>(dir: string, change: (s: UpdateState) => { next?: UpdateState; result: T }, waitMs = 0): Transaction<T> {
  let held: Held | undefined;
  let step: 'read' | 'change' | 'write' = 'read';
  try {
    held = tryLock(stateLockPath(dir), { ...STATE_LOCK, waitMs });
    if (!held) return { ok: false };
    // Read strictly: a file Windows would not open for a moment is not an empty state to write back.
    const state = retryTransient(() => readUpdateState(dir, true));
    step = 'change';
    const { next, result } = change(state);
    if (next) {
      // A holder that froze past the lock's limit may have been taken over: it must not write.
      if (!holds(held)) return { ok: false };
      step = 'write';
      replaceState(dir, next);
    }
    return { ok: true, result };
  } catch (e) {
    const message = clipMessage(e instanceof Error ? e.message : String(e));
    return { ok: false, error: step === 'change' ? message : `cannot ${step} update.json: ${message}` };
  } finally {
    if (held) unlock(held);
  }
}

// --- the scheduled check --------------------------------------------------------------------

/** With an interrupted automatic update waiting to be finished, a check is due this long after the last attempt. */
export const RECOVERY_RETRY_MS = 10 * 60_000;
/**
 * That many checks in a row are hurried for one interrupted update. A recovery that has not finished by then
 * (it fails every time, or cannot start) is tried again by the checks that are due anyway, like a failed release.
 */
export const RECOVERY_TRIES = 3;
/**
 * A notification check attempt that never recorded an answer or an error (for example, a detached process
 * killed when an agent tool shell exited) is retried after this long instead of waiting a full interval.
 * Longer than BACKGROUND_DEADLINE_MS so a live notification check is never overlapped.
 */
export const UNANSWERED_RETRY_MS = 5 * 60_000;

const unansweredAttempt = (s: UpdateState): boolean =>
  s.attempt !== undefined && (s.answerSeq ?? 0) < s.attempt.seq && (s.lastError?.seq ?? 0) < s.attempt.seq;

/**
 * Whether a check is due. A last attempt in the future (the clock was set back) is due, so it cannot hold
 * checks off until the clock catches up. With `automatic`, one check is also due at the retry time of a failed
 * release and at the retry time of an install put off because the machine was busy. With `recovery` (an
 * interrupted automatic update left its journal), one is due RECOVERY_RETRY_MS after the last attempt, until
 * RECOVERY_TRIES checks have tried to finish it. In notification mode, an attempt that recorded neither an
 * answer nor an error is retried after UNANSWERED_RETRY_MS.
 */
export function checkDue(state: UpdateState, now: number, intervalHours: number, automatic = false, recovery = false): boolean {
  const last = state.lastAttemptAt;
  const a = automatic ? state.automatic : undefined;
  for (const retry of [a?.failures?.[a.candidate ?? 'lookup']?.next, a?.retryAt]) {
    if (retry && last !== undefined && last < retry && retry <= now) return true;
  }
  const hurried = recovery && (state.automatic?.recoveryTries ?? 0) < RECOVERY_TRIES;
  if (hurried && last !== undefined && now - last >= RECOVERY_RETRY_MS) return true;
  if (!automatic && last !== undefined && unansweredAttempt(state) && now - last >= UNANSWERED_RETRY_MS) return true;
  return last === undefined || last > now + CLOCK_SLACK_MS || now - last >= intervalHours * HOUR;
}

const newAttempt = (s: UpdateState): Attempt => ({
  id: randomBytes(8).toString('hex'),
  seq: Math.max(s.attempt?.seq ?? 0, s.answerSeq ?? 0, s.lastError?.seq ?? 0) + 1,
});

/**
 * Claims an attempt in one transaction: when `force` or a check is due, records a new attempt and returns it.
 * Of several processes that find a check due at once, one gets it.
 */
export function claimAttempt(dir: string, intervalHours: number, now: () => number, opts: ClaimOptions = {}): Attempt | undefined {
  const t = claim(dir, intervalHours, now, opts);
  return t.ok ? t.result : undefined;
}

interface ClaimOptions { force?: boolean; waitMs?: number; automatic?: boolean; recovery?: boolean }

/** claimAttempt as its transaction: one that failed says whether it was the state file or another process. */
function claim(dir: string, intervalHours: number, now: () => number, opts: ClaimOptions): Transaction<Attempt | undefined> {
  return transact(dir, (s) => {
    const at = now();
    if (!opts.force && !checkDue(s, at, intervalHours, opts.automatic, opts.recovery)) return { result: undefined };
    const attempt = newAttempt(s);
    return { next: { ...s, lastAttemptAt: at, attempt }, result: attempt };
  }, opts.waitMs ?? 0);
}

export interface ScheduleDeps {
  dir: string;
  now: () => number;
  spawn: Detach;
  runningVersion?: string;
  /** An interrupted automatic update left its journal: check again soon (RECOVERY_RETRY_MS), so it is finished today. */
  recovery?: boolean;
  /** The command line of the background check, without the cache folder and the attempt. */
  command: [cmd: string, ...args: string[]];
}

export type ScheduleResult = 'off' | 'not-due' | 'not-claimed' | 'started' | 'not-started';

/**
 * Starts the background check when one is due. When no check is due this costs one small file read. When one
 * is, the attempt is claimed first in a transaction (so a failed or slow check still waits a full interval),
 * and only the process that claimed it starts the detached process, in the cache folder. Never throws.
 */
export function scheduleCheck(mode: UpdateMode, intervalHours: number, deps: ScheduleDeps): ScheduleResult {
  if (mode === 'off') return 'off';
  const state = readUpdateState(deps.dir);
  if (observedVersion(state, deps.runningVersion) !== state) transact(deps.dir, s => {
    const observed = observedVersion(s, deps.runningVersion);
    return { next: observed === s ? undefined : observed, result: true };
  });
  if (!checkDue(state, deps.now(), intervalHours, mode === 'auto', deps.recovery)) return 'not-due';
  const attempt = claimAttempt(deps.dir, intervalHours, deps.now, { automatic: mode === 'auto', recovery: deps.recovery });
  if (!attempt) return 'not-claimed';
  const [cmd, ...args] = deps.command;
  try {
    const started = deps.spawn(cmd, [...args, '--cache-dir', deps.dir, '--attempt', attempt.id, '--seq', String(attempt.seq)], { cwd: deps.dir });
    return started ? 'started' : 'not-started';
  } catch {
    return 'not-started';
  }
}

// --- the lookup -----------------------------------------------------------------------------

export type CheckResult =
  | { ok: true; latest: string | null; at: number; recorded: boolean }
  | { ok: false; error: string; at: number; recorded: boolean };

/** Another attempt with the same number replaced this one: the state was reset or rewritten meanwhile. */
const superseded = (s: UpdateState, a: Attempt): boolean => s.attempt !== undefined && s.attempt.seq === a.seq && s.attempt.id !== a.id;

type LookupOutcome = { ok: true; latest: string | null; at: number } | { ok: false; error: string; at: number };

function applyAnswer(s: UpdateState, attempt: Attempt, result: LookupOutcome): UpdateState | undefined {
  const answered = s.answerSeq ?? 0;
  if (attempt.seq <= answered || superseded(s, attempt)) return undefined;
  if (!result.ok) {
    if (attempt.seq <= (s.lastError?.seq ?? 0)) return undefined;
    return { ...s, lastError: { at: result.at, message: clipMessage(result.error), seq: attempt.seq } };
  }
  const { latest: _latest, lastError, ...rest } = s;
  return {
    ...rest,
    ...(s.automatic?.failures?.lookup && {
      automatic: { ...s.automatic, failures: Object.fromEntries(Object.entries(s.automatic.failures).filter(([key]) => key !== 'lookup')) },
    }),
    lastCheckAt: result.at, answerSeq: attempt.seq, ...(result.latest ? { latest: result.latest } : {}),
    ...(lastError && lastError.seq > attempt.seq ? { lastError } : {}),
  };
}

/**
 * Records an answer of attempt `seq` when no later attempt has answered: an answer never goes back to an
 * older attempt's, and an error never replaces a later answer or error. A successful answer clears older errors.
 */
export function recordAnswer(dir: string, { id, seq }: Attempt, result: LookupOutcome): boolean {
  const t = transact(dir, (s) => {
    const next = applyAnswer(s, { id, seq }, result);
    return next ? { next, result: true } : { result: false };
  }, 2_000);
  return t.ok && t.result;
}

export interface InlineCheckDeps {
  dir: string;
  now: () => number;
  run: Runner;
  lock?: Partial<LockOptions>;
}

export type InlineFinish = 'recorded' | 'skipped' | 'busy' | 'aborted';

export interface InlineCheck {
  /**
   * Completes the in-process notification check after the command finishes. If the lookup already settled,
   * claims the due attempt and records the result in one non-blocking transaction (when `record` is true).
   * If still running, aborts it immediately and releases `update.lock` so the CLI never waits on exit.
   */
  finish: (record?: boolean) => InlineFinish;
}

/**
 * Runs a due `notify` lookup in-process in parallel with a foreground command's own async work, under
 * `update.lock`, without writing `update.json` until `finish()` runs after the command prints its output.
 * This lets checks complete even in agent shells that kill detached children when the foreground exits.
 * Never throws; returns undefined when mode is not `notify` or no check is due.
 */
export function startInlineCheck(mode: UpdateMode, intervalHours: number, deps: InlineCheckDeps): InlineCheck | undefined {
  if (mode !== 'notify') return undefined;
  const startedAt = deps.now();
  const state = readUpdateState(deps.dir);
  if (!checkDue(state, startedAt, intervalHours)) return undefined;
  const held = tryLock(lookupLockPath(deps.dir), { ...LOOKUP_LOCK, ...deps.lock, waitMs: 0 });
  if (!held) return { finish: () => 'busy' };

  let lockHeld: Held | undefined = held;
  const releaseLock = () => {
    if (!lockHeld) return;
    const h = lockHeld;
    lockHeld = undefined;
    unlock(h);
  };

  const controller = new AbortController();
  let finished = false;
  let settled: LookupOutcome | undefined;

  void latestRelease(deps.run, { noRetries: true, timeoutMs: LOOKUP_TIMEOUT_MS, cwd: deps.dir, signal: controller.signal })
    .then(
      (version) => {
        if (finished) return;
        settled = { ok: true, latest: isStableVersion(version) ? version : null, at: deps.now() };
      },
      (e) => {
        if (finished) return;
        settled = { ok: false, error: clipMessage(e instanceof Error ? e.message : String(e)), at: deps.now() };
      },
    );

  return {
    finish(record = true): InlineFinish {
      if (finished) return 'skipped';
      finished = true;
      try {
        if (!settled) {
          controller.abort();
          return 'aborted';
        }
        if (!record) return 'skipped';
        const outcome = settled;
        const t = transact(deps.dir, (s) => {
          const at = deps.now();
          if (checkDue(s, at, intervalHours)) {
            const attempt = newAttempt(s);
            const attemptAt = startedAt <= at ? startedAt : at;
            const claimed: UpdateState = { ...s, lastAttemptAt: attemptAt, attempt };
            const next = applyAnswer(claimed, attempt, outcome);
            return next ? { next, result: true } : { result: false };
          }
          // Another process claimed an attempt while our lookup ran, but since we still hold update.lock
          // no other lookup is in flight: record our fresh answer for that unanswered attempt.
          if (unansweredAttempt(s)) {
            const next = applyAnswer(s, s.attempt!, outcome);
            return next ? { next, result: true } : { result: false };
          }
          return { result: false };
        });
        return t.ok && t.result ? 'recorded' : 'skipped';
      } finally {
        releaseLock();
      }
    },
  };
}

/**
 * Asks npm for the latest release in `cwd` and records the answer for attempt `seq`. `latest` is null when npm's
 * `latest` tag points at a prerelease, which is never offered. A failure keeps the last answer.
 */
export async function lookUpLatest(dir: string, attempt: Attempt, run: Runner, now: () => number): Promise<CheckResult> {
  let result: { ok: true; latest: string | null; at: number } | { ok: false; error: string; at: number };
  try {
    const version = await latestRelease(run, { noRetries: true, timeoutMs: LOOKUP_TIMEOUT_MS, cwd: dir });
    result = { ok: true, latest: isStableVersion(version) ? version : null, at: now() };
  } catch (e) {
    result = { ok: false, error: clipMessage(e instanceof Error ? e.message : String(e)), at: now() };
  }
  return { ...result, recorded: recordAnswer(dir, attempt, result) };
}

export type BackgroundResult = 'busy' | 'answered' | 'superseded' | CheckResult;

/**
 * The detached process: one lookup at a time, under the lookup lock. A process that finds the lock held
 * leaves, and one that finds its attempt (or a later one) already answered leaves too.
 */
export async function backgroundCheck(dir: string, attempt: Attempt, run: Runner, now: () => number, lock: Partial<LockOptions> = {}): Promise<BackgroundResult> {
  const held = tryLock(lookupLockPath(dir), { ...LOOKUP_LOCK, ...lock, waitMs: 0 });
  if (!held) return 'busy';
  try {
    const s = readUpdateState(dir);
    if ((s.answerSeq ?? 0) >= attempt.seq || (s.lastError?.seq ?? 0) >= attempt.seq) return 'answered';
    if (superseded(s, attempt)) return 'superseded';
    return await lookUpLatest(dir, attempt, run, now);
  } finally {
    unlock(held);
  }
}

/** update.json could not be read or written, so no attempt was claimed and npm was not asked. */
export interface StateFailure { state: 'failed'; error: string }

/**
 * `update --check`: claims an attempt whatever the interval, waits for a running lookup to finish (up to the
 * lookup's own limit), then asks npm under the same lock. `busy` when a lock stayed held by another process;
 * a StateFailure when it was update.json itself that could not be read or written.
 */
export async function checkNow(dir: string, run: Runner, now: () => number, lock: Partial<LockOptions> = {}): Promise<CheckResult | 'busy' | StateFailure> {
  const claimed = claim(dir, 0, now, { force: true, waitMs: 2_000 });
  if (!claimed.ok) return claimed.error === undefined ? 'busy' : { state: 'failed', error: claimed.error };
  const attempt = claimed.result;
  if (!attempt) return 'busy';
  const held = tryLock(lookupLockPath(dir), { ...LOOKUP_LOCK, waitMs: LOOKUP_TIMEOUT_MS + 5_000, ...lock });
  if (!held) return 'busy';
  try {
    return await lookUpLatest(dir, attempt, run, now);
  } finally {
    unlock(held);
  }
}

// --- telling the user -----------------------------------------------------------------------

interface SkillNotice {
  kind: 'skill-older' | 'cli-older';
  version: string;
  message: string;
  command: typeof UPDATE_COMMANDS | typeof SKILL_COMMANDS;
}
export interface UpdateNotice {
  kind: 'available' | 'installed' | 'failed' | 'skill' | 'paused';
  reason?: string;
  current: string;
  latest: string | null;
  message: string;
  command?: SkillNotice['command'];
  skill?: SkillNotice;
}

export const noticeMessage = (current: string, latest: string): string =>
  `OrcaCompass ${latest} is available (this is ${current}).`;

/** The newer stable release the state knows of, if any. */
export const availableUpdate = (state: UpdateState, current: string): string | undefined =>
  state.latest !== undefined && isNewerStable(state.latest, current) ? state.latest : undefined;

type RepairAdvice = (event: AutoResult) => string | undefined;
const rollbackMessage = (advice?: string) => 'Automatic rollback failed. ' +
  (advice ?? 'To repair OrcaCompass, run npm install -g orcacompass@latest');

/**
 * A notice to show now: once per release, again after NOTICE_REPEAT_MS while it is still not installed. A
 * release shown before (kept in a short history) is not shown again within that time, even when `latest`
 * moved away and back. A notice time in the future (the clock was set back) does not hold the notice back.
 */
function matchingEvent(state: UpdateState, current: string): AutoResult | undefined {
  return state.automatic?.pending?.find(v => v.kind === 'installed' ? v.version === current :
    v.stage !== 'lookup' && (v.from === current || v.stage === 'rollback' && v.version === current));
}

function releaseNotice(state: UpdateState, current: string, now: number, installationReason?: string, repair?: RepairAdvice): UpdateNotice | undefined {
  const a = state.automatic;
  const event = matchingEvent(state, current);
  if (event?.stage === 'rollback') return { kind: 'failed', current, latest: event.version,
    message: rollbackMessage(repair?.(event)) };
  if (a?.pauseNotice && a.pausedAt === current && a.highest) {
    const message = pauseReason(current, a.highest);
    return { kind: 'paused', current, latest: null, message, reason: message };
  }
  if (event) return {
    kind: event.kind, current, latest: event.version, command: UPDATE_COMMANDS,
    message: event.kind === 'installed' ? `OrcaCompass updated itself from ${event.from} to ${event.version}.` +
      (event.skillRefresh ? ` ${event.skillRefresh} Project Skills are refreshed manually with ${SKILL_COMMANDS.project} from the project root.` : '') :
      `Automatic update failed at ${event.stage}: ${clipMessage(event.error ?? 'unknown error')}.${event.stopped ? ' Automatic attempts for this release have stopped.' : ''}`,
  };
  if (a?.pausedAt === current) return undefined;
  const latest = availableUpdate(state, current);
  if (!latest) return undefined;
  const shown = state.notified?.find((n) => n.version === latest);
  if (shown && shown.at <= now + CLOCK_SLACK_MS && now - shown.at < NOTICE_REPEAT_MS) return undefined;
  const reason = installationReason ?? (state.automatic?.candidate === latest ? state.automatic.reason : undefined);
  return { kind: 'available', current, latest, message: noticeMessage(current, latest) + (reason ? ' ' + reason : ''), ...(reason && { reason }), command: UPDATE_COMMANDS };
}

export function pendingNotice(state: UpdateState, current: string, now: number, installationReason?: string, stamp?: string, repair?: RepairAdvice): UpdateNotice | undefined {
  const release = releaseNotice(state, current, now, installationReason, repair);
  if (!stamp || stamp.length > 256 || stamp.trim() !== stamp) return release;
  let order: number;
  try { order = compareVersions(stamp, current); } catch { return release; }
  if (!order || order > 0 && state.automatic?.pausedAt === current) return release;
  const shown = state.skillNotified?.find(n => n.current === current && n.stamp === stamp);
  if (shown && shown.at <= now + CLOCK_SLACK_MS && now - shown.at < NOTICE_REPEAT_MS) return release;
  const skill: SkillNotice = order < 0
    ? { kind: 'skill-older', version: stamp, message: `The Skill this agent loaded (${stamp}) is older than the CLI (${current}).`, command: SKILL_COMMANDS }
    : { kind: 'cli-older', version: stamp, message: `The CLI (${current}) is older than the Skill this agent loaded (${stamp}).`, command: UPDATE_COMMANDS };
  return { ...(release ?? { kind: 'skill', current, latest: null, message: skill.message, command: skill.command }), skill };
}

/**
 * Claims the pending notice in one transaction: records it as shown and returns it. Of several commands that
 * find the same notice pending, one gets it. Nothing when the claim cannot be recorded: the notice is then
 * not shown, and stays pending for a later command.
 */
export function claimNotice(dir: string, current: string, now: () => number, installationReason?: string, stamp?: string, installed?: string, repair?: RepairAdvice): UpdateNotice | undefined {
  // Most commands have nothing to show and nothing to record: that costs one small read, and no lock.
  const seen = readUpdateState(dir);
  if (observedVersion(seen, installed) === seen && !pendingNotice(seen, current, now(), installationReason, stamp)) return undefined;
  let rollback: AutoResult | undefined;
  const t = transact(dir, (raw) => {
    const s = observedVersion(raw, installed);
    const at = now();
    const notice = pendingNotice(s, current, at, installationReason, stamp);
    if (!notice) return { next: s === raw ? undefined : s, result: undefined };
    const notified = notice.latest === null ? s.notified : [{ version: notice.latest, at }, ...(s.notified ?? []).filter((n) => n.version !== notice.latest)].slice(0, NOTIFIED_KEEP);
    const event = notice.kind === 'installed' || notice.kind === 'failed' ? matchingEvent(s, current) : undefined;
    if (event?.stage === 'rollback') rollback = event;
    let automatic = event ? { ...s.automatic, pending: s.automatic?.pending?.filter(v => v !== event) } : s.automatic;
    if (notice.kind === 'paused') automatic = { ...automatic, pauseNotice: undefined };
    const skill = notice.skill;
    const skillNotified = skill ? [{ current, stamp: skill.version, at },
      ...(s.skillNotified ?? []).filter(n => n.current !== current || n.stamp !== skill.version)].slice(0, NOTIFIED_KEEP) : s.skillNotified;
    return { next: { ...s, notified, automatic, skillNotified }, result: notice };
  });
  // Verify the exceptional offline backup outside the short notice-claim transaction.
  if (t.ok && t.result && rollback && repair) return { ...t.result, message: rollbackMessage(repair(rollback)) };
  return t.ok ? t.result : undefined;
}

/** The notice as one line of text output. */
export function noticeLine(n: UpdateNotice): string {
  const advice = (command: SkillNotice['command']) =>
    `To update, run \`${command.global}\` (Skill installed for your user) or \`${command.project}\` from the project root (Skill installed in a project).`;
  const line = `update: ${n.message}` + (!n.command || n.kind === 'installed' ? '' : ' ' + advice(n.command));
  return n.skill && n.kind !== 'skill' ? `${line} ${n.skill.message} ${advice(n.skill.command)}` : line;
}
