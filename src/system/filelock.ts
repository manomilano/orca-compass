import { randomBytes } from 'node:crypto';
import { closeSync, futimesSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

// A lock file shared by separate processes, on the same pattern as the reservation ledger's lock
// (src/routing/reservations.ts), which stays as it is: an exclusive create takes the lock; a lock whose owner
// is gone is taken over under a takeover file, and only the exact lock that was judged is ever removed.

export interface LockOptions {
  /** A lock of another host, or one that names no owner, is taken over once it is this old. */
  staleMs: number;
  createParent?: boolean;
  /** Same record for the profile and account locks of one installer. */
  record?: string;
  onError?: (error: Error) => void;
  /** Identifies lock owners allowed to delegate to a child installer. */
  purpose?: string;
  /** Refreshes the file age while a long-running install or interactive prompt owns it. */
  heartbeatMs?: number;
  /**
   * A lock of a live process on this host is respected this long. Longer, its pid was reused by another
   * process or the owner froze: it is taken over.
   */
  liveOwnerMaxMs: number;
  /** How long to keep trying when the lock is held; 0 tries once (and takes over an abandoned lock). */
  waitMs?: number;
  /** Whether a process with this id exists; tests replace it. */
  alive?: (pid: number) => boolean;
}

/** A lock file this process created: its path and the record it holds, which no other lock carries. */
export interface Held {
  path: string;
  content: string;
  heartbeat?: NodeJS.Timeout;
}

/** A takeover file is held for an instant: one this old was left by a process that crashed or froze. */
const TAKEOVER_STALE_MS = 5_000;

/** `process.kill(pid, 0)` tests for existence on Windows and POSIX alike: ESRCH means no such process. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const ownRecord = (purpose?: string): string => JSON.stringify({ purpose, pid: process.pid, host: hostname(), token: randomBytes(8).toString('hex'), at: Date.now() });

function owner(content: string): { pid: number; host: string } | undefined {
  try {
    const v: unknown = JSON.parse(content);
    if (typeof v === 'object' && v !== null && Number.isSafeInteger((v as { pid?: unknown }).pid) && (v as { pid: number }).pid > 0
      && typeof (v as { host?: unknown }).host === 'string') {
      return { pid: (v as { pid: number }).pid, host: (v as { host: string }).host };
    }
  } catch { /* not a record of this module */ }
  return undefined;
}

/**
 * Whether a lock may be taken over: its owner on this host is gone (at once), a live owner on this host has
 * held it past `liveOwnerMaxMs`, or a lock of another host or without an owner is past `staleMs`.
 */
function abandoned(content: string, ageMs: number, staleMs: number, liveOwnerMaxMs: number, alive: (pid: number) => boolean): boolean {
  const o = owner(content);
  if (o !== undefined && o.host === hostname()) return !alive(o.pid) || ageMs > liveOwnerMaxMs;
  return ageMs > staleMs;
}

/** What Windows reports for a moment while another process creates, renames or deletes the file. */
const transient = (e: unknown): boolean => ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');

/**
 * Runs a file operation again while Windows refuses it for a moment (EPERM, EACCES, EBUSY: a scanner, an
 * indexer or another reader has the file open): up to `attempts` tries, `pauseMs` apart. Any other error,
 * and the last refusal, is thrown.
 */
export function retryTransient<T>(op: () => T, attempts = 20, pauseMs = 5): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return op();
    } catch (e) {
      if (attempt >= attempts || !transient(e)) throw e;
      sleepSync(pauseMs);
    }
  }
}

function inspect(path: string): { content: string; ageMs: number } | undefined {
  try {
    // Content first: a newer lock replacing it in between then looks younger, never older, than it is.
    const content = readFileSync(path, 'utf8');
    return { content, ageMs: Date.now() - statSync(path).mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * The only way a lock file is removed. It is renamed away, then its content is compared with the one that was
 * judged: when another process replaced it meanwhile it is put back with a hard link, which fails harmlessly
 * when a newer lock is already in place.
 */
function retire(path: string, expected: string, diagnose = false): 'retired' | 'mismatch' | 'missing' | 'busy' {
  const dead = `${path}.${randomBytes(6).toString('hex')}.dead`;
  try {
    renameSync(path, dead);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    if (diagnose) throw e;
    return 'busy';
  }
  let moved: string | undefined;
  try { moved = readFileSync(dead, 'utf8'); } catch { /* unreadable: treat as another lock */ }
  const matched = moved === expected;
  if (!matched) {
    try { linkSync(dead, path); } catch { /* a newer lock is already in place */ }
  }
  try { unlinkSync(dead); } catch { /* removed already */ }
  return matched ? 'retired' : 'mismatch';
}

function create(held: Held, diagnose = false): boolean {
  let fd: number;
  try {
    fd = openSync(held.path, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST' || (!diagnose && transient(e))) return false;
    throw e;
  }
  try {
    writeFileSync(fd, held.content);
  } catch (e) {
    closeSync(fd);
    try { unlinkSync(held.path); } catch { /* best effort */ }
    throw e;
  }
  closeSync(fd);
  return true;
}

/**
 * Removes the lock when it is abandoned, holding the takeover file so that of many processes judging the same
 * dead lock only one removes it, on a judgment made again under the takeover file.
 */
function takeOver(path: string, opts: LockOptions, alive: (pid: number) => boolean): boolean {
  const claim: Held = { path: `${path}.takeover`, content: ownRecord() };
  if (!create(claim, Boolean(opts.onError))) {
    const left = inspect(claim.path);
    if (left !== undefined && abandoned(left.content, left.ageMs, TAKEOVER_STALE_MS, TAKEOVER_STALE_MS, alive)) retire(claim.path, left.content);
    return false;
  }
  try {
    const found = inspect(path);
    return found !== undefined && abandoned(found.content, found.ageMs, opts.staleMs, opts.liveOwnerMaxMs, alive) && retire(path, found.content, Boolean(opts.onError)) === 'retired';
  } finally {
    unlock(claim);
  }
}

export function lockActive(path: string, options: LockOptions): boolean {
  const found = inspect(path);
  return Boolean(found && !abandoned(found.content, found.ageMs, options.staleMs, options.liveOwnerMaxMs, options.alive ?? processAlive));
}

/** Takes the lock, or returns undefined when another process holds it for longer than `waitMs`. Never throws. */
export function tryLock(path: string, opts: LockOptions): Held | undefined {
  const held: Held = { path, content: opts.record ?? ownRecord(opts.purpose) };
  const alive = opts.alive ?? processAlive;
  const deadline = Date.now() + (opts.waitMs ?? 0);
  try {
    if (opts.createParent !== false) mkdirSync(dirname(path), { recursive: true });
    for (let round = 0; ; round++) {
      if (create(held, Boolean(opts.onError))) {
        if (opts.heartbeatMs) held.heartbeat = setInterval(() => refresh(held), opts.heartbeatMs).unref();
        return held;
      }
      const found = inspect(path);
      if (!found && opts.onError) {
        // An existing directory, unreadable path or failed create is an I/O problem.
        try { readFileSync(path, 'utf8'); } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      }
      if (found !== undefined && abandoned(found.content, found.ageMs, opts.staleMs, opts.liveOwnerMaxMs, alive) && takeOver(path, opts, alive)) continue;
      // Once around after a takeover attempt even without waiting: the lock may have been free by then.
      if (Date.now() >= deadline && round > 0) return undefined;
      if (Date.now() < deadline) sleepSync(5 + Math.floor(Math.random() * 20));
    }
  } catch (e) {
    opts.onError?.(e as Error);
    return undefined;
  }
}

/** Whether the lock is still the one this process created. */
export function holds(held: Held): boolean {
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(held.path, 'utf8') === held.content;
    } catch (e) {
      if (attempt >= 2 || ((e as NodeJS.ErrnoException).code !== 'ENOENT' && !transient(e))) return false;
      sleepSync(3);
    }
  }
}

/** Refresh the open file only after checking its record. A successor at the path cannot be touched. */
function refresh(held: Held): void {
  let fd: number | undefined;
  try {
    fd = openSync(held.path, 'r+');
    if (readFileSync(fd, 'utf8') === held.content) {
      const now = new Date();
      futimesSync(fd, now, now);
    }
  } catch { /* a transient failure can wait for the next heartbeat */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Removes the lock when it is still ours; a holder that was taken over removes nothing. */
export function unlock(held: Held): void {
  clearInterval(held.heartbeat);
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!holds(held)) return;
    if (retire(held.path, held.content) !== 'busy') return;
    sleepSync(5);
  }
}
