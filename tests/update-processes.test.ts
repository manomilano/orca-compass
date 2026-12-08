import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { claimAttempt, readUpdateState, statePath } from '../src/update.js';
import { acquireInstall } from '../src/system/install-lock.js';
import { processAlive, unlock } from '../src/system/filelock.js';

// The update state, its lock and the lookup lock across real, separate Node processes, offline: each worker
// is an independent process with a temporary cache folder and a fake lookup that records every call.

const node = process.features as { typescript?: unknown };
const register = pathToFileURL(fileURLToPath(new URL('./helpers/ts-register.mjs', import.meta.url))).href;
const worker = fileURLToPath(new URL('./helpers/update-worker.ts', import.meta.url));
const NOW = Date.now();

let dir: string;
let lookups: string;
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'oc-update-processes-')), 'cache');
  mkdirSync(dir);
  lookups = join(dir, '..', 'lookups.log');
  writeFileSync(lookups, '');
});

/** Runs the worker as an independent `node` process; resolves to its output, parsed. */
const run = <T>(...args: string[]) => new Promise<T>((resolve, reject) => {
  const child = spawn(process.execPath, ['--no-warnings', '--import', register, worker, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out) as T) : reject(new Error(`worker exited with ${code}: ${err}`))));
});
const lookupCount = (): number => readFileSync(lookups, 'utf8').split('\n').filter(Boolean).length;
const writeState = (s: object) => writeFileSync(statePath(dir), JSON.stringify(s));
/** Nothing but the state is left: no lock, no takeover file, no temp file. */
const leftovers = () => readdirSync(dir).filter((f) => f !== 'update.json');
/** A start time far enough ahead for every process to have loaded the sources. */
const startAt = () => String(Date.now() + 2500);
const deadPid = (): number => {
  for (let pid = 999_999; ; pid--) if (!processAlive(pid)) return pid;
};

describe('separate processes', () => {
  it.skipIf(!node.typescript)('a live installer outlasts the lookup stale threshold and only a delegated child enters', async () => {
    const owner = acquireInstall(dir, undefined, 'update')!;
    const earlier = new Date(Date.now() - 31 * 60_000);
    utimesSync(owner.path, earlier, earlier);
    try {
      const attempt = (...token: string[]) => run<{ acquired: boolean }>('install-lock', dir, '0', ...token);
      expect(await attempt()).toEqual({ acquired: false });
      expect(await attempt('wrong')).toEqual({ acquired: false });
      expect(await attempt(owner.content)).toEqual({ acquired: true });
    } finally { unlock(owner); }
    expect(await run('install-lock', dir, '0')).toEqual({ acquired: true });
    expect(leftovers()).toEqual([]);
  });
  it.skipIf(!node.typescript)('of many commands that find a check due, exactly one looks up, and no field is lost', async () => {
    const notified = [{ version: '0.2.8', at: NOW - 1000 }];
    writeState({ lastAttemptAt: NOW - 48 * 3_600_000, lastCheckAt: NOW - 48 * 3_600_000, latest: '0.2.8', answerSeq: 3, attempt: { id: 'aa', seq: 3 }, notified });
    const start = startAt();
    const results = await Promise.all(Array.from({ length: 8 }, () => run<{ scheduled: string; checked: unknown }>('hook', dir, start, lookups, '0.2.9', '50')));
    expect(results.filter((r) => r.scheduled === 'started')).toHaveLength(1);
    for (const r of results) expect(['started', 'not-due', 'not-claimed']).toContain(r.scheduled);
    expect(lookupCount()).toBe(1);
    const s = readUpdateState(dir);
    // The claim and the answer each changed only their own fields; the earlier notice history is still there.
    expect(s).toEqual({
      lastAttemptAt: expect.any(Number), attempt: { id: expect.stringMatching(/^[0-9a-f]{16}$/), seq: 4 },
      lastCheckAt: expect.any(Number), answerSeq: 4, latest: '0.2.9', notified,
    });
    expect(s.lastAttemptAt!).toBeGreaterThan(NOW);
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it.skipIf(!node.typescript)('of commands and notice claims at once, every write that reported success is kept', async () => {
    writeState({ lastAttemptAt: NOW - 48 * 3_600_000, latest: '0.2.8' });
    const start = startAt();
    const hooks = Array.from({ length: 6 }, () => run<{ scheduled: string }>('hook', dir, start, lookups, '0.2.9', '0'));
    const notices = Array.from({ length: 6 }, () => run<{ notice: string | null }>('notice', dir, start));
    const [h, n] = await Promise.all([Promise.all(hooks), Promise.all(notices)]);
    const s = readUpdateState(dir);
    const started = h.filter((r) => r.scheduled === 'started').length;
    expect(started).toBeLessThanOrEqual(1);
    expect(lookupCount()).toBe(started);
    if (started === 1) expect(s).toMatchObject({ attempt: { seq: 1 }, answerSeq: 1, latest: '0.2.9' });
    const shown = n.filter((r) => r.notice !== null);
    expect(shown.length).toBeLessThanOrEqual(1);
    // A notice reported as shown was recorded, and nothing recorded a notice that no one showed.
    if (shown.length === 1) expect(s.notified).toEqual([{ version: '0.2.8', at: expect.any(Number) }]);
    else expect(s.notified).toBeUndefined();
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it.skipIf(!node.typescript)('two contenders for a lock left by a dead process: one takes it over and looks up', async () => {
    const attempt = claimAttempt(dir, 24, () => NOW)!;
    writeFileSync(join(dir, 'update.lock'), JSON.stringify({ pid: deadPid(), host: hostname(), token: 'dead', at: NOW }));
    const start = startAt();
    const results = await Promise.all([1, 2].map(() => run<{ checked: unknown }>('background', dir, start, lookups, '0.2.9', '100', attempt.id, String(attempt.seq))));
    expect(lookupCount()).toBe(1);
    expect(results.filter((r) => typeof r.checked === 'object')).toHaveLength(1);
    // The other found the lock taken, or the attempt already answered.
    for (const r of results.filter((x) => typeof x.checked !== 'object')) expect(['busy', 'answered']).toContain(r.checked);
    expect(readUpdateState(dir)).toMatchObject({ answerSeq: 1, latest: '0.2.9' });
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it.skipIf(!node.typescript)('a displaced owner that finishes late does not replace the newer answer', async () => {
    const older = claimAttempt(dir, 24, () => NOW, { force: true })!;
    const newer = claimAttempt(dir, 24, () => NOW, { force: true })!;
    expect(newer.seq).toBe(older.seq + 1);
    // The older lookup takes the lock and answers slowly; the newer process judges it frozen after 300 ms (a
    // threshold lowered for the test), takes over and answers first.
    const slow = run<{ checked: { ok: boolean; recorded: boolean } }>('background', dir, String(Date.now() + 1500), lookups, '0.2.8', '3000', older.id, String(older.seq));
    const fast = run<{ checked: { ok: boolean; recorded: boolean } }>('background', dir, String(Date.now() + 2500), lookups, '0.2.9', '0', newer.id, String(newer.seq), '300');
    const [late, first] = await Promise.all([slow, fast]);
    expect(lookupCount()).toBe(2);
    expect(first.checked).toMatchObject({ ok: true, recorded: true });
    expect(late.checked).toMatchObject({ ok: true, recorded: false });
    expect(readUpdateState(dir)).toMatchObject({ answerSeq: newer.seq, latest: '0.2.9' });
    // The displaced owner removed nothing that was not its own.
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it.skipIf(!node.typescript)('of several commands that find the same notice, exactly one carries it', async () => {
    writeState({ lastAttemptAt: NOW, lastCheckAt: NOW, latest: '0.2.9' });
    const start = startAt();
    const results = await Promise.all(Array.from({ length: 8 }, () => run<{ notice: string | null; skill?: string }>('notice', dir, start, '0.2.6')));
    expect(results.filter((r) => r.notice === '0.2.9')).toHaveLength(1);
    expect(results.filter((r) => r.notice === null)).toHaveLength(7);
    expect(results.filter(r => r.skill)).toEqual([{ notice: '0.2.9', skill: '0.2.6' }]);
    expect(readUpdateState(dir).notified).toEqual([{ version: '0.2.9', at: expect.any(Number) }]);
    expect(existsSync(join(dir, 'update.json.lock'))).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 30_000);
});
