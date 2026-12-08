import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { latestRelease } from './install.js';
import { isNewerStable, isStableVersion } from './semver.js';
import type { Detach, Runner } from './system/run.js';
import type { UpdateConfig, UpdateMode } from './types.js';

// The update check: at most once per interval a detached process asks npm for the latest release and
// records the answer in update.json in the cache folder; commands read that file and pass a notice on.
// Nothing here installs anything.

const HOUR = 3_600_000;
/** A notice the user has seen is repeated after this long if they still have not updated. */
export const NOTICE_REPEAT_MS = 7 * 24 * HOUR;
/** The background lookup is killed after this long. */
export const LOOKUP_TIMEOUT_MS = 20_000;
/** A lock older than this belongs to a lookup that is long over, whatever its process is doing now. */
const LOCK_STALE_MS = 2 * 60_000;

/** The hidden command the detached process runs. */
export const BACKGROUND_COMMAND = '__update-check';

/** The commands to tell the user: one for a Skill installed for the user, one for a Skill installed in a project. */
export const UPDATE_COMMANDS = { global: 'orcacompass update --global --yes', project: 'orcacompass update --yes' } as const;

export const statePath = (dir: string): string => join(dir, 'update.json');
const lockPath = (dir: string): string => join(dir, 'update.lock');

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

export interface UpdateState {
  /** When a check last started, successful or not. */
  lastAttemptAt?: number;
  /** When a check last got an answer. */
  lastCheckAt?: number;
  /** The stable release npm's `latest` tag pointed at on the last answer; absent when it pointed at none. */
  latest?: string;
  lastError?: { at: number; message: string };
  /** The release the user was last told about, and when. */
  notified?: { version: string; at: number };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** A missing, truncated or invalid file is no state; a field of the wrong shape is left out. */
export function readUpdateState(dir: string): UpdateState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statePath(dir), 'utf8'));
  } catch {
    return {};
  }
  if (!isObj(raw)) return {};
  const s: UpdateState = {};
  if (isTime(raw.lastAttemptAt)) s.lastAttemptAt = raw.lastAttemptAt;
  if (isTime(raw.lastCheckAt)) s.lastCheckAt = raw.lastCheckAt;
  if (typeof raw.latest === 'string' && isStableVersion(raw.latest)) s.latest = raw.latest;
  const e = raw.lastError;
  if (isObj(e) && isTime(e.at) && typeof e.message === 'string') s.lastError = { at: e.at, message: e.message };
  const n = raw.notified;
  if (isObj(n) && isTime(n.at) && typeof n.version === 'string') s.notified = { version: n.version, at: n.at };
  return s;
}

/**
 * Applies `change` to the state as it is on disk now and replaces the file in one step. Returns whether it
 * was written; a failure is not an error for anyone.
 */
export function updateUpdateState(dir: string, change: (s: UpdateState) => UpdateState): boolean {
  try {
    const next = change(readUpdateState(dir));
    mkdirSync(dir, { recursive: true });
    const tmp = `${statePath(dir)}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(tmp, statePath(dir));
    return true;
  } catch {
    return false;
  }
}

// --- the scheduled check --------------------------------------------------------------------

/**
 * Whether a check is due. A last attempt in the future (the clock was set back) is due, so it cannot hold
 * checks off until the clock catches up.
 */
export function checkDue(state: UpdateState, now: number, intervalHours: number): boolean {
  const last = state.lastAttemptAt;
  return last === undefined || last > now || now - last >= intervalHours * HOUR;
}

export interface ScheduleDeps {
  dir: string;
  now: number;
  spawn: Detach;
  /** The command line of the background check, without the attempt time. */
  command: [cmd: string, ...args: string[]];
}

/**
 * Starts the background check when one is due: records the attempt first, so a failed or slow check still
 * waits a full interval, then starts the detached process in the cache folder. Costs one small file read
 * when no check is due. Never throws.
 */
export function scheduleCheck(mode: UpdateMode, intervalHours: number, deps: ScheduleDeps): 'off' | 'not-due' | 'unrecorded' | 'started' | 'not-started' {
  if (mode === 'off') return 'off';
  if (!checkDue(readUpdateState(deps.dir), deps.now, intervalHours)) return 'not-due';
  // Without a record of the attempt every command would start one.
  if (!updateUpdateState(deps.dir, (s) => ({ ...s, lastAttemptAt: deps.now }))) return 'unrecorded';
  const [cmd, ...args] = deps.command;
  try {
    return deps.spawn(cmd, [...args, '--attempt', String(deps.now)], { cwd: deps.dir }) ? 'started' : 'not-started';
  } catch {
    return 'not-started';
  }
}

// --- the lock -------------------------------------------------------------------------------

export interface LockDeps {
  now: () => number;
  pid: number;
  /** Whether a process with this id exists. */
  alive: (pid: number) => boolean;
}

export const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, under another user.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Takes the lookup lock by creating its file exclusively. A lock whose process is gone, or that is older than
 * any lookup can run, is taken over. Returns whether this process holds it.
 */
export function acquireLock(dir: string, deps: LockDeps): boolean {
  const path = lockPath(dir);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return false;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, JSON.stringify({ pid: deps.pid, at: deps.now() }), { flag: 'wx' });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false;
    }
    if (!lockIsStale(path, deps)) return false;
    // Move the stale lock aside rather than delete it: of two processes taking it over, only one can move it.
    const aside = `${path}.${deps.pid}.stale`;
    try {
      renameSync(path, aside);
      rmSync(aside, { force: true });
    } catch {
      return false;
    }
  }
  return false;
}

function lockIsStale(path: string, deps: LockDeps): boolean {
  const now = deps.now();
  let held: unknown;
  try {
    held = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    // Being written right now, or damaged: judge it by its age.
    try {
      return now - statSync(path).mtimeMs > LOCK_STALE_MS;
    } catch {
      return false;
    }
  }
  if (!isObj(held) || !isTime(held.pid) || !isTime(held.at)) return true;
  return !deps.alive(held.pid) || now - held.at > LOCK_STALE_MS || held.at > now + LOCK_STALE_MS;
}

export function releaseLock(dir: string, pid: number): void {
  try {
    const held = JSON.parse(readFileSync(lockPath(dir), 'utf8'));
    if (isObj(held) && held.pid === pid) rmSync(lockPath(dir), { force: true });
  } catch {
    // Already gone or taken over.
  }
}

// --- the lookup -----------------------------------------------------------------------------

export type CheckResult = { ok: true; latest: string | null; at: number } | { ok: false; error: string; at: number };

/**
 * Asks npm for the latest release and records the answer. `latest` is null when npm's `latest` tag points
 * at a prerelease, which is never offered. A failure keeps the last answer and records the error.
 */
export async function lookUpLatest(dir: string, run: Runner, now: () => number, cwd = dir): Promise<CheckResult> {
  let result: CheckResult;
  try {
    const version = await latestRelease(run, { noRetries: true, timeoutMs: LOOKUP_TIMEOUT_MS, cwd });
    result = { ok: true, latest: isStableVersion(version) ? version : null, at: now() };
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e), at: now() };
  }
  updateUpdateState(dir, (s) => {
    if (!result.ok) return { ...s, lastError: { at: result.at, message: result.error.slice(0, 500) } };
    const { latest: _latest, lastError: _error, ...rest } = s;
    return { ...rest, lastCheckAt: result.at, ...(result.latest ? { latest: result.latest } : {}) };
  });
  return result;
}

/**
 * The detached process: one lookup at a time. A process that finds the lock held leaves, and one that takes
 * the lock after another lookup already answered this attempt leaves too.
 */
export async function backgroundCheck(attempt: number, dir: string, run: Runner, lock: LockDeps): Promise<void> {
  if (!acquireLock(dir, lock)) return;
  try {
    const s = readUpdateState(dir);
    const now = lock.now();
    // Times in the future (the clock was set back) say nothing about this attempt.
    const answered = [s.lastCheckAt, s.lastError?.at].some((t) => t !== undefined && t >= attempt && t <= now);
    if (answered) return;
    await lookUpLatest(dir, run, lock.now);
  } finally {
    releaseLock(dir, lock.pid);
  }
}

// --- telling the user -----------------------------------------------------------------------

export interface UpdateNotice {
  current: string;
  latest: string;
  message: string;
  command: typeof UPDATE_COMMANDS;
}

export const noticeMessage = (current: string, latest: string): string =>
  `OrcaCompass ${latest} is available (this is ${current}).`;

/** The newer stable release the state knows of, if any. */
export const availableUpdate = (state: UpdateState, current: string): string | undefined =>
  state.latest !== undefined && isNewerStable(state.latest, current) ? state.latest : undefined;

/** A notice to show now: once per new release, again after NOTICE_REPEAT_MS while it is still not installed. */
export function pendingNotice(state: UpdateState, current: string, now: number): UpdateNotice | undefined {
  const latest = availableUpdate(state, current);
  if (!latest) return undefined;
  const n = state.notified;
  if (n && n.version === latest && n.at <= now && now - n.at < NOTICE_REPEAT_MS) return undefined;
  return { current, latest, message: noticeMessage(current, latest), command: UPDATE_COMMANDS };
}

/** Records that the user was told about this release. */
export function markNotified(dir: string, version: string, now: number): void {
  updateUpdateState(dir, (s) => ({ ...s, notified: { version, at: now } }));
}

/** The notice as one line of text output. */
export const noticeLine = (n: UpdateNotice): string =>
  `update: ${n.message} To update, run \`${n.command.global}\` (Skill installed for your user) or \`${n.command.project}\` from the project root (Skill installed in a project).`;
