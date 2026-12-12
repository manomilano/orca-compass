import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type MainDeps } from '../src/cli.js';
import { compareVersions, isNewerStable, versionParts } from '../src/semver.js';
import type { Detach, Runner } from '../src/system/run.js';
import {
  backgroundCheck, BACKGROUND_COMMAND, checkDue, claimAttempt, effectiveMode, LOOKUP_LOCK, NOTICE_REPEAT_MS, pendingNotice, readUpdateState, scheduleCheck,
  statePath, UNANSWERED_RETRY_MS, UPDATE_COMMANDS, type UpdateState,
} from '../src/update.js';
import { holds, tryLock, unlock } from '../src/system/filelock.js';
import { configPath } from '../src/paths.js';
import { fakeDeps, NOW } from './helpers/fakes.js';

const HOUR = 3_600_000;
const CURRENT = '0.2.7';

let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const out = () => stdout.join('\n');
const savedHome = process.env.ORCACOMPASS_HOME;
let cache: string;

beforeEach(() => {
  process.env.ORCACOMPASS_HOME = mkdtempSync(join(tmpdir(), 'oc-update-'));
  cache = join(process.env.ORCACOMPASS_HOME, 'cache');
  const home = mkdtempSync(join(tmpdir(), 'oc-update-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  stdout = [];
  stderr = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (savedHome === undefined) delete process.env.ORCACOMPASS_HOME;
  else process.env.ORCACOMPASS_HOME = savedHome;
});

const writeState = (s: object | string) => {
  mkdirSync(cache, { recursive: true });
  writeFileSync(statePath(cache), typeof s === 'string' ? s : JSON.stringify(s));
};
const state = (): UpdateState => readUpdateState(cache);
const rawState = () => JSON.parse(readFileSync(statePath(cache), 'utf8'));
/** The first attempt claimed: a random id of 16 hex digits and number 1. */
const FIRST = { id: expect.stringMatching(/^[0-9a-f]{16}$/), seq: 1 };
/** The background command line a spawn carried, without the CLI path, to run it in the test. */
const background = (s: { args: string[] }): string[] => s.args.slice(1);

interface Spawned { cmd: string; args: string[]; cwd: string }

/** The fake machine with update checks on: spawns are recorded, npm answers `latest`. */
function updateDeps(opts: { env?: NodeJS.ProcessEnv; latest?: string; npm?: Runner; now?: number; version?: string } = {}) {
  const spawned: Spawned[] = [];
  const npmCalls: { args: string[]; cwd?: string; timeoutMs?: number }[] = [];
  const spawn: Detach = (cmd, args, o) => {
    spawned.push({ cmd, args, cwd: o.cwd });
    return true;
  };
  const npm: Runner = opts.npm ?? (async (_cmd, args, o) => {
    npmCalls.push({ args, cwd: o?.cwd, timeoutMs: o?.timeoutMs });
    return { code: 0, stdout: JSON.stringify(opts.latest ?? '0.2.8'), stderr: '' };
  });
  const deps: MainDeps = {
    ...fakeDeps,
    now: opts.now ?? NOW,
    update: { env: opts.env ?? {}, spawn, run: npm, version: opts.version ?? CURRENT, alive: () => false },
  };
  return { deps, spawned, npmCalls };
}

async function run(args: string[], deps: MainDeps): Promise<number> {
  stdout = [];
  stderr = [];
  return main(args, io, deps);
}

// --- versions -------------------------------------------------------------------------------

describe('versions', () => {
  it('keeps the strict SemVer parser and order the installer used', () => {
    expect(() => versionParts('1.2')).toThrow();
    expect(() => versionParts('v1.2.3')).toThrow();
    expect(() => versionParts('1.2.3-01')).toThrow();
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-rc.10', '1.0.0-rc.9')).toBe(1);
    expect(compareVersions('1.2.3+build', '1.2.3')).toBe(0);
  });

  it.each([
    ['0.2.8', '0.2.7', true], ['0.10.0', '0.9.9', true], ['1.0.0', '0.2.7', true],
    ['0.2.7', '0.2.7', false], ['0.2.6', '0.2.7', false],
    ['0.3.0-rc.1', '0.2.7', false], ['0.2.8+build', '0.2.7', false], ['latest', '0.2.7', false], ['0.2', '0.2.7', false], ['', '0.2.7', false],
    // A prerelease build is behind the release of the same numbers.
    ['0.2.8', '0.2.8-rc.1', true],
  ])('%s is a stable release newer than %s: %s', (candidate, current, newer) => {
    expect(isNewerStable(candidate, current)).toBe(newer);
  });
});

// --- mode -----------------------------------------------------------------------------------

describe('effectiveMode', () => {
  const notify = { mode: 'notify', modeSource: 'config' } as const;

  it.each([
    [{ ORCACOMPASS_UPDATE: 'off' }, 'ORCACOMPASS_UPDATE'], [{ ORCACOMPASS_UPDATE: 'OFF' }, 'ORCACOMPASS_UPDATE'],
    [{ NO_UPDATE_NOTIFIER: '1' }, 'NO_UPDATE_NOTIFIER'], [{ NO_UPDATE_NOTIFIER: 'false' }, 'NO_UPDATE_NOTIFIER'],
    [{ CI: 'true' }, 'CI'], [{ CI: '1' }, 'CI'], [{ CI: 'github' }, 'CI'],
  ])('%j turns checks off', (env, variable) => {
    expect(effectiveMode(notify, env)).toEqual({ mode: 'off', source: 'environment', variable });
  });

  it.each([{}, { CI: '' }, { CI: '0' }, { CI: 'false' }, { NO_UPDATE_NOTIFIER: '' }, { ORCACOMPASS_UPDATE: 'notify' }])('%j leaves the mode alone', (env) => {
    expect(effectiveMode(notify, env)).toEqual({ mode: 'notify', source: 'config' });
  });

  it.each(['auto', 'notify', 'on', 'AUTO'])('ORCACOMPASS_UPDATE=%s cannot turn on what the config turned off', (value) => {
    expect(effectiveMode({ mode: 'off', modeSource: 'config' }, { ORCACOMPASS_UPDATE: value })).toEqual({ mode: 'off', source: 'config' });
    expect(effectiveMode({ mode: 'notify', modeSource: 'default' }, { ORCACOMPASS_UPDATE: value }).mode).toBe('notify');
  });
});

// --- state and interval ---------------------------------------------------------------------

describe('the state file', () => {
  it.each(['', '{"lastAttemptAt": 17', 'null', '[]', '"x"', '{"lastAttemptAt": "yesterday", "latest": "0.3.0-rc.1"}'])('reads %j as no state', (text) => {
    writeState(text);
    expect(state()).toEqual({});
  });

  it('keeps the valid fields of a partly damaged file', () => {
    writeState({ lastAttemptAt: NOW, lastCheckAt: -1, latest: 'bogus', lastError: { at: NOW, message: 'offline' }, notified: { version: '0.2.8' } });
    expect(state()).toEqual({ lastAttemptAt: NOW, lastError: { at: NOW, message: 'offline', seq: 0 } });
  });

  it('replaces a damaged file on the next write and never creates config.json', async () => {
    writeState('{"lastAtt');
    const { deps, spawned } = updateDeps();
    expect(await run(['rejected', '--json'], deps)).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(rawState()).toEqual({ lastAttemptAt: NOW, attempt: FIRST });
    expect(existsSync(configPath())).toBe(false);
  });
});

describe('checkDue', () => {
  it.each([
    [{}, NOW, true],
    [{ lastAttemptAt: NOW - 23 * HOUR }, NOW, false],
    [{ lastAttemptAt: NOW - 24 * HOUR }, NOW, true],
    [{ lastAttemptAt: NOW - 47 * HOUR }, NOW, false],
    // The clock was set back: the stored attempt is in the future.
    [{ lastAttemptAt: NOW + HOUR }, NOW, true],
    // An unanswered attempt (e.g. detached child killed by an agent shell) retries after UNANSWERED_RETRY_MS, not 24h.
    [{ lastAttemptAt: NOW - (UNANSWERED_RETRY_MS - 1), attempt: { id: 'aa', seq: 3 }, answerSeq: 2 }, NOW, false],
    [{ lastAttemptAt: NOW - UNANSWERED_RETRY_MS, attempt: { id: 'aa', seq: 3 }, answerSeq: 2 }, NOW, true],
    // An answered or failed attempt still waits the full interval.
    [{ lastAttemptAt: NOW - HOUR, attempt: { id: 'aa', seq: 3 }, answerSeq: 3 }, NOW, false],
    [{ lastAttemptAt: NOW - HOUR, attempt: { id: 'aa', seq: 3 }, lastError: { at: NOW - HOUR + 1000, message: 'offline', seq: 3 } }, NOW, false],
  ])('%j at the given time with 24h → due %s (48h interval in one case)', (s, now, due) => {
    const interval = s.lastAttemptAt === NOW - 47 * HOUR ? 48 : 24;
    expect(checkDue(s, now, interval)).toBe(due);
  });

  it('does not hurry unanswered attempts in automatic mode', () => {
    const s: UpdateState = { lastAttemptAt: NOW - HOUR, attempt: { id: 'aa', seq: 3 }, answerSeq: 2 };
    expect(checkDue(s, NOW, 24, true)).toBe(false);
    expect(checkDue(s, NOW, 24, false)).toBe(true);
  });
});

describe('scheduleCheck', () => {
  const spawnInto = (calls: unknown[]): Detach => (cmd, args, o) => (calls.push({ cmd, args, o }), true);

  it('records the attempt before starting the process in the cache folder', () => {
    const calls: { args: string[]; o: { cwd: string } }[] = [];
    const spawn: Detach = (cmd, args, o) => {
      // The attempt is on disk before the process exists.
      expect(readUpdateState(cache).lastAttemptAt).toBe(NOW);
      calls.push({ args, o });
      return true;
    };
    expect(scheduleCheck('notify', 24, { dir: cache, now: () => NOW, spawn, command: ['node', 'cli.js', BACKGROUND_COMMAND] })).toBe('started');
    const { attempt } = readUpdateState(cache);
    expect(attempt).toEqual(FIRST);
    expect(calls).toEqual([{ args: ['cli.js', BACKGROUND_COMMAND, '--cache-dir', cache, '--attempt', attempt!.id, '--seq', '1'], o: { cwd: cache } }]);
  });

  it('does nothing when off, reading nothing', () => {
    const calls: unknown[] = [];
    expect(scheduleCheck('off', 24, { dir: cache, now: () => NOW, spawn: spawnInto(calls), command: ['node'] })).toBe('off');
    expect(calls).toEqual([]);
    expect(existsSync(statePath(cache))).toBe(false);
  });

  it('starts no process when the attempt cannot be recorded', () => {
    const calls: unknown[] = [];
    // The cache folder is a file: nothing can be written in it.
    writeFileSync(join(process.env.ORCACOMPASS_HOME!, 'blocked'), '');
    expect(scheduleCheck('notify', 24, { dir: join(process.env.ORCACOMPASS_HOME!, 'blocked'), now: () => NOW, spawn: spawnInto(calls), command: ['node'] })).toBe('not-claimed');
    expect(calls).toEqual([]);
  });
});

// --- the hook in main ----------------------------------------------------------------------

describe('the check after a command', () => {
  it('completes a due notify lookup in-process during route and status without spawning a detached child, then waits the interval', async () => {
    const { deps, spawned, npmCalls } = updateDeps({ latest: '0.2.8' });
    expect(await run(['route', '--tier', 'daily', '--json'], deps)).toBe(0);
    expect(spawned).toEqual([]);
    expect(npmCalls).toEqual([{ args: ['view', 'orcacompass', 'dist-tags.latest', '--json', '--fetch-retries=0'], cwd: cache, timeoutMs: 20_000 }]);
    expect(state()).toEqual({ lastAttemptAt: NOW, attempt: FIRST, lastCheckAt: NOW, answerSeq: 1, latest: '0.2.8' });
    expect(existsSync(join(cache, 'update.lock'))).toBe(false);

    for (const now of [NOW + HOUR, NOW + 23 * HOUR]) {
      expect(await run(['status', '--json'], { ...deps, now })).toBe(0);
    }
    expect(npmCalls).toHaveLength(1);
    expect(spawned).toEqual([]);
    expect(await run(['status', '--json'], { ...deps, now: NOW + 24 * HOUR })).toBe(0);
    expect(npmCalls).toHaveLength(2);
    expect(spawned).toEqual([]);
    expect(state()).toMatchObject({ lastAttemptAt: NOW + 24 * HOUR, lastCheckAt: NOW + 24 * HOUR, answerSeq: 2, latest: '0.2.8' });
  });

  it('starts one detached check after fast commands when due, then none until the interval has passed once answered', async () => {
    const { deps, spawned, npmCalls } = updateDeps();
    expect(await run(['rejected'], deps)).toBe(0);
    const id = state().attempt?.id;
    expect(spawned).toEqual([{
      cmd: process.execPath, args: [expect.stringMatching(/cli\.(ts|js)$/), BACKGROUND_COMMAND, '--cache-dir', cache, '--attempt', id, '--seq', '1'], cwd: cache,
    }]);
    expect(npmCalls).toEqual([]);
    expect(state()).toEqual({ lastAttemptAt: NOW, attempt: FIRST });
    expect(await run(background(spawned[0]!), { ...deps, now: NOW + 500 })).toBe(0);

    for (const now of [NOW + HOUR, NOW + 23 * HOUR]) {
      expect(await run(['rejected'], { ...deps, now })).toBe(0);
    }
    expect(spawned).toHaveLength(1);
    expect(await run(['rejected'], { ...deps, now: NOW + 24 * HOUR })).toBe(0);
    expect(spawned).toHaveLength(2);
  });

  it('aborts a slow/hanging in-process lookup immediately when route finishes, cleans up update.lock, and falls back to detached spawn', async () => {
    let seenSignal: AbortSignal | undefined;
    const hanging: Runner = (_cmd, _args, opts) => {
      seenSignal = opts?.signal;
      return new Promise(() => {});
    };
    const { deps, spawned } = updateDeps({ npm: hanging });
    const started = Date.now();
    expect(await run(['route', '--tier', 'daily', '--json'], deps)).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(JSON.parse(out()).status).toBe('ok');
    expect(seenSignal?.aborted).toBe(true);
    expect(existsSync(join(cache, 'update.lock'))).toBe(false);
    expect(spawned).toHaveLength(1);
    expect(state()).toEqual({ lastAttemptAt: NOW, attempt: FIRST });
  });

  it('never breaks route output or exit code when the in-process lookup fails, and waits the full interval', async () => {
    const { deps, spawned } = updateDeps({ npm: async () => ({ code: 1, stdout: '', stderr: 'npm ERR! network ECONNREFUSED' }) });
    expect(await run(['route', '--tier', 'daily', '--json'], deps)).toBe(0);
    const doc = JSON.parse(out());
    expect(doc.status).toBe('ok');
    expect(stderr).toEqual([]);
    expect(spawned).toEqual([]);
    expect(state()).toEqual({ lastAttemptAt: NOW, attempt: FIRST, lastError: { at: NOW, message: 'npm ERR! network ECONNREFUSED', seq: 1 } });

    // A failed lookup still waits a full interval.
    expect(await run(['route', '--tier', 'daily', '--json'], { ...deps, now: NOW + 23 * HOUR })).toBe(0);
    expect(state().attempt?.seq).toBe(1);
    expect(await run(['route', '--tier', 'daily', '--json'], { ...deps, now: NOW + 24 * HOUR })).toBe(0);
    expect(state().attempt?.seq).toBe(2);
  });

  it('recovers from an unanswered/killed attempt after UNANSWERED_RETRY_MS without stampeding', async () => {
    writeState({ lastAttemptAt: NOW, attempt: { id: '47e51e8d98012ffb', seq: 3 }, answerSeq: 2, latest: '0.2.9' });
    const { deps, spawned, npmCalls } = updateDeps({ latest: '0.3.0' });
    // Before the cooldown passes, no retry runs (prevents stampedes and overlapping a live background check).
    expect(await run(['status', '--json'], { ...deps, now: NOW + UNANSWERED_RETRY_MS - 1 })).toBe(0);
    expect(npmCalls).toEqual([]);
    expect(spawned).toEqual([]);

    // Once the cooldown passes, the next command recovers and records answerSeq/latest cleanly.
    expect(await run(['status', '--json'], { ...deps, now: NOW + UNANSWERED_RETRY_MS })).toBe(0);
    expect(npmCalls).toHaveLength(1);
    expect(spawned).toEqual([]);
    expect(state()).toMatchObject({
      lastAttemptAt: NOW + UNANSWERED_RETRY_MS,
      attempt: { seq: 4 },
      lastCheckAt: NOW + UNANSWERED_RETRY_MS,
      answerSeq: 4,
      latest: '0.3.0',
    });
  });

  it('records an inline lookup answer for an unanswered attempt claimed concurrently while update.lock was held', async () => {
    let claimedWhileRunning: { id: string; seq: number } | undefined;
    const npm: Runner = async () => {
      // Simulate another command (e.g. `rejected`) claiming an attempt while this inline lookup holds update.lock.
      claimedWhileRunning = claimAttempt(cache, 24, () => NOW + 100);
      return { code: 0, stdout: '"0.3.0"', stderr: '' };
    };
    const { deps, spawned } = updateDeps({ npm });
    expect(await run(['route', '--tier', 'daily', '--json'], deps)).toBe(0);
    expect(claimedWhileRunning).toEqual(FIRST);
    expect(spawned).toEqual([]);
    expect(state()).toEqual({
      lastAttemptAt: NOW + 100,
      attempt: claimedWhileRunning,
      lastCheckAt: NOW,
      answerSeq: 1,
      latest: '0.3.0',
    });
    expect(existsSync(join(cache, 'update.lock'))).toBe(false);
  });

  it('waits a full interval after a failed check, not until the next command', async () => {
    const { deps, spawned } = updateDeps({ npm: async () => ({ code: null, stdout: '', stderr: '', error: 'timed out after 20000 ms' }) });
    expect(await run(['rejected'], deps)).toBe(0);
    // The detached process runs and fails.
    expect(await run(background(spawned[0]!), { ...deps, now: NOW + 1000 })).toBe(0);
    expect(state()).toEqual({ lastAttemptAt: NOW, attempt: FIRST, lastError: { at: NOW + 1000, message: 'timed out after 20000 ms', seq: 1 } });
    expect(await run(['rejected'], { ...deps, now: NOW + 2000 })).toBe(0);
    expect(await run(['rejected'], { ...deps, now: NOW + 23 * HOUR })).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(await run(['rejected'], { ...deps, now: NOW + 24 * HOUR })).toBe(0);
    expect(spawned).toHaveLength(2);
  });

  it('checks again when the last attempt is in the future, and resets it', async () => {
    writeState({ lastAttemptAt: NOW + 100 * HOUR });
    const { deps, spawned } = updateDeps();
    expect(await run(['rejected'], deps)).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(state().lastAttemptAt).toBe(NOW);
    expect(await run(background(spawned[0]!), { ...deps, now: NOW + 500 })).toBe(0);
    expect(await run(['rejected'], { ...deps, now: NOW + HOUR })).toBe(0);
    expect(spawned).toHaveLength(1);
  });

  it('follows the configured interval', async () => {
    writeFileSync(configPath(), JSON.stringify({ update: { checkIntervalHours: 72 } }));
    writeState({ lastAttemptAt: NOW - 48 * HOUR });
    const { deps, spawned } = updateDeps();
    expect(await run(['rejected'], deps)).toBe(0);
    expect(spawned).toHaveLength(0);
    expect(await run(['rejected'], { ...deps, now: NOW + 24 * HOUR })).toBe(0);
    expect(spawned).toHaveLength(1);
  });

  it.each([
    ['install', '--yes'], ['update', '--yes'], ['uninstall', '--yes'], ['update', '--check'], ['help'], ['--help'], ['--version'], ['version'], ['nonsense'],
  ])('starts no check after %s', async (...args) => {
    const { deps, spawned } = updateDeps();
    const quiet: MainDeps = { ...deps, install: { run: async () => ({ code: 1, stdout: '', stderr: 'offline' }), interactive: async () => 1 } };
    await run(args, quiet);
    expect(spawned).toEqual([]);
  });

  it('starts no check from the background process itself', async () => {
    const { deps, spawned } = updateDeps();
    mkdirSync(cache, { recursive: true });
    expect(await run([BACKGROUND_COMMAND, '--cache-dir', cache, '--attempt', 'ab12', '--seq', '1'], deps)).toBe(0);
    expect(spawned).toEqual([]);
    expect(stdout).toEqual([]);
  });

  it.each([
    [{ ORCACOMPASS_UPDATE: 'off' }], [{ NO_UPDATE_NOTIFIER: '1' }], [{ CI: 'true' }],
  ])('starts no check, writes no state and shows no notice with %j', async (env) => {
    writeState({ lastAttemptAt: NOW - 48 * HOUR, lastCheckAt: NOW - 48 * HOUR, latest: '9.0.0' });
    const before = readFileSync(statePath(cache), 'utf8');
    const { deps, spawned, npmCalls } = updateDeps({ env });
    expect(await run(['route', '--tier', 'daily', '--json'], deps)).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
    expect(await run(['route', '--tier', 'daily'], deps)).toBe(0);
    expect(stderr.join('\n')).not.toMatch(/^update:/m);
    expect(spawned).toEqual([]);
    expect(npmCalls).toEqual([]);
    expect(readFileSync(statePath(cache), 'utf8')).toBe(before);
    expect(await run(['status', '--json'], deps)).toBe(0);
    expect(npmCalls).toEqual([]);
    expect(JSON.parse(out()).update).toMatchObject({ mode: 'off', source: 'environment', variable: Object.keys(env)[0], latest: '9.0.0', available: true });
  });

  it('starts no check, writes no state and shows no notice with mode off in the config', async () => {
    writeFileSync(configPath(), JSON.stringify({ update: { mode: 'off' } }));
    writeState({ lastCheckAt: NOW - 48 * HOUR, latest: '9.0.0' });
    const { deps, spawned, npmCalls } = updateDeps();
    expect(await run(['route', '--tier', 'daily', '--json'], deps)).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
    expect(await run(['setup', '--json'], deps)).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
    expect(spawned).toEqual([]);
    expect(npmCalls).toEqual([]);
    expect(rawState()).toEqual({ lastCheckAt: NOW - 48 * HOUR, latest: '9.0.0' });
  });

  it('never fails a command over the update section, even with an invalid one', async () => {
    writeFileSync(configPath(), JSON.stringify({ update: { mode: 'sometimes', checkIntervalHours: 1 } }));
    const { deps, spawned } = updateDeps();
    expect(await run(['route', '--tier', 'daily', '--json'], deps)).toBe(0);
    expect(stderr).toEqual([
      expect.stringMatching(/^warning: update\.mode must be one of/),
      expect.stringMatching(/^warning: update\.checkIntervalHours must be a number of at least 24/),
    ]);
    JSON.parse(out());
    // An invalid mode is off.
    expect(spawned).toEqual([]);
    expect(await run(['status', '--json'], deps)).toBe(0);
    expect(JSON.parse(out()).update).toMatchObject({ mode: 'off', source: 'config', checkIntervalHours: 24 });
  });

  it('starts no check when the config cannot be read, and still exits 2', async () => {
    writeFileSync(configPath(), '{ not json');
    const { deps, spawned } = updateDeps();
    expect(await run(['status', '--json'], deps)).toBe(2);
    expect(spawned).toEqual([]);
  });

  it('fails loudly in tests that turn checks on without their own spawner or npm', async () => {
    // The default test spawner and npm raise an error outside the code that swallows it; catch it here.
    const raised: (() => void)[] = [];
    const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((fn) => void raised.push(fn));
    try {
      const deps: MainDeps = { ...fakeDeps, update: { ...fakeDeps.update, env: {} } };
      expect(await run(['rejected', '--json'], deps)).toBe(0);
      expect(await run(['update', '--check'], deps)).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(raised).toHaveLength(2);
    expect(raised[0]).toThrow(/started a background update check/);
    expect(raised[1]).toThrow(/ran npm for an update check/);
  });

  it('fails loudly in tests whose deps have no update fakes at all, whatever the environment', async () => {
    // The test setup replaced the real spawner and npm for every test file (vitest.config.ts).
    const raised: (() => void)[] = [];
    const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((fn) => void raised.push(fn));
    try {
      const { update: _update, ...bare } = fakeDeps;
      vi.stubEnv('CI', '');
      vi.stubEnv('ORCACOMPASS_UPDATE', '');
      vi.stubEnv('NO_UPDATE_NOTIFIER', '');
      expect(await run(['rejected', '--json'], bare)).toBe(0);
      expect(await run(['update', '--check'], bare)).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(raised).toHaveLength(2);
    expect(raised[0]).toThrow(/started a real background update check/);
    expect(raised[1]).toThrow(/ran real npm for an update check/);
  });
});

// --- the lock and the background lookup -----------------------------------------------------

describe('the background lookup', () => {
  const npm = (calls: string[][], answer = '"0.2.8"'): Runner => async (_cmd, args) => {
    calls.push(args);
    return { code: 0, stdout: answer, stderr: '' };
  };
  /** Claims an attempt, as a command would, and runs its background check. */
  const check = (calls: string[][], answer?: string, now = () => NOW, alive: (pid: number) => boolean = () => true) => {
    const attempt = claimAttempt(cache, 24, () => NOW, { force: true });
    expect(attempt).toBeDefined();
    return backgroundCheck(cache, attempt!, npm(calls, answer), now, { alive });
  };
  const lock = () => join(cache, 'update.lock');
  const record = (pid: number) => JSON.stringify({ pid, host: hostname(), token: 'other', at: NOW });
  const age = (path: string, ms: number) => utimesSync(path, (Date.now() - ms) / 1000, (Date.now() - ms) / 1000);

  it('asks npm without retries, with a hard timeout, in the cache folder, and records the answer', async () => {
    const { deps, spawned, npmCalls } = updateDeps({ latest: '0.2.9' });
    expect(await run(['rejected'], deps)).toBe(0);
    expect(await run(background(spawned[0]!), { ...deps, now: NOW + 500 })).toBe(0);
    expect(npmCalls).toEqual([{ args: ['view', 'orcacompass', 'dist-tags.latest', '--json', '--fetch-retries=0'], cwd: cache, timeoutMs: 20_000 }]);
    expect(state()).toEqual({ lastAttemptAt: NOW, attempt: FIRST, lastCheckAt: NOW + 500, answerSeq: 1, latest: '0.2.9' });
    expect(readdirSync(cache)).toEqual(['update.json']);
  });

  it('runs one lookup while another process holds the lock', async () => {
    mkdirSync(cache, { recursive: true });
    const held = tryLock(lock(), LOOKUP_LOCK);
    expect(held).toBeDefined();
    const calls: string[][] = [];
    expect(await check(calls)).toBe('busy');
    expect(calls).toEqual([]);
    // The owner is untouched, and only the owner removes it.
    expect(holds(held!)).toBe(true);
    unlock({ path: lock(), content: record(2) });
    expect(existsSync(lock())).toBe(true);
    unlock(held!);
    expect(existsSync(lock())).toBe(false);
  });

  it('does not look up again for an attempt another process already answered', async () => {
    const calls: string[][] = [];
    const attempt = claimAttempt(cache, 24, () => NOW)!;
    expect(await backgroundCheck(cache, attempt, npm(calls), () => NOW + 1000)).toMatchObject({ ok: true, recorded: true });
    // A second process started for the same attempt finds the answer and leaves.
    expect(await backgroundCheck(cache, attempt, npm(calls), () => NOW + 2000)).toBe('answered');
    expect(calls).toHaveLength(1);
  });

  it('records the answer of a newer attempt whatever the clock said for the older one', async () => {
    // Written before the clock was set back, by this version and by an earlier one that kept no attempt number.
    for (const before of [{ lastCheckAt: NOW + 100 * HOUR, latest: '0.2.8', answerSeq: 1, attempt: { id: 'aa', seq: 1 } }, { lastCheckAt: NOW + 100 * HOUR, latest: '0.2.8' }]) {
      writeState(before);
      const calls: string[][] = [];
      await check(calls, '"0.2.9"', () => NOW + 1000);
      expect(calls).toHaveLength(1);
      expect(state()).toMatchObject({ lastCheckAt: NOW + 1000, latest: '0.2.9' });
    }
  });

  it('takes over a lock whose process is gone, or that is clearly stale, and nothing younger of a live process', async () => {
    mkdirSync(cache, { recursive: true });
    const calls: string[][] = [];
    writeFileSync(lock(), record(1));
    await check(calls, undefined, () => NOW, (pid) => pid !== 1);
    expect(calls).toHaveLength(1);

    // A live process ten minutes in: far past the lookup's own limit, but it is not taken over.
    writeFileSync(lock(), record(1));
    age(lock(), 10 * 60_000);
    expect(await check(calls)).toBe('busy');
    expect(calls).toHaveLength(1);

    // Past the threshold only a reused pid or a frozen process holds it: it is taken over.
    age(lock(), LOOKUP_LOCK.liveOwnerMaxMs + 60_000);
    await check(calls);
    expect(calls).toHaveLength(2);

    // A lock that cannot be read may be being written: it is judged by the age of the file.
    writeFileSync(lock(), 'garbage');
    expect(tryLock(lock(), { ...LOOKUP_LOCK, alive: () => true })).toBeUndefined();
    age(lock(), LOOKUP_LOCK.staleMs + 60_000);
    const held = tryLock(lock(), { ...LOOKUP_LOCK, alive: () => true });
    expect(held).toBeDefined();
    expect(JSON.parse(readFileSync(lock(), 'utf8')).pid).toBe(process.pid);
    unlock(held!);
  });

  it.each([
    ['a prerelease', '"0.3.0-rc.1"', { latest: undefined }],
    ['an older release', '"0.2.6"', { latest: '0.2.6' }],
  ])('records %s on latest without offering it', async (_what, answer, expected) => {
    writeState({ latest: '0.2.8', lastError: { at: NOW - HOUR, message: 'offline' } });
    await check([], answer);
    const s = state();
    expect(s.latest).toBe(expected.latest);
    expect(s.lastError).toBeUndefined();
    expect(pendingNotice(s, CURRENT, NOW)).toBeUndefined();
  });

  it.each([
    ['no version', '{"latest": 1}'], ['not JSON', 'npm ERR!'], ['an invalid version', '"0.2"'],
  ])('records %s as a failed check and keeps the last answer', async (_what, answer) => {
    writeState({ latest: '0.2.8', lastCheckAt: NOW - HOUR });
    await check([], answer);
    expect(state()).toMatchObject({ latest: '0.2.8', lastCheckAt: NOW - HOUR, lastError: { at: NOW, message: expect.any(String), seq: 1 } });
  });
});

// --- notices --------------------------------------------------------------------------------

describe('the notice', () => {
  const routeJson = ['route', '--tier', 'daily', '--json'];

  it('appears once per release on route --json, again after 7 days, and not after updating', async () => {
    writeState({ lastCheckAt: NOW, latest: '0.2.8' });
    const { deps } = updateDeps();
    expect(await run(routeJson, deps)).toBe(0);
    expect(stdout).toHaveLength(1);
    const d = JSON.parse(out());
    expect(d.update).toEqual({ kind: 'available', current: CURRENT, latest: '0.2.8', message: 'OrcaCompass 0.2.8 is available (this is 0.2.7).', command: UPDATE_COMMANDS });
    expect(d.update.command).toEqual({ global: 'orcacompass update --global --yes', project: 'orcacompass update --yes' });
    expect(d.status).toBe('ok');
    expect(state().notified).toEqual([{ version: '0.2.8', at: NOW }]);

    expect(await run(routeJson, { ...deps, now: NOW + HOUR })).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
    expect(await run(routeJson, { ...deps, now: NOW + NOTICE_REPEAT_MS - 1 })).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
    expect(await run(routeJson, { ...deps, now: NOW + NOTICE_REPEAT_MS })).toBe(0);
    expect(JSON.parse(out()).update.latest).toBe('0.2.8');

    // A newer release is new: it is shown at once.
    writeState({ ...rawState(), latest: '0.2.9' });
    expect(await run(routeJson, { ...deps, now: NOW + NOTICE_REPEAT_MS + HOUR })).toBe(0);
    expect(JSON.parse(out()).update.latest).toBe('0.2.9');

    // The user updated.
    writeState({ lastCheckAt: NOW, latest: '0.2.9' });
    const updated = updateDeps({ version: '0.2.9' }).deps;
    expect(await run(routeJson, updated)).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
  });

  it('keeps the route document as it was without a notice', async () => {
    const { deps } = updateDeps();
    expect(await run(routeJson, deps)).toBe(0);
    const without = JSON.parse(out());
    writeState({ lastCheckAt: NOW, latest: '0.2.8' });
    // The reservation id changes; everything else is the same document plus `update`.
    expect(await run(routeJson, deps)).toBe(0);
    expect(stdout).toHaveLength(1);
    const { update, ...rest } = JSON.parse(out());
    expect(update).toBeDefined();
    expect(Object.keys(rest)).toEqual(Object.keys(without));
    expect(Object.keys(JSON.parse(out())).at(-1)).toBe('update');
  });

  it('is not used up by a dry run', async () => {
    writeState({ lastCheckAt: NOW, latest: '0.2.8' });
    const { deps } = updateDeps();
    expect(await run([...routeJson, '--dry-run'], deps)).toBe(0);
    expect(JSON.parse(out()).update.latest).toBe('0.2.8');
    expect(state().notified).toBeUndefined();
    expect(await run(routeJson, deps)).toBe(0);
    expect(JSON.parse(out()).update.latest).toBe('0.2.8');
    expect(state().notified).toEqual([{ version: '0.2.8', at: NOW }]);
  });

  it('is not shown or used up by a route that fails', async () => {
    writeState({ lastCheckAt: NOW, latest: '0.2.8' });
    const { deps } = updateDeps();
    // The ledger cannot be written: the route fails closed and prints nothing.
    mkdirSync(join(cache, 'reservations.json'), { recursive: true });
    expect(await run(routeJson, deps)).toBe(1);
    expect(stdout).toEqual([]);
    expect(state().notified).toBeUndefined();
  });

  it('goes to stderr as one line in text output, under the same throttle', async () => {
    writeState({ lastCheckAt: NOW, latest: '0.2.8' });
    const { deps } = updateDeps();
    expect(await run(['route', '--tier', 'daily'], deps)).toBe(0);
    expect(out()).not.toContain('0.2.8');
    const lines = stderr.filter((l) => l.startsWith('update:'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(lines[0]).toContain('OrcaCompass 0.2.8 is available (this is 0.2.7).');
    expect(lines[0]).toContain('orcacompass update --global --yes');
    expect(lines[0]).toContain('orcacompass update --yes');
    expect(await run(['route', '--tier', 'daily'], deps)).toBe(0);
    expect(stderr.filter((l) => l.startsWith('update:'))).toEqual([]);
  });

  it.each([
    [['setup', '--json']], [['setup', '--complete', '--json']], [['setup', '--skip', '--json']],
  ])('appears on %j', async (args) => {
    writeState({ lastCheckAt: NOW, latest: '0.2.8' });
    const { deps } = updateDeps();
    expect(await run(args, deps)).toBe(0);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(out()).update).toMatchObject({ current: CURRENT, latest: '0.2.8' });
    expect(await run(args, deps)).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
  });

  it('goes to stderr after setup --complete in text', async () => {
    writeState({ lastCheckAt: NOW, latest: '0.2.8' });
    const { deps } = updateDeps();
    expect(await run(['setup', '--complete'], deps)).toBe(0);
    expect(out()).toMatch(/^Setup complete/);
    expect(stderr.filter((l) => l.startsWith('update: OrcaCompass 0.2.8'))).toHaveLength(1);
  });

  it('is not shown for an equal, older or prerelease latest', async () => {
    const { deps } = updateDeps();
    for (const latest of ['0.2.7', '0.2.6']) {
      writeState({ lastCheckAt: NOW, latest });
      expect(await run(routeJson, deps)).toBe(0);
      expect(JSON.parse(out())).not.toHaveProperty('update');
    }
    writeState({ lastCheckAt: NOW, latest: '0.3.0-rc.1' });
    expect(await run(routeJson, deps)).toBe(0);
    expect(JSON.parse(out())).not.toHaveProperty('update');
  });
});

describe('status', () => {
  it('always carries the full update state, never throttled and never used up', async () => {
    const { deps } = updateDeps();
    expect(await run(['status', '--json'], deps)).toBe(0);
    expect(JSON.parse(out()).update).toEqual({
      automatic: expect.objectContaining({ on: false }), mode: 'notify', source: 'default', checkIntervalHours: 24, current: CURRENT, latest: null, available: false,
      lastCheckAt: null, lastAttemptAt: null, lastError: null, notified: [],
    });

    writeFileSync(configPath(), JSON.stringify({ update: { mode: 'auto' } }));
    writeState({ lastAttemptAt: NOW - HOUR, lastCheckAt: NOW - 2 * HOUR, latest: '0.2.8', lastError: { at: NOW - HOUR, message: 'offline' }, notified: { version: '0.2.8', at: NOW } });
    for (let i = 0; i < 2; i++) {
      expect(await run(['status', '--json'], deps)).toBe(0);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(out()).update).toEqual({
        automatic: expect.objectContaining({ on: false }), kind: 'available', mode: 'auto', source: 'config', checkIntervalHours: 24, current: CURRENT, latest: '0.2.8', available: true,
        reason: expect.any(String), message: expect.stringContaining('OrcaCompass 0.2.8 is available (this is 0.2.7).'), command: UPDATE_COMMANDS,
        lastCheckAt: NOW - 2 * HOUR, lastAttemptAt: NOW - HOUR, lastError: { at: NOW - HOUR, message: 'offline' }, notified: [{ version: '0.2.8', at: NOW }],
      });
    }
    expect(state().notified).toEqual([{ version: '0.2.8', at: NOW }]);
  });

  it('has a matching line in text', async () => {
    const { deps } = updateDeps();
    expect(await run(['status'], deps)).toBe(0);
    expect(out()).toMatch(/^update: notify \(default\); 0\.2\.7 installed, no release known; not checked yet$/m);
    writeState({ lastCheckAt: NOW - 3 * HOUR, latest: '0.2.8', lastError: { at: NOW - HOUR, message: 'offline' } });
    expect(await run(['status'], deps)).toBe(0);
    expect(out()).toMatch(/^update: notify \(default\); 0\.2\.7 installed, 0\.2\.8 is available, run orcacompass update --global --yes \(or orcacompass update --yes in a project\); checked 3h ago; last check failed: offline$/m);
    expect(await run(['status'], updateDeps({ env: { CI: '1' } }).deps)).toBe(0);
    expect(out()).toMatch(/^update: off \(CI is set\);/m);
  });
});

// --- commands -------------------------------------------------------------------------------

describe('update --check', () => {
  it('asks npm now, whatever the interval, records the answer and installs nothing', async () => {
    writeState({ lastAttemptAt: NOW - HOUR, lastCheckAt: NOW - HOUR, latest: '0.2.7' });
    const { deps, spawned, npmCalls } = updateDeps({ latest: '0.2.8' });
    const interactive = vi.fn(async () => 0);
    expect(await run(['update', '--check', '--json'], { ...deps, install: { interactive } })).toBe(0);
    expect(JSON.parse(out())).toEqual({
      current: CURRENT, latest: '0.2.8', available: true, checkedAt: NOW,
      message: 'OrcaCompass 0.2.8 is available (this is 0.2.7).', command: UPDATE_COMMANDS,
    });
    expect(npmCalls).toEqual([{ args: ['view', 'orcacompass', 'dist-tags.latest', '--json', '--fetch-retries=0'], cwd: cache, timeoutMs: 20_000 }]);
    expect(interactive).not.toHaveBeenCalled();
    expect(spawned).toEqual([]);
    expect(state()).toEqual({ lastAttemptAt: NOW, attempt: FIRST, lastCheckAt: NOW, answerSeq: 1, latest: '0.2.8' });
    // It needs no terminal and no --yes.
    expect(await run(['update', '--check'], deps)).toBe(0);
    expect(out()).toContain('OrcaCompass 0.2.8 is available (this is 0.2.7).');
    expect(out()).toContain('orcacompass update --global --yes');
  });

  it('says when this is up to date', async () => {
    const { deps } = updateDeps({ latest: '0.2.7' });
    expect(await run(['update', '--check', '--json'], deps)).toBe(0);
    expect(JSON.parse(out())).toEqual({ current: CURRENT, latest: '0.2.7', available: false, checkedAt: NOW });
    expect(await run(['update', '--check'], deps)).toBe(0);
    expect(out()).toBe('OrcaCompass 0.2.7 is up to date (latest release: 0.2.7).');
  });

  it('runs with update checks off, since the user asked', async () => {
    const { deps, npmCalls } = updateDeps({ env: { CI: 'true' } });
    expect(await run(['update', '--check', '--json'], deps)).toBe(0);
    expect(npmCalls).toHaveLength(1);
  });

  it('exits 1 with nothing on stdout when the lookup fails, and records the failure', async () => {
    writeState({ latest: '0.2.8', lastCheckAt: NOW - HOUR });
    const { deps } = updateDeps({ npm: async () => ({ code: 1, stdout: '', stderr: 'npm ERR! network ECONNREFUSED' }) });
    expect(await run(['update', '--check', '--json'], deps)).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join('\n')).toBe('error: cannot look up the latest release: npm ERR! network ECONNREFUSED');
    expect(state()).toEqual({
      lastAttemptAt: NOW, attempt: FIRST, lastCheckAt: NOW - HOUR, latest: '0.2.8', lastError: { at: NOW, message: 'npm ERR! network ECONNREFUSED', seq: 1 },
    });
  });

  it.each([
    [['update', '--check', '--global']], [['update', '--check', '--yes']], [['update', '--json']], [['install', '--check']],
  ])('refuses %j', async (args) => {
    const { deps } = updateDeps();
    expect(await run(args, deps)).toBe(1);
    expect(stderr.join('\n')).toContain('usage: orcacompass');
  });
});

describe('update-mode', () => {
  it('shows the mode and what each mode does', async () => {
    const { deps } = updateDeps();
    expect(await run(['update-mode'], deps)).toBe(0);
    expect(out()).toMatch(/^update mode: notify \(default\)\n {2}notify {2}.*\n {2}auto {4}.*auto-update enable\n {2}off {5}never/);
    expect(await run(['update-mode', '--json'], deps)).toBe(0);
    expect(JSON.parse(out())).toEqual({
      configPath: configPath(), mode: 'notify', source: 'default', configured: 'notify',
      modes: { notify: expect.any(String), auto: expect.any(String), off: expect.any(String) },
    });
    // Showing writes nothing.
    expect(existsSync(configPath())).toBe(false);
  });

  it('creates the config file when there is none, as prefer and ban do', async () => {
    const { deps, spawned } = updateDeps();
    expect(await run(['update-mode', 'off'], deps)).toBe(0);
    expect(out()).toMatch(/^wrote .*config\.json\nupdate mode: off \(config\)/);
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ update: { mode: 'off' } });
    // Off from now on, starting with this command.
    expect(spawned).toEqual([]);
  });

  it('keeps unknown keys, their order and the file format', async () => {
    const text = '{\r\n\t"banModels": [\r\n\t\t"x"\r\n\t],\r\n\t"update": {\r\n\t\t"mode": "off",\r\n\t\t"channel": "next"\r\n\t},\r\n\t"futureKey": true\r\n}\r\n';
    writeFileSync(configPath(), text);
    const { deps } = updateDeps();
    expect(await run(['update-mode', 'notify', '--json'], deps)).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ mode: 'notify', source: 'config' });
    expect(readFileSync(configPath(), 'utf8')).toBe(text.replace('"mode": "off"', '"mode": "notify"'));
  });

  it('refuses auto in this version and unknown modes', async () => {
    const { deps } = updateDeps();
    expect(await run(['update-mode', 'auto'], deps)).toBe(1);
    expect(stderr.join('\n')).toBe('error: use orcacompass auto-update enable to review the warning and confirm');
    expect(await run(['update-mode', 'weekly'], deps)).toBe(1);
    expect(stderr.join('\n')).toContain('unknown update mode "weekly"');
    expect(existsSync(configPath())).toBe(false);
  });

  it('says when the environment overrides the saved mode', async () => {
    const { deps } = updateDeps({ env: { NO_UPDATE_NOTIFIER: '1' } });
    expect(await run(['update-mode', 'notify'], deps)).toBe(0);
    expect(out()).toContain('update mode: off (NO_UPDATE_NOTIFIER is set)');
    expect(out()).toContain('the environment overrides the configured mode (notify)');
  });
});
