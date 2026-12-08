import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptsNode, autoEffects, childEnvironment, consented, installation, layoutReason, OFFICIAL_REGISTRY, releaseReason, WARNING, type Manifest } from '../src/auto-install.js';
import { automaticUpdate, idleReason, retryDelay } from '../src/automatic-update.js';
import { main, type MainDeps } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { unlock } from '../src/system/filelock.js';
import { acquireInstall } from '../src/system/install-lock.js';
import { claimNotice, readUpdateState } from '../src/update.js';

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
    ...deps, install: { run: async () => { throw Error('unexpected manual npm'); }, interactive: async () => { throw Error('unexpected interactive installer'); }, ...deps.install },
    update: { automatic: fx, env: {}, spawn: () => true, ...deps.update },
  }).then(code => ({ code, out: out.join('\n'), err: err.join('\n') }));
};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'oc-auto-'));
  vi.stubEnv('ORCACOMPASS_HOME', home);
  dir = join(home, 'cache');
  prefix = join(home, 'prefix');
  root = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', 'orcacompass');
  for (const p of [dir, root, join(prefix, 'bin')]) mkdirSync(p, { recursive: true });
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
        case 'config': return OFFICIAL_REGISTRY;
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
  it.each(['install', 'update', 'uninstall'])('%s leaves a missing cache absent and warns through a broken cache', async command => {
    rmSync(dir, { recursive: true });
    const deps = { install: { interactive: async () => 0, run: async () => ({ code: 0, stdout: JSON.stringify(old), stderr: '' }) } };
    const args = [command, '--yes', '--skill-only'];
    expect((await invoke(args, deps)).code).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });
  it.each(['install', 'update', 'uninstall'])('%s continues with one diagnostic for an unusable lock', async command => {
    rmSync(dir, { recursive: true });
    const deps = { install: { interactive: async () => 0, run: async () => ({ code: 0, stdout: JSON.stringify(old), stderr: '' }) } };
    const args = [command, '--yes', '--skill-only'];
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
    expect((await invoke(['install', '--skill-only', '--yes'], { install: { interactive: async () => 0 } })).code).toBe(0);
    expect(existsSync(path)).toBe(false);
  });
  it('disable preserves off and revokes any existing consent', async () => {
    await invoke(['auto-update', 'enable', '--accept-risk']);
    writeFileSync(config, '{"update":{"mode":"off"}}');
    expect(JSON.parse((await invoke(['auto-update', 'disable', '--json'])).out).mode).toBe('off');
    expect(consented(dir, fx)).toBe(false);
    expect(loadConfig().update.mode).toBe('off');
  });
});
describe('explicit consent', () => {
  it('shows the warning, preserves preferences and requires the specific flag off terminal', async () => {
    writeFileSync(config, '{"unknown":42}');
    expect(JSON.parse((await invoke(['auto-update', '--json'])).out)).toMatchObject({ on: false, eligible: true, warning: WARNING });
    for (const args of [[], ['--yes']]) {
      expect(await invoke(['auto-update', 'enable', ...args])).toMatchObject({ code: 1, err: expect.stringContaining('--accept-risk') });
      expect(readFileSync(config, 'utf8')).toBe('{"unknown":42}');
      expect(consented(dir, fx)).toBe(false);
    }
    const result = await invoke(['auto-update', 'enable', '--accept-risk', '--json']);
    expect(result.err).toContain(WARNING);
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
  it('allows one bounded waiter, excludes all manual installers, and gives up without staging', async () => {
    reserve('pending');
    let polling = false;
    fx.sleep = vi.fn(async () => {
      if (polling) throw Error('a second waiter entered');
      polling = true;
      expect(state()?.phase).toBe('waiting');
      await run();
      for (const command of ['install', 'update', 'uninstall']) {
        const result = await invoke([command, '--yes'], { install: { run: async () => { throw Error('manual command entered'); } } });
        expect(result).toMatchObject({ code: 1, err: expect.stringContaining('automatic installation is in progress') });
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
  it('update forwards the lock through npx; the new install and pre-lock parents both work', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: old }));
    let handed = false;
    const deps = { packageRoot: root, run: async () => ({ code: 0, stderr: '', stdout: JSON.stringify(next) }),
      interactive: async (_cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        expect(args).toContain('install');
        const token = opts?.env?.ORCACOMPASS_INSTALL_HANDOVER;
        expect(token).toBeTruthy();
        vi.stubEnv('ORCACOMPASS_INSTALL_HANDOVER', token);
        const result = await invoke(['install', '--skill-only', '--yes'], { install: { packageRoot: root, interactive: async () => 0 } });
        expect(result.code).toBe(0);
        handed = true;
        return 0;
      } };
    expect((await invoke(['update', '--yes'], { install: deps })).code).toBe(0);
    expect(handed).toBe(true);
    vi.stubEnv('ORCACOMPASS_INSTALL_HANDOVER', undefined);
    expect((await invoke(['install', '--yes', '--skill-only'], { install: { packageRoot: root, interactive: async () => 0 } })).code).toBe(0);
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
  ])('records %s at %s with a retry and a single failed notice', async (fault, stage) => {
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
    expect(claimNotice(dir, old, () => now)).toMatchObject({ kind: 'failed', command: { global: expect.stringContaining('update') } });
    expect(claimNotice(dir, old, () => now)).toBeUndefined();
    expect(protectedFiles.map(file => readFileSync(file))).toEqual(before);
    expect(readdirSync(dir).sort()).toEqual(['placements.json', 'rejected-models.json', 'reservations.json', 'update.json']);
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
