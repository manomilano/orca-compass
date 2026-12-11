import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoEffects, installation, OFFICIAL_REGISTRY, type Manifest } from '../src/auto-install.js';
import { automaticUpdate, BUSY_RETRY_MS } from '../src/automatic-update.js';
import { main, type MainDeps } from '../src/cli.js';
import * as journals from '../src/update-journal.js';
import * as updates from '../src/update.js';
import { checkDue, claimNotice, readUpdateState, RECOVERY_RETRY_MS, RECOVERY_TRIES, scheduleCheck, statePath } from '../src/update.js';
import { fakeDeps, fakeRunner, NOW, orcaFixture } from './helpers/fakes.js';

// The fixture of tests/automatic-update.test.ts: a global package in a temp prefix, a fake npm and registry.
const old = '0.2.7', next = '0.2.8', day = 86_400_000, HOUR = 3_600_000;
const bytes = Buffer.from('verified test tarball');
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const release = (version: string) => ({ name: 'orcacompass', version, engines: { node: '>=20' }, dist: { integrity, tarball: OFFICIAL_REGISTRY + version + '.tgz' } });
let home: string, dir: string, prefix: string, root: string, ledger: string, now: number;
let m: Manifest, installed: string, swaps: string[];
let fx: typeof autoEffects;
const answer = { ok: true as const, latest: next, recorded: true, at: 0 };
const run = () => automaticUpdate(dir, old, async () => answer, fx, () => now, () => 72);
const state = () => readUpdateState(dir).automatic;
const invoke = (args: string[], deps: MainDeps = {}) => {
  const out: string[] = [], err: string[] = [];
  return main(args, { out: s => out.push(s), err: s => err.push(s) }, {
    ...deps, install: { packageRoot: root, run: async () => { throw Error('unexpected manual npm'); }, interactive: async () => { throw Error('unexpected interactive installer'); }, ...deps.install },
    update: { version: old, automatic: fx, env: {}, spawn: () => true, ...deps.update },
  }).then(code => ({ code, out: out.join('\n'), err: err.join('\n') }));
};
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'oc-harden-')));
  vi.stubEnv('ORCACOMPASS_HOME', home);
  dir = join(home, 'cache');
  prefix = join(home, 'prefix');
  root = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'orcacompass');
  for (const p of [dir, root, join(prefix, 'bin')]) mkdirSync(p, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: old }));
  ledger = join(dir, 'reservations.json');
  now = Date.now();
  m = { 'dist-tags': { latest: next }, time: { [next]: new Date(now - 3 * day).toISOString() }, versions: { [old]: release(old), [next]: release(next) } };
  installed = old;
  swaps = [];
  fx = { ...autoEffects, sleep: async () => {}, root, quietMs: 0, waitMs: 2, pollMs: 1, npmCli: () => 'fixture-npm-cli.js',
    download: vi.fn(async url => url.pathname.endsWith('.tgz') ? bytes : Buffer.from(JSON.stringify(m))),
    node: vi.fn(async (args, _cwd, _timeout, started) => {
      switch (args[1]) {
        case 'root': return dirname(root);
        case 'prefix': return prefix;
        case 'config': return args.includes('registry') ? OFFICIAL_REGISTRY : 'proxy=null\nhttps-proxy=null\nca=null\ncafile=null';
        case 'ls': return JSON.stringify({ dependencies: { orcacompass: { version: installed } } });
        case 'install': {
          // As the real child runner does: the callback runs once npm has a PID, and an error from it kills npm.
          started?.(process.pid);
          const file = args.at(-1)!;
          swaps.push(basename(file));
          installed = basename(file) === 'next.tgz' ? next : old;
          return '';
        }
        case '--version': return installed;
        case '--help': return 'usage: orcacompass';
        default: throw new Error('Unexpected child ' + args[1]);
      }
    }),
  };
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('A1: the failure count is taken under the state lock', () => {
  it('counts from the saved state even when a read outside the lock saw nothing', async () => {
    writeFileSync(statePath(dir), JSON.stringify({ latest: next, automatic: { failures: { [next]: { count: 2, next: 0 } } } }));
    fx.writable = () => { throw Error('EACCES'); };
    // What a reader without the lock gets while Windows will not open the file: no state at all.
    const blind = vi.spyOn(updates, 'readUpdateState').mockReturnValue({});
    await run();
    blind.mockRestore();
    expect(state()?.lastResult).toMatchObject({ kind: 'failed', stage: 'eligibility', count: 3, stopped: true });
    expect(state()?.lastResult?.nextAttemptAt).toBeUndefined();
    expect(state()?.failures?.[next]).toEqual({ count: 3, next: 0 });
  });
});

describe('A4: npm is not killed over a journal that cannot be saved', () => {
  it('finishes the swap when saving the npm PID fails after npm started', async () => {
    const persist = journals.saveJournal;
    let refused = 0;
    vi.spyOn(journals, 'saveJournal').mockImplementation((effects, journal) => {
      if (journal.npmPid && !journal.skillRefresh && swaps.length === 0) {
        refused++;
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return persist(effects, journal);
    });
    await run();
    expect(refused).toBe(1);
    expect(swaps).toEqual(['next.tgz']);
    expect(installed).toBe(next);
    expect(state()?.lastResult).toMatchObject({ kind: 'installed', version: next });
    expect(existsSync(journals.journalPath(fx))).toBe(false);
  });
});

describe('A3: an account folder inside a Git repository', () => {
  let account: string;
  beforeEach(() => {
    account = realpathSync(mkdtempSync(join(tmpdir(), 'oc-dotfiles-')));
    mkdirSync(join(account, '.git'));
    fx.consentHome = () => account;
  });
  it('is not eligible, and says why, instead of never installing without a word', async () => {
    const reason = `Account folder is inside a Git repository (${account})`;
    expect(await installation(dir, fx)).toEqual({ eligible: false, reason });
    expect(await invoke(['auto-update', 'enable', '--accept-risk'])).toMatchObject({ code: 1, err: expect.stringContaining(reason) });
    const status = await invoke(['auto-update', '--json']);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ on: false, eligible: false, reason });
    expect((await invoke(['auto-update'])).out).toContain(reason);
    await run();
    expect(swaps).toEqual([]);
    expect(state()).toMatchObject({ phase: 'deferred', reason, eligible: false, eligibilityReason: reason });
    expect(existsSync(join(account, '.orcacompass', 'locks'))).toBe(false);
  });
  it('says why an interrupted update is not being finished there', async () => {
    const journal = { id: '11111111-1111-4111-8111-111111111111', dir, prefix, from: old, to: next, phase: 'swap' as const };
    journals.saveJournal(fx, journal);
    await run();
    expect(swaps).toEqual([]);
    expect(state()).toMatchObject({ phase: 'deferred', reason: `Interrupted update recovery: account folder is inside a Git repository (${account})` });
    // The journal waits for an account folder that can hold the locks.
    expect(journals.readJournal(fx)).toEqual(journal);
    expect(existsSync(join(account, '.orcacompass', 'locks'))).toBe(false);
  });
  it('is eligible again once the repository is gone', async () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'oc-plain-')));
    fx.consentHome = () => elsewhere;
    expect(await installation(dir, fx)).toMatchObject({ eligible: true });
  });
});

describe('A5: an interrupted automatic update is finished soon', () => {
  const at = 100 * day;
  it('makes a check due ten minutes after the last attempt, only with recovery', () => {
    const s = { lastAttemptAt: at };
    expect(checkDue(s, at + RECOVERY_RETRY_MS - 1, 24, true, true)).toBe(false);
    expect(checkDue(s, at + RECOVERY_RETRY_MS, 24, true, true)).toBe(true);
    expect(checkDue(s, at + RECOVERY_RETRY_MS, 24, true)).toBe(false);
    expect(checkDue(s, at + 23 * HOUR, 24, false, false)).toBe(false);
    expect(RECOVERY_RETRY_MS).toBe(600_000);
  });
  it('starts the background check for it, once per ten minutes', () => {
    writeFileSync(statePath(dir), JSON.stringify({ lastAttemptAt: at }));
    let clock = at + HOUR;
    const spawn = vi.fn(() => true);
    const deps = { dir, now: () => clock, spawn, command: ['node', 'cli.js', '__update-check'] as [string, ...string[]] };
    expect(scheduleCheck('auto', 24, deps)).toBe('not-due');
    expect(scheduleCheck('auto', 24, { ...deps, recovery: true })).toBe('started');
    clock += RECOVERY_RETRY_MS - 1;
    expect(scheduleCheck('auto', 24, { ...deps, recovery: true })).toBe('not-due');
    clock += 1;
    expect(scheduleCheck('auto', 24, { ...deps, recovery: true })).toBe('started');
    expect(spawn).toHaveBeenCalledTimes(2);
  });
  it('a command sees the journal and schedules the recovery; without one it waits for the interval', async () => {
    expect((await invoke(['auto-update', 'enable', '--accept-risk'])).code).toBe(0);
    const stamp = () => writeFileSync(statePath(dir), JSON.stringify({ ...JSON.parse(readFileSync(statePath(dir), 'utf8')), lastAttemptAt: Date.now() - HOUR }));
    const spawn = vi.fn(() => true);
    stamp();
    expect((await invoke(['update-mode'], { update: { spawn } })).code).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
    const journal = { id: '11111111-1111-4111-8111-111111111111', dir, prefix, from: old, to: next, phase: 'swap' as const };
    journals.saveJournal(fx, journal);
    stamp();
    expect((await invoke(['update-mode'], { update: { spawn } })).code).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]![1]).toContain('--automatic');
    // Once the hurried tries are used up, the same journal waits for the interval like any other check.
    const save = (lastAttemptAt: number) => {
      const saved = JSON.parse(readFileSync(statePath(dir), 'utf8'));
      writeFileSync(statePath(dir), JSON.stringify({ ...saved, lastAttemptAt, automatic: { ...saved.automatic, recoveryTries: RECOVERY_TRIES } }));
    };
    save(Date.now() - HOUR);
    expect((await invoke(['update-mode'], { update: { spawn } })).code).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    save(Date.now() - 25 * HOUR);
    expect((await invoke(['update-mode'], { update: { spawn } })).code).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});

describe('A5: an interrupted update that cannot be finished', () => {
  const at = 100 * day;
  const journal = () => ({ id: '11111111-1111-4111-8111-111111111111', dir, prefix, from: old, to: next, phase: 'swap' as const });
  const refusal = () => Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
  /**
   * What the user's commands do over `minutes`: every ten minutes one of them looks whether a check is due,
   * as `afterCommand` does, and the check it starts runs. Returns the minutes at which a check started.
   */
  const drive = async (minutes: number, check: () => Promise<typeof answer>) => {
    const from = now;
    const started: number[] = [];
    for (; now <= from + minutes * 60_000; now += RECOVERY_RETRY_MS) {
      const recovery = existsSync(journals.journalPath(fx));
      if (scheduleCheck('auto', 24, { dir, now: () => now, spawn: () => true, recovery, command: ['node', 'cli.js', '__update-check'] }) !== 'started') continue;
      started.push((now - from) / 60_000);
      await automaticUpdate(dir, old, check, fx, () => now, () => 72);
    }
    return started;
  };

  it('is hurried for RECOVERY_TRIES checks only, and other reasons for a check still count', () => {
    expect(RECOVERY_TRIES).toBe(3);
    const s = (recoveryTries?: number) => ({ lastAttemptAt: at, automatic: { recoveryTries } });
    for (const tries of [undefined, 1, 2]) expect(checkDue(s(tries), at + RECOVERY_RETRY_MS, 24, true, true)).toBe(true);
    for (const tries of [3, 4, 400]) {
      expect(checkDue(s(tries), at + RECOVERY_RETRY_MS, 24, true, true)).toBe(false);
      expect(checkDue(s(tries), at + 24 * HOUR - 1, 24, true, true)).toBe(false);
      expect(checkDue(s(tries), at + 24 * HOUR, 24, true, true)).toBe(true);
    }
    // An install put off because the machine was busy, and a failed release, keep their own retry times.
    expect(checkDue({ lastAttemptAt: at, automatic: { recoveryTries: 3, retryAt: at + HOUR } }, at + HOUR, 24, true, true)).toBe(true);
    expect(checkDue({ lastAttemptAt: at, automatic: { recoveryTries: 3, candidate: next, failures: { [next]: { count: 1, next: at + HOUR } } } }, at + HOUR, 24, true, true)).toBe(true);
  });

  it('keeps the count in update.json, and takes nothing else for a count', () => {
    const read = (recoveryTries: unknown) => {
      writeFileSync(statePath(dir), JSON.stringify({ automatic: { recoveryTries } }));
      return state()?.recoveryTries;
    };
    expect(read(2)).toBe(2);
    for (const junk of [0, -1, 1.5, '3', null, true]) expect(read(junk)).toBeUndefined();
  });

  it('stops starting a check every ten minutes once the tries are used up', () => {
    writeFileSync(statePath(dir), JSON.stringify({ lastAttemptAt: at, automatic: { recoveryTries: RECOVERY_TRIES } }));
    let clock = at + RECOVERY_RETRY_MS;
    const spawn = vi.fn(() => true);
    const check = () => scheduleCheck('auto', 24, { dir, now: () => clock, spawn, recovery: true, command: ['node', 'cli.js', '__update-check'] });
    expect(check()).toBe('not-due');
    clock = at + 24 * HOUR - 1;
    expect(check()).toBe('not-due');
    clock = at + 24 * HOUR;
    expect(check()).toBe('started');
    clock += RECOVERY_RETRY_MS;
    expect(check()).toBe('not-due');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('is tried three times ten minutes apart, then with the checks that are due anyway, and release checks go on', async () => {
    journals.saveJournal(fx, journal());
    // The journal can never be closed: every recovery ends in an error and leaves it where it was.
    vi.spyOn(journals, 'closeJournal').mockImplementation(() => { throw refusal(); });
    writeFileSync(statePath(dir), JSON.stringify({ lastAttemptAt: now }));
    const check = vi.fn(async () => answer);
    // Two days of commands. Without the limit that is a background check every ten minutes: 288 of them.
    // The fourth is the retry of the release the first try recorded as failed, a day after that try; the
    // next one is a full interval later, past these two days.
    expect(await drive(48 * 60, check)).toEqual([10, 20, 30, 10 + 24 * 60]);
    expect(state()?.recoveryTries).toBe(4);
    expect(state()?.recoveryError).toMatchObject({ path: journals.journalPath(fx), message: expect.stringContaining('EPERM') });
    expect(journals.readJournal(fx)).toEqual(journal());
    // Every one of those checks still asked for the latest release.
    expect(check).toHaveBeenCalledTimes(4);
    expect(swaps).toEqual([]);
  });

  it('is finished ten minutes after a failure that passes, and the next one is hurried from its first try', async () => {
    journals.saveJournal(fx, journal());
    const close = journals.closeJournal;
    let refused = 0;
    vi.spyOn(journals, 'closeJournal').mockImplementation((effects, j, keep) => {
      if (refused++ === 0) throw refusal();
      return close(effects, j, keep);
    });
    writeFileSync(statePath(dir), JSON.stringify({ lastAttemptAt: now }));
    // Nothing newer to install: the checks that follow only look.
    const check = vi.fn(async () => ({ ...answer, latest: old }));
    // Ten minutes after the crash the first try fails; ten minutes later the second one finishes it.
    expect(await drive(60, check)).toEqual([10, 20]);
    expect(existsSync(journals.journalPath(fx))).toBe(false);
    expect(state()?.recoveryTries).toBe(2);
    expect(state()?.lastResult).toMatchObject({ kind: 'failed', stage: 'install', operation: journal().id });
    // The next check that is due anyway (the failed release's retry, a day after the first try; this drive
    // began 70 minutes after the crash) finds no journal and forgets the count.
    expect(await drive(24 * 60, check)).toEqual([10 + 24 * 60 - 70]);
    expect(state()?.recoveryTries).toBeUndefined();
    // So an update interrupted after that is hurried again, three times.
    journals.saveJournal(fx, { ...journal(), id: '22222222-2222-4222-8222-222222222222' });
    vi.spyOn(journals, 'closeJournal').mockImplementation(() => { throw refusal(); });
    expect(await drive(60, check)).toEqual([0, 10, 20]);
    expect(state()?.recoveryTries).toBe(3);
  });

  it('a count that cannot be saved does not stop the recovery', async () => {
    journals.saveJournal(fx, journal());
    const transact = updates.transact;
    let first = true;
    // The first change of the state is the count: refuse that one, as another process holding the state lock does.
    vi.spyOn(updates, 'transact').mockImplementation((...args: Parameters<typeof transact>) => {
      if (first) { first = false; return { ok: false }; }
      return transact(...args);
    });
    await run();
    expect(existsSync(journals.journalPath(fx))).toBe(false);
    expect(state()?.recoveryTries).toBeUndefined();
    expect(state()?.lastResult).toMatchObject({ kind: 'failed', stage: 'install', operation: journal().id });
  });
});

describe('A6: an install put off because the machine was busy', () => {
  const reserve = () => writeFileSync(ledger, JSON.stringify({ version: 2, reservations: [{ id: 'r', state: 'running', agent: 'codex', model: 'm', scope: '', tier: 'daily', effort: 'high', pools: [], createdAt: now }] }));
  it('is due again an hour later, once, instead of a day later', async () => {
    reserve();
    await run();
    expect(swaps).toEqual([]);
    expect(state()).toMatchObject({ phase: 'deferred', reason: 'A worker is reserved', retryAt: now + BUSY_RETRY_MS });
    expect(BUSY_RETRY_MS).toBe(HOUR);
    const s = { ...readUpdateState(dir), lastAttemptAt: now };
    expect(checkDue(s, now + BUSY_RETRY_MS - 1, 24, true)).toBe(false);
    expect(checkDue(s, now + BUSY_RETRY_MS, 24, true)).toBe(true);
    // Not in notify mode, and not twice: the attempt made at the retry time is later than it.
    expect(checkDue(s, now + BUSY_RETRY_MS, 24, false)).toBe(false);
    expect(checkDue({ ...s, lastAttemptAt: now + BUSY_RETRY_MS }, now + BUSY_RETRY_MS + HOUR, 24, true)).toBe(false);
  });
  it('the retry installs when the machine is quiet, and clears the retry time', async () => {
    reserve();
    await run();
    writeFileSync(ledger, JSON.stringify({ version: 2, reservations: [] }));
    now += BUSY_RETRY_MS;
    await run();
    expect(swaps).toEqual(['next.tgz']);
    expect(state()?.lastResult).toMatchObject({ kind: 'installed' });
    expect(state()?.retryAt).toBeUndefined();
  });
  it('a release that is merely too young keeps the daily rhythm', async () => {
    m.time[next] = new Date(now).toISOString();
    await run();
    expect(state()).toMatchObject({ phase: 'deferred' });
    expect(state()?.retryAt).toBeUndefined();
  });
});

describe('U3: a notice is used up only by a route that launches', () => {
  const routeDeps = (run = fakeDeps.run): MainDeps => ({ ...fakeDeps, run, now: NOW, update: { env: {}, spawn: () => true, version: old, alive: () => false } });
  const route = async (args: string[], run?: MainDeps['run']) => {
    const out: string[] = [];
    expect(await main(['route', '--tier', 'daily', '--json', ...args], { out: s => out.push(s), err: () => {} }, routeDeps(run))).toBe(0);
    return JSON.parse(out.join('\n'));
  };
  // Claude's week is nearly used up: a route kept to Claude is handed back as the Orchestrator's decision.
  const decide = () => {
    const tight = JSON.parse(orcaFixture);
    tight.result.rateLimits.claude.weekly.usedPercent = 93;
    return route(['--agent', 'claude'], fakeRunner(() => ({ code: 0, stdout: JSON.stringify(tight), stderr: '' })));
  };
  const none = () => route(['--agent', 'Cusor']);
  let cache: string;
  /** Saves the state and returns a check that no route has changed a byte of it since. */
  const saved = (state: object) => {
    cache = join(home, 'cache');
    writeFileSync(statePath(cache), JSON.stringify({ ...state, lastAttemptAt: NOW }));
    const before = readFileSync(statePath(cache));
    return () => expect(readFileSync(statePath(cache))).toEqual(before);
  };

  it('shows it on a route that launches nothing (decide, none) and keeps it for the one that does', async () => {
    const untouched = saved({ latest: next });
    const update = { kind: 'available', latest: next };
    expect(await decide()).toMatchObject({ status: 'decide', launch: null, update });
    untouched();
    expect(await none()).toMatchObject({ status: 'none', update });
    untouched();
    // Shown again, as often as nothing launches: the Skill passes a notice on only after a launch.
    expect(await decide()).toMatchObject({ status: 'decide', update });
    untouched();
    expect(readUpdateState(cache).notified).toBeUndefined();
    expect(await route([])).toMatchObject({ status: 'ok', update });
    expect(readUpdateState(cache).notified).toEqual([{ version: next, at: NOW }]);
    expect((await route([])).update).toBeUndefined();
    expect((await decide()).update).toBeUndefined();
    expect((await none()).update).toBeUndefined();
    expect(claimNotice(cache, old, () => NOW)).toBeUndefined();
  });

  it.each([
    ['an installed update', { kind: 'installed', from: '0.2.6', version: old, at: NOW, count: 1, stage: 'install' }, old, /updated itself from 0\.2\.6 to 0\.2\.7/],
    ['a failed update', { kind: 'failed', from: old, version: next, at: NOW, count: 1, stage: 'install', error: 'npm exited with code 1' }, next, /Automatic update failed at install: npm exited with code 1/],
  ])('keeps the one notice of %s for the route that launches', async (_name, event, latest, message) => {
    // A one-shot notice: once it is taken off `automatic.pending`, nothing brings it back.
    const untouched = saved({ automatic: { pending: [event] } });
    const update = { kind: event.kind, latest, message: expect.stringMatching(message) };
    expect(await decide()).toMatchObject({ status: 'decide', launch: null, update });
    untouched();
    expect(await none()).toMatchObject({ status: 'none', update });
    untouched();
    expect(readUpdateState(cache).automatic?.pending).toHaveLength(1);
    expect(await route([])).toMatchObject({ status: 'ok', update });
    expect(readUpdateState(cache).automatic?.pending).toEqual([]);
    expect(readUpdateState(cache).notified).toEqual([{ version: latest, at: NOW }]);
    // Used up once, by the launch: no later route shows it, whatever its status.
    expect((await route([])).update).toBeUndefined();
    expect((await decide()).update).toBeUndefined();
    expect((await none()).update).toBeUndefined();
  });

  it('a dry run of a route that would launch uses nothing up either', async () => {
    const untouched = saved({ latest: next });
    expect(await route(['--dry-run'])).toMatchObject({ status: 'ok', update: { kind: 'available', latest: next } });
    untouched();
  });
});
