import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptsNode, autoEffects, childEnvironment, consented, installation, layoutReason, OFFICIAL_REGISTRY, releaseReason, updateWarning, type Manifest } from '../src/auto-install.js';
import { automaticUpdate, idleReason, retryDelay } from '../src/automatic-update.js';
import { armBackgroundDeadline, main, type MainDeps } from '../src/cli.js';
import { fakeDeps } from './helpers/fakes.js';
import { loadConfig } from '../src/config.js';
import { unlock } from '../src/system/filelock.js';
import { acquireInstall } from '../src/system/install-lock.js';
import * as journals from '../src/update-journal.js';
import * as updates from '../src/update.js';
import { claimNotice, readUpdateState, scheduleCheck } from '../src/update.js';

const old = '0.2.7', next = '0.2.8', day = 86_400_000;
const bytes = Buffer.from('verified test tarball');
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const release = (version: string) => ({ name: 'orcacompass', version, engines: { node: '>=20' }, dist: { integrity, tarball: OFFICIAL_REGISTRY + version + '.tgz' } });
let home: string, dir: string, prefix: string, root: string, config: string, ledger: string, now: number;
let m: Manifest, installed: string, swaps: string[];
let fx: typeof autoEffects;
const answer = { ok: true as const, latest: next, recorded: true, at: 0 };
const run = (age = () => 72 as number | undefined) => automaticUpdate(dir, old, async () => answer, fx, () => now, age);
const state = () => readUpdateState(dir).automatic;
const invoke = (args: string[], deps: MainDeps = {}) => {
  const out: string[] = [], err: string[] = [];
  return main(args, { out: s => out.push(s), err: s => err.push(s) }, {
    ...deps, install: { packageRoot: root, run: async () => { throw Error('unexpected manual npm'); }, interactive: async () => { throw Error('unexpected interactive installer'); }, ...deps.install },
    update: { version: old, automatic: fx, env: {}, spawn: () => true, run: async () => ({ code: 0, stdout: JSON.stringify(old), stderr: '' }), ...deps.update },
  }).then(code => ({ code, out: out.join('\n'), err: err.join('\n') }));
};
beforeEach(() => {
  // The updater works on resolved paths, and the temp folder is itself a link on macOS.
  home = realpathSync(mkdtempSync(join(tmpdir(), 'oc-auto-')));
  vi.stubEnv('ORCACOMPASS_HOME', home);
  dir = join(home, 'cache');
  prefix = join(home, 'prefix');
  root = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'orcacompass');
  for (const p of [dir, root, join(prefix, 'bin')]) mkdirSync(p, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: old }));
  config = join(home, 'config.json');
  ledger = join(dir, 'reservations.json');
  now = Date.now();
  m = { 'dist-tags': { latest: next }, time: { [next]: new Date(now - 3 * day).toISOString() },
    versions: { [old]: release(old), [next]: release(next) } };
  installed = old;
  swaps = [];
  fx = { ...autoEffects, sleep: async () => {}, root, quietMs: 0, waitMs: 2, pollMs: 1, npmCli: () => 'fixture-npm-cli.js',
    download: vi.fn(async url => url.pathname.endsWith('.tgz') ? bytes : Buffer.from(JSON.stringify(m))),
    node: vi.fn(async (args, cwd, timeout) => {
      expect(cwd).toBe(dir);
      switch (args[1]) {
        case 'root': return dirname(root);
        case 'prefix': return prefix;
        case 'config': return args.includes('registry') ? OFFICIAL_REGISTRY : 'proxy=null\nhttps-proxy=null\nca=null\ncafile=null';
        case 'ls': return JSON.stringify({ dependencies: { orcacompass: { version: installed } } });
        case 'install': {
          expect(timeout).toBe(60_000);
          expect(args).toEqual(['fixture-npm-cli.js', 'install', '--global', '--prefix', prefix,
            '--cache', join(dirname(args.at(-1)!), 'npm-cache'), '--offline', '--ignore-scripts',
            '--no-audit', '--no-fund', '--fetch-retries=0', expect.any(String)]);
          const file = args.at(-1)!;
          expect(readFileSync(file)).toEqual(bytes);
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
afterEach(() => vi.unstubAllEnvs());

describe('manual commands without automatic updates', () => {
  const emptyNpm = async () => ({ code: 0, stdout: '{}', stderr: '' });
  it('holds account locks only for the global package step', async () => {
    fx.consentHome = () => home;
    const locked: string[] = [];
    const r = await invoke(['install', '--yes'], { install: { run: emptyNpm, interactive: async cmd => {
      if (existsSync(join(home, '.orcacompass', 'locks', 'install.lock'))) locked.push(cmd);
      expect(readdirSync(home).filter(p => p.endsWith('.lock'))).toEqual([]);
      return 0;
    } } });
    expect(r.code).toBe(0);
    expect(locked).toEqual(['npm']);
  });
  it.each(['install', 'update', 'uninstall'])('%s continues silently if the OS account home is unavailable', async command => {
    fx.consentHome = () => { throw Error('no account folder'); };
    const r = await invoke([command, '--global', '--yes'], { install: {
      run: async (_cmd, args) => ({ code: 0, stdout: args[0] === 'view' ? JSON.stringify(old) : args.includes('list') ? '[]' : '{}', stderr: '' }),
      interactive: async () => 0,
    } });
    expect(r).toMatchObject({ code: 0, err: '' });
  });
  it.each(['install', 'update', 'uninstall'])('%s leaves a missing cache absent', async command => {
    rmSync(dir, { recursive: true });
    const deps = { install: { interactive: async () => 0, run: async (_cmd: string, args: string[]) =>
      ({ code: 0, stdout: args[0] === 'view' ? JSON.stringify(old) : args.includes('list') ? '[]' : '{}', stderr: '' }) } };
    const args = [command, '--global', '--yes'];
    expect((await invoke(args, deps)).code).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });
  it.each(['install', 'update', 'uninstall'])('%s continues with one diagnostic for an unusable lock', async command => {
    rmSync(dir, { recursive: true });
    const deps = { install: { interactive: async () => 0, run: async (_cmd: string, args: string[]) =>
      ({ code: 0, stdout: args[0] === 'view' ? JSON.stringify(old) : args.includes('list') ? '[]' : '{}', stderr: '' }) } };
    const args = [command, '--global', '--yes'];
    writeFileSync(dir, 'keep');
    const result = await invoke(args, deps);
    expect(result.code).toBe(0);
    expect(result.err.split('\n')).toHaveLength(1);
    expect(result.err).toContain(join(dir, 'install.lock'));
    expect(result.err).toMatch(/ENOTDIR|EEXIST|ENOENT/);
    expect(readFileSync(dir, 'utf8')).toBe('keep');
  });
  it.each(['empty', 'reused pid'])('reclaims a silent %s lock after five minutes', async variant => {
    const path = join(dir, 'install.lock');
    writeFileSync(path, variant === 'empty' ? '' : JSON.stringify({ pid: process.pid, host: hostname(), purpose: 'manual' }));
    utimesSync(path, new Date(now - 301_000), new Date(now - 301_000));
    expect((await invoke(['install', '--yes'], { install: { run: emptyNpm, interactive: async () => 0 } })).code).toBe(0);
    expect(existsSync(path)).toBe(false);
  });
  it('finishes full removal quietly with a non-directory account settings path', async () => {
    fx.consentHome = () => home;
    writeFileSync(join(home, '.orcacompass'), 'preserve');
    const r = await invoke(['uninstall', '--global', '--yes'], { install: {
      run: async () => ({ code: 0, stdout: '[]', stderr: '' }), interactive: async () => 0,
    } });
    expect(r).toMatchObject({ code: 0, err: '' });
  });
  it('revokes consent even when a damaged config prevents reading the saved mode', async () => {
    await invoke(['auto-update','enable','--accept-risk']);
    writeFileSync(config, '{');
    await invoke(['auto-update','disable']);
    expect(consented(dir,fx)).toBe(false);
    expect(readFileSync(config,'utf8')).toBe('{');
  });
  it('disable preserves off and revokes any existing consent', async () => {
    await invoke(['auto-update', 'enable', '--accept-risk']);
    writeFileSync(config, '{"update":{"mode":"off"}}');
    expect(JSON.parse((await invoke(['auto-update', 'disable', '--json'])).out).mode).toBe('off');
    expect(consented(dir, fx)).toBe(false);
    expect(loadConfig().update.mode).toBe('off');
  });
});
describe('automatic update safeguards', () => {
  const seed = (automatic: object, latest = next) => writeFileSync(join(dir, 'update.json'), JSON.stringify({ latest, automatic }));
  const fail = () => ({ kind: 'failed', from: old, version: next, at: now, stage: 'install', error: 'old error', count: 1 });
  it('preserves an installed notice for a later matching reader', () => {
    seed({ pending: [{ ...fail(), kind: 'installed', stage: 'complete' }] });
    claimNotice(dir, old, () => now);
    expect(claimNotice(dir, next, () => now)?.kind).toBe('installed');
  });
  it.each([old, next])('displays complete rollback repair to %s without trusting cached prose', async reader => {
    seed({ pending: [{ ...fail(), stage: 'rollback', error: 'untrusted diagnostic', repair: 'untrusted repair' }] });
    const notice = claimNotice(dir, reader, () => now);
    expect(notice?.kind).toBe('failed');
    expect(notice?.message).toContain('npm install -g orcacompass@latest');
    expect(notice?.message).not.toContain('untrusted');
  });
  it('shows the verified backup without truncation and identifies its shell', async () => {
    const node = fx.node;
    fx.node = async (...args) => { if (args[0][1] === '--help') throw Error('e'.repeat(700)); return node(...args); };
    await run();
    const notice = JSON.parse((await invoke(['route', '--tier', 'daily', '--dry-run', '--json'], { ...fakeDeps, update: { env: {} } })).out).update;
    expect(notice.message).toContain(process.platform === 'win32' ? 'PowerShell' : 'POSIX shell');
    expect(notice.message).toContain("previous.tgz'");
    expect(readFileSync(join(dir, 'update.json'), 'utf8')).not.toContain('npm install -g');
    claimNotice(dir, old, () => now);
    const inspect = async () => JSON.parse((await invoke(['status', '--json'], { ...fakeDeps, update: { env: {} } })).out).update;
    expect((await inspect()).automatic.lastResult.repair).toContain("previous.tgz'");
    const backup = readdirSync(dir).find(name => name.startsWith('install-'))!;
    writeFileSync(join(dir, backup, 'previous.tgz'), 'changed');
    expect((await inspect()).automatic.lastResult.repair).toBe('npm install -g orcacompass@latest');
  });
  it('observes the package on disk when an older route finishes after the swap', async () => {
    await invoke(['auto-update', 'enable', '--accept-risk']);
    await run();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: next }));
    const out = JSON.parse((await invoke(['route', '--tier', 'daily', '--json'], { ...fakeDeps, update: { env: {} } })).out);
    expect(out.update?.message ?? '').not.toMatch(/paused/);
    expect(state()?.highest).toBe(next);
    expect(state()?.pausedAt).toBeUndefined();
  });
  it('restores the version baseline after observing a candidate that fails its test', async () => {
    const node = fx.node;
    fx.node = async (...args) => {
      if (args[0][1] === '--help' && installed === next) {
        seed({ highest: next });
        throw Error('bad candidate');
      }
      return node(...args);
    };
    await run();
    expect(state()?.highest).toBe(old);
  });
  it('gives a deliberate downgrade its own notice without an upgrade command', () => {
    seed({ highest: next, pausedAt: old, pauseNotice: true, reason: 'Paused' });
    const notice = claimNotice(dir, old, () => now);
    expect(notice).toMatchObject({ kind: 'paused', latest: null });
    expect(notice?.command).toBeUndefined();
    expect(updates.noticeLine(notice!)).not.toContain('To update');
  });
  it('quarantines an empty journal and continues the registry check', async () => {
    fx.consentHome = () => home;
    journals.startJournal(fx, dir, prefix, old, next);
    const folder = join(home, '.orcacompass', 'recovery');
    const file = join(folder, readdirSync(folder)[0]!);
    writeFileSync(file, '');
    const lookup = vi.fn(async () => ({ ...answer, latest: old }));
    await automaticUpdate(dir, old, lookup, fx, () => now, () => 72);
    expect(lookup).toHaveBeenCalledOnce();
    expect(existsSync(file)).toBe(false);
    expect(dirname(state()!.recoveryError!.path)).toBe(folder);
    expect(existsSync(state()!.recoveryError!.path)).toBe(true);
  });
  it('tests an interrupted install in the surviving profile when the previous cache was removed', async () => {
    fx.consentHome = () => home;
    const previous = join(home, 'deleted-cache');
    mkdirSync(previous);
    const j = journals.startJournal(fx, previous, prefix, old, next);
    journals.saveJournal(fx, { ...j, phase: 'swap' });
    rmSync(previous, { recursive: true });
    installed = next;
    await run();
    expect(state()?.lastResult?.kind).toBe('installed');
    expect(existsSync(previous)).toBe(false);
  });
  it.each(['userconfig', 'globalconfig'])('checks caller-selected npm %s before enabling', async key => {
    const selected = join(home, 'company.npmrc');
    const node = fx.node;
    fx.node = async (...args) => args[0].includes('registry') && args[0].includes('--' + key + '=' + selected)
      ? 'https://mirror.invalid/' : node(...args);
    const deps = { update: { env: { ['NpM_CoNfIg_' + key]: selected } } };
    expect(JSON.parse((await invoke(['auto-update', '--json'], deps)).out).eligible).toBe(false);
    expect((await invoke(['auto-update', 'enable', '--accept-risk'], deps)).code).toBe(1);
  });
  it('clears lookup failures on a current release and skips all npm eligibility calls', async () => {
    seed({ failures: { lookup: { count: 2, next: now - 1 } } });
    await automaticUpdate(dir, old, async () => ({ ...answer, latest: old }), fx, () => now, () => 72);
    expect(state()?.failures?.lookup).toBeUndefined();
    expect(fx.node).not.toHaveBeenCalled();
  });
  it('skips eligibility probes entirely when the lookup finds no newer release', async () => {
    fx.npmCli = vi.fn(() => { throw Error('slow npm'); });
    await automaticUpdate(dir, old, async () => ({ ...answer, latest: old }), fx, () => now, () => 72);
    expect(fx.npmCli).not.toHaveBeenCalled();
    expect(state()?.lastResult).toBeUndefined();
  });
  it('records offline lookup failures silently', async () => {
    await automaticUpdate(dir, old, async () => ({ ok: false, error: 'offline', recorded: true, at: now }), fx, () => now, () => 72);
    expect(state()?.lastResult?.stage).toBe('lookup');
    expect(claimNotice(dir, old, () => now)).toBeUndefined();
  });
  it('tests the original even when rollback npm throws', async () => {
    const node = fx.node;
    fx.node = async (...args) => { if (args[0][1] === 'install') throw Error('busy shim'); return node(...args); };
    await run();
    expect(state()?.lastResult?.error).toContain('Restored and tested ' + old);
  });
  it('retains the verified offline repair file when the previous CLI fails its test', async () => {
    const node = fx.node;
    fx.node = async (...args) => { if (args[0][1] === '--help') throw Error('broken'); return node(...args); };
    await run();
    const folder = readdirSync(dir).find(f => f.startsWith('install-'));
    expect(folder).toBeTruthy();
    const file = join(dir, folder!, 'previous.tgz');
    expect(readFileSync(file)).toEqual(bytes);
    const advice = journals.repairAdvice(fx, state()!.lastResult!);
    expect(advice).toContain('npm install -g --offline --ignore-scripts');
    expect(advice).toContain(file);
  });
  it('gives a second consenting profile no opportunity to stage the same package', async () => {
    const other = join(home, 'other');
    mkdirSync(other);
    const node = fx.node;
    const secondNode = vi.fn(async (args: string[], _cwd: string, timeout: number) => node(args, dir, timeout));
    fx.node = async (...args) => {
      if (args[0][1] === 'install') {
        await automaticUpdate(other, old, async () => answer, { ...fx, node: secondNode }, () => now, () => 72);
      }
      return node(...args);
    };
    await run();
    expect(secondNode.mock.calls.some(([args]) => args[1] === 'install')).toBe(false);
    expect(swaps).toEqual(['next.tgz']);
    expect(readUpdateState(other).automatic?.lastResult).toBeUndefined();
  });
  it('excludes a manual command in a second profile while swapping', async () => {
    const other = join(home, 'other-cache');
    mkdirSync(other);
    const node = fx.node;
    let result;
    fx.node = async (...args) => {
      if (args[0][1] === 'install') result = await invoke(['install', '--yes'], { cacheDir: other, install: { interactive: async () => 0 } });
      return node(...args);
    };
    await run();
    expect(result).toMatchObject({ code: 1, err: expect.stringContaining('automatic installation') });
  });
  it('keeps the verified CLI if saving the Skill summary fails again during recovery', async () => {
    const persist = journals.saveJournal;
    const save = vi.spyOn(journals, 'saveJournal').mockImplementation((fx, journal) => {
      if (journal.skillRefresh) throw Error('disk full');
      persist(fx, journal);
    });
    const recover = () => automaticUpdate(dir, next, async () => 'answered', fx, () => now, () => 72);
    try {
      await expect(run()).rejects.toThrow('disk full');
      await recover();
      expect(state()?.recoveryError?.message).toContain('disk full');
      expect(swaps).toEqual(['next.tgz']);
    } finally { save.mockRestore(); }
    await recover();
    expect(state()?.lastResult?.kind).toBe('installed');
  });
  it('a single failed result write cannot publish a false smoke failure', async () => {
    const transact = updates.transact;
    let rejected = false;
    const save = vi.spyOn(updates, 'transact').mockImplementation((folder, change, wait) => {
      return transact(folder, state => {
        const outcome = change(state);
        if (!rejected && outcome.next?.automatic?.lastResult?.kind === 'installed') {
          rejected = true;
          throw Error('disk full once');
        }
        return outcome;
      }, wait);
    });
    try {
      await run().catch(() => {});
      expect(rejected).toBe(true);
      expect(state()?.lastResult).toBeUndefined();
      expect(state()?.pending ?? []).toEqual([]);
      await automaticUpdate(dir, next, async () => 'answered', fx, () => now, () => 72);
      expect(state()?.lastResult?.kind).toBe('installed');
    } finally { save.mockRestore(); }
  });
  it('recovers a verified swap after its result write fails without labelling it a smoke failure', async () => {
    const node = fx.node;
    let blocked = false;
    fx.node = async (...args) => {
      if (args[0][1] === '--help' && !blocked) {
        blocked = true;
        writeFileSync(join(dir, 'update.json.lock'), JSON.stringify({pid:process.pid, host:hostname()}));
      }
      return node(...args);
    };
    await run().catch(() => {});
    expect(installed).toBe(next);
    expect(readdirSync(dir).some(f => f.startsWith('install-'))).toBe(true);
    rmSync(join(dir, 'update.json.lock'));
    await automaticUpdate(dir, next, async () => 'answered', fx, () => now, () => 72);
    expect(state()?.lastResult).toMatchObject({ kind: 'installed', version:next });
    expect(readdirSync(dir).some(f => f.startsWith('install-'))).toBe(false);
    expect(swaps).toEqual(['next.tgz']);
  });
  it('releases the staging lock if a reservation arrives and retries after it settles', async () => {
    const download = fx.download;
    let first = true;
    fx.download = async (...args) => {
      if (first && args[0].pathname.endsWith(old + '.tgz')) { reserve('running'); first = false; }
      return download(...args);
    };
    fx.sleep = async () => {
      const manual = await invoke(['install', '--skill-only', '--yes'], { install: { interactive: async () => 0 } });
      expect(manual.code).toBe(0);
      reserve('completed');
      utimesSync(ledger, new Date(now - day), new Date(now - day));
    };
    await run();
    expect(swaps).toEqual(['next.tgz']);
  });
  it('schedules the retry when its deadline crosses just after the normal check', () => {
    writeFileSync(join(dir, 'update.json'), JSON.stringify({ lastAttemptAt: now - 500, automatic: { candidate: next, failures: { [next]: { count: 1, next: now } } } }));
    expect(scheduleCheck('auto', 24, { dir, now: () => now, command: ['node'], spawn: () => true })).toBe('started');
  });
  it('drops superseded failures on CLI change, successful install and disable', async () => {
    seed({ pending: [fail()] });
    expect(claimNotice(dir, next, () => now)).toBeUndefined();
    seed({ pending: [fail()] });
    await run();
    expect(state()?.pending?.map(r => r.kind)).toEqual(['installed']);
    seed({ pending: [fail()] });
    await invoke(['auto-update', 'disable']);
    expect(state()?.pending ?? []).toEqual([]);
  });
  it('revokes consent only after a completed full global uninstall', async () => {
    await invoke(['auto-update', 'enable', '--accept-risk']);
    const deps = { install: { run: async () => ({ code: 0, stdout: '[]', stderr: '' }), interactive: async () => 0 } };
    await invoke(['uninstall', '--global', '--yes', '--skill-only'], deps);
    expect(consented(dir, fx)).toBe(true);
    await invoke(['uninstall', '--global', '--yes'], deps);
    expect(consented(dir, fx)).toBe(false);
    expect(loadConfig().update.mode).toBe('notify');
  });
  it.each(['ordinary', 'linked root', 'damaged config'])('invalidates other receipts after uninstall with %s', async variant => {
    const other = join(home, 'profile-b');
    mkdirSync(other);
    await invoke(['auto-update', 'enable', '--accept-risk']);
    vi.stubEnv('ORCACOMPASS_HOME', other);
    const otherDir = join(other, 'cache');
    mkdirSync(otherDir);
    const node = fx.node;
    fx.node = (args, _cwd, timeout) => node(args, dir, timeout);
    await invoke(['auto-update', 'enable', '--accept-risk']);
    expect(consented(otherDir, fx)).toBe(true);
    vi.stubEnv('ORCACOMPASS_HOME', home);
    const npmRoot = variant === 'linked root' ? join(home, 'linked-modules') : dirname(root);
    if (variant === 'linked root') symlinkSync(dirname(root), npmRoot, 'junction');
    if (variant === 'damaged config') writeFileSync(config, '{');
    await invoke(['uninstall', '--global', '--yes'], {
      install: { run: async (_cmd, args) => ({ code: 0, stdout:args[0] === 'root' ? npmRoot : '[]', stderr: '' }), interactive:async () => 0 },
    });
    vi.stubEnv('ORCACOMPASS_HOME', other);
    expect(consented(otherDir, fx)).toBe(false);
  });
  it('remembers a manually installed CLI seen between scheduled checks and reports a downgrade immediately', async () => {
    await invoke(['auto-update', 'enable', '--accept-risk']);
    const deps = { ...fakeDeps, update: { env: {}, version: next } };
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: next }));
    await invoke(['prefer', '--json'], deps);
    expect(state()?.highest).toBe(next);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: old }));
    const lower = { ...deps, update: { env: {}, version: old } };
    const status = JSON.parse((await invoke(['status','--json'], lower)).out).update;
    expect(status.automatic.reason).toMatch(/older/);
    const args = ['route','--tier','daily','--json'];
    expect(JSON.parse((await invoke(args, lower)).out).update.message).toMatch(/older/);
    expect(JSON.parse((await invoke(args, lower)).out).update).toBeUndefined();
  });
  it('pauses after an observed downgrade until an explicit enable', async () => {
    await run();
    installed = old;
    await run();
    expect(swaps).toEqual(['next.tgz']);
    expect(state()?.reason).toMatch(/older|downgrade/i);
    expect(claimNotice(dir, old, () => now)?.message).toMatch(/older|downgrade/i);
    expect(claimNotice(dir, old, () => now)).toBeUndefined();
    await invoke(['auto-update', 'enable', '--accept-risk']);
    await run();
    expect(swaps).toHaveLength(2);
  });
  it.each([{ nPm_CoNfIg_ReGiStRy: 'https://mirror.invalid/' }, { HTTPS_PROXY: 'proxy' }, { npm_config_cafile: 'cert' }, { NODE_EXTRA_CA_CERTS: 'cert' }])('refuses caller policy %o', async env => {
    for (const args of [['auto-update', '--json'], ['auto-update', 'enable', '--accept-risk']]) {
      const r = await invoke(args, { update: { env } });
      if (args.includes('--json')) expect(JSON.parse(r.out).eligible).toBe(false);
      else expect(r.code).toBe(1);
    }
    expect(consented(dir, fx)).toBe(false);
  });
  it.each(['proxy', 'https-proxy', 'ca', 'cafile'])('honors npm %s', async key => {
    const node = fx.node;
    fx.node = async (...args) => args[0].includes('proxy') ? 'proxy=null\nhttps-proxy=null\nca=null\ncafile=null'.replace(key + '=null', key + '=configured') : node(...args);
    expect((await installation(dir, fx)).eligible).toBe(false);
  });
  it('accepts the official registry without its trailing slash', async () => {
    const node = fx.node;
    fx.node = async (...args) => args[0].includes('registry') ? OFFICIAL_REGISTRY.slice(0, -1) : node(...args);
    expect((await installation(dir, fx)).eligible).toBe(true);
  });
  it('cleans OpenSSL and Node proxy overrides', () => {
    expect(childEnvironment({OPENSSL_CONF: 'file', NODE_USE_ENV_PROXY: '1'})).toEqual({});
  });
  it('status text shows missing consent first', async () => {
    writeFileSync(config, '{"update": {"mode":"auto"}}');
    expect((await invoke(['status'], { ...fakeDeps, update: { env: {} } })).out).toMatch(/Consent is required/);
  });
  it('schedules notify for a mirror and passes only cleaned, absolute paths to the automatic child', async () => {
    await invoke(['auto-update', 'enable', '--accept-risk']);
    vi.stubEnv('XDG_CACHE_HOME', 'relative-fixture');
    vi.stubEnv('npm_config_prefix', 'caller-only');
    vi.stubEnv('OPENSSL_CONF', 'caller-only');
    const spawn = vi.fn(() => true);
    for (const mirror of [false, true]) {
      rmSync(join(dir, 'update.json'), {force: true});
      await invoke(['prefer', '--json'], { update: { env: mirror ? {NPM_CONFIG_REGISTRY: 'https://mirror.invalid'} : {}, spawn } });
      const [, args, opts] = spawn.mock.calls.at(-1)! as unknown as [string, string[], {env:NodeJS.ProcessEnv;inheritEnv:boolean}];
      expect(args.includes('--automatic')).toBe(!mirror);
      if (!mirror) {
        expect(opts.inheritEnv).toBe(false);
        expect(opts.env.XDG_CACHE_HOME).toBe(resolve('relative-fixture'));
        expect(opts.env.ORCACOMPASS_HOME).toBe(home);
        expect(opts.env.OPENSSL_CONF).toBeUndefined();
        expect(opts.env.npm_config_prefix).toBeUndefined();
      }
    }
  });
  it('arms the process deadline and refuses a swap after the staging deadline', async () => {
    vi.useFakeTimers();
    try {
      const exit = vi.fn();
      armBackgroundDeadline(true, exit);
      vi.advanceTimersByTime(40 * 60_000 - 1);
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(exit).toHaveBeenCalledWith(1);
      const download = fx.download;
      fx.download = async (...args) => {
        if (args[0].pathname.endsWith('previous.tgz') || args[0].pathname.endsWith(old + '.tgz')) vi.advanceTimersByTime(34 * 60_000);
        return download(...args);
      };
      await run();
      expect(swaps).toEqual([]);
      expect(state()?.reason).toMatch(/deadline/i);
    } finally { vi.useRealTimers(); }
  });
  it('prints and returns the configured release age and explains repair', async () => {
    writeFileSync(config, '{"update": {"minReleaseAgeHours": 13}}');
    const result = JSON.parse((await invoke(['auto-update', '--json'])).out);
    expect(result.minReleaseAgeHours).toBe(13);
    expect(result.warning).toContain('13 hours');
    expect(result.warning).toContain('npm install -g orcacompass@latest');
  });
});
describe('explicit consent', () => {
  it('shows the warning, preserves preferences and requires the specific flag off terminal', async () => {
    writeFileSync(config, '{"unknown":42}');
    expect(JSON.parse((await invoke(['auto-update', '--json'])).out)).toMatchObject({ on: false, eligible: true, warning: updateWarning(72) });
    for (const args of [[], ['--yes']]) {
      expect(await invoke(['auto-update', 'enable', ...args])).toMatchObject({ code: 1, err: expect.stringContaining('--accept-risk') });
      expect(readFileSync(config, 'utf8')).toBe('{"unknown":42}');
      expect(consented(dir, fx)).toBe(false);
    }
    const result = await invoke(['auto-update', 'enable', '--accept-risk', '--json']);
    expect(result.err).toContain(updateWarning(72));
    expect(JSON.parse(result.out).on).toBe(true);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ unknown: 42, update: { mode: 'auto' } });
    expect((await invoke(['auto-update', 'disable'])).code).toBe(0);
    expect(loadConfig().update.mode).toBe('notify');
    expect(consented(dir, fx)).toBe(false);
  });
  it.each([['\n', false], ['no\n', false], ['yes\n', true]])('terminal answer %j authorizes %s', async (line, yes) => {
    const terminal = { input: Readable.from([line]), output: new Writable({ write(_s, _e, cb) { cb(); } }) };
    expect((await invoke(['auto-update', 'enable', '--accept-risk'], { terminal })).code).toBe(yes ? 0 : 1);
    expect(consented(dir, fx)).toBe(yes);
  });
  it('a detached worker rechecks the grant and each off switch before contacting npm', async () => {
    const argv = ['__update-check', '--automatic', '--cache-dir', dir, '--attempt', 'aa', '--seq', '1'];
    writeFileSync(config, '{"update":{"mode":"auto"}}');
    expect((await invoke(argv)).code).toBe(0);
    expect(fx.node).not.toHaveBeenCalled();
    expect((await invoke(['auto-update', 'enable', '--accept-risk'])).code).toBe(0);
    vi.mocked(fx.node).mockClear();
    for (const env of [{ CI: '1' }, { ORCACOMPASS_UPDATE: 'off' }, { NO_UPDATE_NOTIFIER: '1' }]) {
      expect((await invoke(argv, { update: { env } })).code).toBe(0);
      expect(fx.node).not.toHaveBeenCalled();
    }
  });
  it('refuses consent in a checkout without changing configuration', async () => {
    mkdirSync(join(root, '.git'));
    expect(await invoke(['auto-update', 'enable', '--accept-risk'])).toMatchObject({ code: 1, err: expect.stringContaining('Git checkout') });
    expect(existsSync(config)).toBe(false);
    expect(consented(dir, fx)).toBe(false);
  });
  it('requires consent for this exact profile and installation even with mode auto in a repository', async () => {
    writeFileSync(config, '{"update":{"mode":"auto"}}');
    vi.stubEnv('ORCACOMPASS_UPDATE', 'auto');
    expect(JSON.parse((await invoke(['auto-update', '--json'])).out).on).toBe(false);
    expect((await invoke(['auto-update', 'enable', '--accept-risk'])).code).toBe(0);
    expect(consented(dir + '-other', fx)).toBe(false);
    expect(consented(dir, { ...fx, root: root + '-other' })).toBe(false);
    for (const env of [{ ORCACOMPASS_UPDATE: 'off' }, { NO_UPDATE_NOTIFIER: '1' }, { CI: 'true' }]) {
      const result = await invoke(['auto-update', '--json'], { update: { automatic: fx, env } });
      expect(JSON.parse(result.out).on).toBe(false);
    }
    for (const mode of ['notify', 'off']) {
      await invoke(['auto-update', 'enable', '--accept-risk']);
      expect((await invoke(['update-mode', mode])).code).toBe(0);
      expect(consented(dir, fx)).toBe(false);
    }
  });
});

describe('installation ownership and npm environment', () => {
  it.each(['_npx', '.pnpm', 'pnpm', 'yarn', '.bun', '.volta', 'Volta'])('refuses %s even under a matching prefix', async manager => {
    prefix = join(home, manager, 'global');
    root = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'orcacompass');
    mkdirSync(root, { recursive: true });
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    expect(await installation(dir, { ...fx, root })).toMatchObject({ eligible: false, reason: expect.stringContaining('managed') });
  });
  it('refuses a checkout, a project package and an npm link or junction', async () => {
    mkdirSync(join(root, '.git'));
    expect(await installation(dir, fx)).toMatchObject({ eligible: false, reason: 'Git checkout' });
    const project = join(home, 'project/node_modules/orcacompass');
    mkdirSync(project, { recursive: true });
    expect(await installation(dir, { ...fx, root: project })).toMatchObject({ eligible: false, reason: expect.stringContaining('global root') });
    rmSync(root, { recursive: true });
    symlinkSync(project, root, 'junction');
    expect(layoutReason(root)).toMatch(/Linked/);
    for (const running of [root, project]) expect((await installation(dir, { ...fx, root: running })).eligible).toBe(false);
  });
  it('refuses a project used as a prefix, cache inside package, wrong registry, and unwritable prefix', async () => {
    writeFileSync(join(prefix, 'package.json'), '{}');
    expect(await installation(dir, fx)).toMatchObject({ eligible: false, reason: 'Global prefix is a project folder' });
    rmSync(join(prefix, 'package.json'));
    expect(await installation(root, fx)).toMatchObject({ eligible: false, reason: 'Cache is inside the package' });
    const node = fx.node;
    fx.node = (...args) => args[0][1] === 'config' ? Promise.resolve('http://registry.npmjs.org/') : node(...args);
    expect(await installation(dir, fx)).toMatchObject({ eligible: false, reason: expect.stringContaining('registry') });
    fx.node = node;
    fx.writable = p => { if (p === prefix) throw new Error('prefix read-only'); };
    expect(await installation(dir, fx)).toMatchObject({ eligible: false, reason: 'prefix read-only' });
  });
  it('bounds an npm eligibility error before any state transaction can store it', async () => {
    fx.npmCli = () => { throw Error('x'.repeat(100_000)); };
    await run();
    expect(state()?.lastResult?.stage).toBe('eligibility');
    expect(state()?.eligibilityReason?.length).toBeLessThanOrEqual(500);
    expect(readFileSync(join(dir, 'update.json')).length).toBeLessThan(65_536);
  });
  it('removes case-insensitive npm and Node injection overrides and preserves account settings', () => {
    expect(childEnvironment({ npm_config_prefix: 'bad', NPM_CONFIG_REGISTRY: 'bad', nPm_CoNfIg_USERCONFIG: 'bad',
      NODE_OPTIONS: 'bad', NODE_PATH: 'bad', NODE_TLS_REJECT_UNAUTHORIZED: '0', HOME: 'profile', PATH: 'path', HTTPS_PROXY: 'proxy' }))
      .toEqual({ HOME: 'profile', PATH: 'path', HTTPS_PROXY: 'proxy' });
  });
});

describe('release selection', () => {
  it.each([
    ['1.0.0', old, old, 'version line'], ['0.3.0', old, old, 'version line'], [next, next, old, 'newer'],
    [next, old, next, 'newer'], [old, next, old, 'newer'], [next + '-rc.1', old, old, 'stable'],
    [next + '+build', old, old, 'stable'], [next, old, old + '-rc.1', 'stable'], [next, old + '-rc.1', old, 'stable'],
  ])('rejects candidate %s running %s installed %s because %s', (candidate, current, global, why) => {
    m['dist-tags'].latest = candidate;
    expect(releaseReason(m, candidate, current, global, 72, now)).toContain(why);
  });
  it('accepts the exact age boundary, rechecks latest, both version lines, time, deprecation and engines', () => {
    const reason = () => releaseReason(m, next, old, old, 72, now);
    expect(reason()).toBeUndefined();
    m['dist-tags'].latest = old;
    expect(reason()).toMatch(/tag/);
    m['dist-tags'].latest = next;
    expect(releaseReason(m, next, old, '0.1.99', 72, now)).toMatch(/version line/);
    for (const time of ['unknown', '0', new Date(now - 3 * day + 1).toISOString()]) {
      m.time[next] = time;
      expect(reason()).toMatch(/age/);
    }
    m.time[next] = new Date(now - 3 * day).toISOString();
    m.versions[next].deprecated = 'withdrawn';
    expect(reason()).toMatch(/deprecated/);
    delete m.versions[next].deprecated;
    for (const range of ['>=999', 'custom', undefined]) {
      m.versions[next].engines!.node = range;
      expect(reason()).toMatch(/engine/);
    }
    const version = '1.2.0';
    m['dist-tags'].latest = version; m.versions[version] = release(version); m.time[version] = m.time[next];
    expect(releaseReason(m, version, '1.0.0', '1.1.0', 72, now)).toBeUndefined();
  });
  it.each([['>=20 <25', true], ['>=25 || 22', true], ['<=21', false], ['>22', false], ['22.20', true],
    ['>=20 || custom', false], ['^22.0.0', false]])('interprets or conservatively rejects %s', (range, ok) => {
    expect(acceptsNode(range, '22.20.1')).toBe(ok);
  });
  it.each([[-1, 72], [null, 72], ['1', 72], [0, 0], [1.25, 1.25]])('validates minReleaseAgeHours %j', (value, expected) => {
    writeFileSync(config, JSON.stringify({ update: { minReleaseAgeHours: value } }));
    const warn = vi.fn();
    expect(loadConfig(config, warn).update.minReleaseAgeHours).toBe(expected);
    expect(warn.mock.calls.length).toBe(expected === 72 ? 1 : 0);
  });
});

function reserve(state: string) {
  writeFileSync(ledger, JSON.stringify({ version: 2, reservations: [{ id: 'r', state, agent: 'codex', model: 'm',
    scope: '', tier: 'daily', effort: 'high', pools: [], createdAt: now }] }));
}

describe('waiting, exclusion and recovery', () => {
  it('refreshes with the pre-swap bytes only after the new CLI passed its smoke test', async () => {
    const source = join(root, 'skills/orcacompass/SKILL.md');
    const copy = join(home, '.agents/skills/orcacompass/SKILL.md');
    for (const path of [source, copy]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'previous');
    }
    fx.consentHome = () => home;
    const node = fx.node;
    fx.node = async (...args) => {
      if (args[0][1] === 'install') writeFileSync(source, 'replacement');
      if (args[0][1] === '--help') expect(readFileSync(copy, 'utf8')).toBe('previous');
      return node(...args);
    };
    await run();
    expect(readFileSync(copy, 'utf8')).toBe('replacement');
    expect(state()?.lastResult).toMatchObject({ kind: 'installed', skillRefresh: expect.stringContaining('1 refreshed') });
    expect(claimNotice(dir, next, () => now)?.message).toContain('orcacompass install --yes --skill-only from the project root');
  });

  it('records a Skill read failure without rolling back the CLI or failing the installed notice', async () => {
    const copy = join(home, '.agents/skills/orcacompass/SKILL.md');
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, 'saved user copy');
    fx.consentHome = () => home;
    await run();
    expect(installed).toBe(next);
    expect(swaps).toEqual(['next.tgz']);
    expect(readFileSync(copy, 'utf8')).toBe('saved user copy');
    expect(state()?.lastResult).toMatchObject({ kind: 'installed', skillRefresh: expect.stringContaining('bundled Skill could not be read') });
    expect(claimNotice(dir, next, () => now)?.message).toContain('1 could not be refreshed');
  });

  it('reads ledger activity and reservations without modifying or repairing it', () => {
    expect(idleReason(dir, now, 600_000)).toBeUndefined();
    for (const s of ['pending', 'running']) {
      reserve(s);
      const before = readFileSync(ledger);
      expect(idleReason(dir, now, 0)).toMatch(/reserved/);
      expect(readFileSync(ledger)).toEqual(before);
    }
    reserve('completed');
    utimesSync(ledger, new Date(now - 599_000), new Date(now - 599_000));
    expect(idleReason(dir, now, 600_000)).toMatch(/Recent/);
    utimesSync(ledger, new Date(now - 601_000), new Date(now - 601_000));
    expect(idleReason(dir, now, 600_000)).toBeUndefined();
    writeFileSync(ledger, '{');
    expect(idleReason(dir, now, 0)).toMatch(/cannot be read/);
    expect(readFileSync(ledger, 'utf8')).toBe('{');
    writeFileSync(join(dir, 'reservations.lock'), 'held');
    expect(idleReason(dir, now, 0)).toMatch(/busy/);
  });
  it('allows one bounded waiter, permits manual installers, and gives up without staging', async () => {
    reserve('pending');
    let polling = false;
    fx.sleep = vi.fn(async () => {
      if (polling) throw Error('a second waiter entered');
      polling = true;
      expect(state()?.phase).toBe('waiting');
      await run();
      for (const command of ['install', 'update', 'uninstall']) {
        const result = await invoke([command, '--yes','--skill-only'], { install: { run: async () => ({code:0,stdout:JSON.stringify(old),stderr:''}), interactive: async () => 0 } });
        expect(result.code).toBe(0);
      }
      polling = false;
    });
    await run();
    expect(fx.sleep).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ phase: 'deferred', reason: 'A worker is reserved' });
    expect(swaps).toEqual([]);
  });
  it('waits for the triggering command even when the ledger has never existed', async () => {
    fx.quietMs = 1;
    fx.sleep = vi.fn(async () => { now++; });
    await automaticUpdate(dir, old, async () => ({ ...answer, at: now }), fx, () => now, () => 72);
    expect(fx.sleep).toHaveBeenCalledTimes(1);
    expect(swaps).toEqual(['next.tgz']);
  });
  it('waits for quiet and isolates config, caches, ledger and rejections through an install', async () => {
    reserve('pending');
    fx.sleep = async () => { reserve('completed'); utimesSync(ledger, new Date(now - day), new Date(now - day)); };
    writeFileSync(config, 'config sentinel');
    for (const name of ['placements.json', 'rejected-models.json']) writeFileSync(join(dir, name), name);
    await run();
    expect(state()?.lastResult).toMatchObject({ kind: 'installed', from: old, version: next });
    expect(claimNotice(dir, next, () => now)?.kind).toBe('installed');
    expect(claimNotice(dir, next, () => now)).toBeUndefined();
    expect(readFileSync(config, 'utf8')).toBe('config sentinel');
    expect(JSON.parse(readFileSync(ledger, 'utf8')).reservations[0].state).toBe('completed');
    expect(readdirSync(dir).sort()).toEqual(['placements.json', 'rejected-models.json', 'reservations.json', 'update.json']);
    for (const name of ['placements.json', 'rejected-models.json']) expect(readFileSync(join(dir, name), 'utf8')).toBe(name);
  });
  it('a manual update passes ownership only to its child; an older parent needs no handover', async () => {
    const held = acquireInstall(dir, undefined, 'update')!;
    const lookup = vi.fn(async () => answer);
    await automaticUpdate(dir, old, lookup, fx, () => now, () => 72);
    expect(lookup).not.toHaveBeenCalled();
    expect(state()).toBeUndefined();
    expect(acquireInstall(dir, 'wrong')).toBeUndefined();
    const child = acquireInstall(dir, held.content)!;
    expect(child).toBeDefined();
    expect(acquireInstall(dir, held.content)).toBeUndefined();
    unlock(held);
    expect(acquireInstall(dir)).toBeUndefined();
    unlock(child);
    const legacyChild = acquireInstall(dir)!;
    expect(legacyChild).toBeDefined();
    expect(acquireInstall(dir, legacyChild.content)).toBeUndefined();
    unlock(legacyChild);
  });
  it('the delegated npx installer takes the lock only when it changes the package', async () => {
    let handed = false;
    const deps = { run: async () => ({ code: 0, stderr: '', stdout: JSON.stringify(next) }),
      interactive: async (_cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        expect(args).toContain('install');
        const token = opts?.env?.ORCACOMPASS_INSTALL_HANDOVER;
        expect(token).toBeUndefined();
        expect(existsSync(join(dir, 'install.lock'))).toBe(false);
        const result = await invoke(['install', '--yes'], { install: {
          run: async () => ({ code: 0, stdout: '{}', stderr: '' }),
          interactive: async cmd => {
            expect(existsSync(join(dir, 'install.lock'))).toBe(cmd === 'npm');
            return 0;
          },
        } });
        expect(result.code).toBe(0);
        handed = true;
        return 0;
      } };
    expect((await invoke(['update', '--yes'], { install: deps })).code).toBe(0);
    expect(handed).toBe(true);
    vi.stubEnv('ORCACOMPASS_INSTALL_HANDOVER', undefined);
    expect((await invoke(['install', '--yes', '--skill-only'], { install: { interactive: async () => 0 } })).code).toBe(0);
  });
  it('explains an ineligible release in the available notice and does not stage anything', async () => {
    m.versions[next].deprecated = 'obsolete';
    writeFileSync(join(dir, 'update.json'), JSON.stringify({ latest: next }));
    await run();
    expect(state()?.phase).toBe('deferred');
    expect(claimNotice(dir, old, () => now)).toMatchObject({ kind: 'available', reason: 'Release is deprecated' });
    expect(swaps).toEqual([]);
  });
  it.each(['tag', 'integrity', 'installed', 'reservation', 'consent', 'age', 'prefix', 'engines', 'deprecated'])('rechecks %s immediately before swap', async condition => {
    let allowed = true;
    const download = fx.download;
    fx.download = async (...args) => {
      const data = await download(...args);
      if (args[0].pathname === '/' + old + '.tgz') {
        if (condition === 'tag') m['dist-tags'].latest = old;
        if (condition === 'integrity') m.versions[next].dist.integrity += 'x';
        if (condition === 'installed') installed = next;
        if (condition === 'reservation') reserve('running');
        if (condition === 'consent') allowed = false;
        if (condition === 'age') m.time[next] = new Date(now).toISOString();
        if (condition === 'prefix') fx.writable = () => { throw Error('EACCES'); };
        if (condition === 'engines') m.versions[next].engines!.node = '>=999';
        if (condition === 'deprecated') m.versions[next].deprecated = 'withdrawn';
      }
      return data;
    };
    await run(() => allowed ? 72 : undefined);
    expect(swaps).toEqual([]);
    if (condition === 'reservation') expect(state()?.phase).toBe('deferred');
    expect(readdirSync(dir)).toEqual(condition === 'reservation' ? ['reservations.json', 'update.json'] : ['update.json']);
  });
  it.each([
    ['offline', 'lookup'], ['npm missing', 'eligibility'], ['read-only prefix', 'eligibility'],
    ['staging error', 'staging'], ['wrong origin', 'staging'], ['bad digest', 'staging'], ['bad rollback digest', 'staging'],
    ['install error', 'install'], ['deadline', 'install'], ['wrong version', 'smoke'], ['help fails', 'smoke'], ['rollback fails', 'rollback'], ['rollback test fails', 'rollback'],
  ])('records %s at %s with the appropriate retry and notice', async (fault, stage) => {
    const protectedFiles = [config, ledger, join(dir, 'rejected-models.json'), join(dir, 'placements.json')];
    writeFileSync(config, 'preferences');
    writeFileSync(ledger, '{"version":2,"reservations":[]}');
    utimesSync(ledger, new Date(now - day), new Date(now - day));
    writeFileSync(protectedFiles[2], 'rejections');
    writeFileSync(protectedFiles[3], 'placement cache');
    if (fault !== 'offline') writeFileSync(join(dir, 'update.json'), JSON.stringify({ latest: next }));
    const before = protectedFiles.map(file => readFileSync(file));
    if (fault === 'npm missing') fx.npmCli = () => { throw Error(fault); };
    if (fault === 'read-only prefix') fx.writable = () => { throw Error(fault); };
    if (fault === 'wrong origin') m.versions[next].dist.tarball = 'https://example.org/next.tgz';
    if (fault === 'bad digest' || fault === 'bad rollback digest') m.versions[fault === 'bad digest' ? next : old].dist.integrity = 'sha512-' + 'A'.repeat(86) + '==';
    const download = fx.download, node = fx.node;
    fx.download = (...args) => { if (fault === 'staging error' && args[0].pathname.endsWith('.tgz')) throw Error(fault); return download(...args); };
    fx.node = async (...args) => {
      const [command] = args;
      if (command[1] === 'install' && (fault === 'install error' || fault === 'deadline') && command.at(-1)!.endsWith('next.tgz')) throw Error(fault);
      if (command[1] === '--version' && fault === 'wrong version' && installed === next) return old;
      if (command[1] === '--help' && installed === next && ['help fails', 'rollback fails', 'rollback test fails'].includes(fault)) throw Error(fault);
      if (command[1] === '--help' && installed === old && fault === 'rollback test fails') throw Error(fault);
      if (command.at(-1)!.endsWith('previous.tgz') && fault === 'rollback fails') throw Error(fault);
      return node(...args);
    };
    if (fault === 'offline') await automaticUpdate(dir, old, async () => ({ ok: false, error: fault, recorded: true, at: now }), fx, () => now, () => 72);
    else await run();
    expect(state()?.lastResult).toMatchObject({ kind: 'failed', stage, count: 1, at: now, nextAttemptAt: now + day, error: expect.any(String) });
    if (stage === 'rollback') expect(claimNotice(dir, old, () => now)?.message).toContain('npm install -g orcacompass@latest');
    else if (stage !== 'lookup') expect(claimNotice(dir, old, () => now)).toMatchObject({ kind: 'failed', command: { global: expect.stringContaining('update') } });
    expect(claimNotice(dir, old, () => now)).toBeUndefined();
    expect(protectedFiles.map(file => readFileSync(file))).toEqual(before);
    const leftovers = readdirSync(dir);
    const backup = leftovers.filter(p => p.startsWith('install-'));
    expect(backup).toHaveLength(stage === 'rollback' ? 1 : 0);
    if (backup.length) expect(readdirSync(join(dir, backup[0]!))).toEqual(['previous.tgz']);
    expect(leftovers.filter(p => !backup.includes(p)).sort()).toEqual(['placements.json', 'rejected-models.json', 'reservations.json', 'update.json']);
    if (stage === 'smoke' || stage === 'install') {
      expect(swaps.at(-1)).toBe('previous.tgz');
      expect(installed).toBe(old);
      expect(state()?.lastResult?.error).toContain('Restored and tested');
    }
  });
  it('backs off unknown-registry failures through seven days and retries when a release becomes known', async () => {
    const offline = { ok: false as const, recorded: true, error: 'offline', at: now };
    for (const count of [1, 2, 3, 4, 5]) {
      await automaticUpdate(dir, old, async () => offline, fx, () => now, () => 72);
      const retry = now + Math.min(7, 2 ** (count - 1)) * day;
      expect(state()?.lastResult).toMatchObject({ count, nextAttemptAt: retry, stage: 'lookup' });
      const check = vi.fn(async () => offline);
      await automaticUpdate(dir, old, check, fx, () => now, () => 72);
      expect(check).not.toHaveBeenCalled();
      expect(state()?.lastResult?.version).toBeNull();
      now = retry;
    }
    await run();
    expect(state()?.lastResult?.kind).toBe('installed');
  });
  it('backs off per release and stops after three failures on that release', async () => {
    fx.writable = () => { throw Error('EACCES'); };
    await run();
    now += day - 1;
    await run();
    expect(state()?.lastResult?.count).toBe(1);
    now++;
    await run();
    expect(state()?.lastResult).toMatchObject({ count: 2, nextAttemptAt: now + 2 * day });
    now += 2 * day;
    await run();
    expect(state()?.lastResult).toMatchObject({ count: 3, stopped: true });
    now += 20 * day;
    await run();
    expect(state()?.lastResult?.count).toBe(3);
    expect([1, 2, 3, 4, 10].map(retryDelay)).toEqual([1, 2, 4, 7, 7].map(n => n * day));
  });
});
