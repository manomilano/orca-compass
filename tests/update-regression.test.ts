import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type MainDeps } from '../src/cli.js';
import type { Detach, Runner } from '../src/system/run.js';
import { BACKGROUND_COMMAND, backgroundCheck, claimAttempt, statePath } from '../src/update.js';
import { autoEffects, consent } from '../src/auto-install.js';
import { configPath } from '../src/paths.js';
import { fakeDeps, NOW, runner } from './helpers/fakes.js';

// The update check must never change what OrcaCompass is for: routing, verifying, releasing and status.
// These tests run the same scenarios with the check off, on with nothing new, and on with a newer release
// known, and with every part of the check failing, and compare everything but the documented `update` object.

// Many commands and temporary files per test: on the Windows runner some need more than the default 5 s.
vi.setConfig({ testTimeout: 30_000 });

const CURRENT = '0.2.7';
const HOUR = 3_600_000;

let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const savedHome = process.env.ORCACOMPASS_HOME;
let home: string;
let cache: string;

/** A fresh profile, so each scenario starts from the same files. */
function freshHome(): void {
  home = mkdtempSync(join(tmpdir(), 'oc-update-regression-'));
  process.env.ORCACOMPASS_HOME = home;
  cache = join(home, 'cache');
}

beforeEach(() => {
  freshHome();
  const ambient = mkdtempSync(join(tmpdir(), 'oc-update-regression-home-'));
  vi.stubEnv('HOME', ambient);
  vi.stubEnv('USERPROFILE', ambient);
  stdout = [];
  stderr = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (savedHome === undefined) delete process.env.ORCACOMPASS_HOME;
  else process.env.ORCACOMPASS_HOME = savedHome;
});

// `verify` asks Orca about a worker; this one started with its model.
const orca: Runner = async (cmd, args, opts) => {
  if (args[0] !== 'orchestration') return runner(cmd, args, opts);
  if (args[1] === 'worker-show') {
    const launch = { agent: 'claude', model: 'claude-sonnet-5-5' };
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch: { effective: launch } } } } }) };
  }
  const projection = { stage: { activity: 'working', detail: 'tool_use' }, outcome: 'in_progress', liveness: { verdict: 'live' } };
  return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { projection, terminal: { tail: ['=== TASK ===', 'Reading files'] } } }) };
};

interface Machine {
  deps: MainDeps;
  spawned: string[][];
  lookups: number;
}

/** The fake machine with the update check injected: spawns are recorded, npm answers `latest`. */
function machine(update: { env?: NodeJS.ProcessEnv; spawn?: Detach; npm?: Runner; latest?: string; alive?: (pid: number) => boolean } = {}): Machine {
  const m: Machine = { deps: {} as MainDeps, spawned: [], lookups: 0 };
  const npm: Runner = update.npm ?? (async () => {
    m.lookups++;
    return { code: 0, stdout: JSON.stringify(update.latest ?? '9.9.9'), stderr: '' };
  });
  const spawn: Detach = update.spawn ?? ((_cmd, args) => (m.spawned.push(args), true));
  // `verify` polls until its wait is over: the clock moves only when it sleeps, the same in every scenario.
  let elapsed = 0;
  m.deps = {
    ...fakeDeps, run: orca, sleep: async (ms) => { elapsed += ms; }, clock: () => NOW + elapsed,
    update: { env: update.env ?? {}, spawn, run: npm, version: CURRENT, alive: update.alive ?? ((pid) => pid === process.pid) },
  };
  return m;
}

/** The command line of the background check for a newly claimed attempt, as a command would start it. */
function backgroundArgs(): string[] {
  mkdirSync(cache, { recursive: true });
  const a = claimAttempt(cache, 24, () => NOW, { force: true })!;
  return [BACKGROUND_COMMAND, '--cache-dir', cache, '--attempt', a.id, '--seq', String(a.seq)];
}

type Scenario = 'auto' | 'off' | 'notify, nothing new' | 'notify, newer known';
const SCENARIOS: Scenario[] = ['off', 'auto', 'notify, nothing new', 'notify, newer known'];

/** Prepares the profile for a scenario; the config file exists in every one so `configExists` is the same. */
function prepare(s: Scenario): Machine {
  freshHome();
  writeFileSync(configPath(), JSON.stringify({ update: { mode: s === 'auto' ? 'auto' : s === 'off' ? 'off' : 'notify' } }));
  mkdirSync(cache, { recursive: true });
  if (s === 'auto') consent(cache, true, autoEffects);
  const latest = s === 'auto' || s === 'notify, newer known' ? '9.9.9' : CURRENT;
  writeFileSync(statePath(cache), JSON.stringify({ lastAttemptAt: NOW - 48 * HOUR, lastCheckAt: NOW - 48 * HOUR, latest }));
  return machine({ latest });
}

interface Result { code: number; stdout: string; stderr: string[] }

async function run(args: string[], deps: MainDeps): Promise<Result> {
  stdout = [];
  stderr = [];
  const code = await main(args, io, deps);
  // The profile's paths differ between scenarios: replace them while the profile is known.
  const anyPath = (text: string) => text.split(JSON.stringify(home).slice(1, -1)).join('<home>').split(home).join('<home>');
  return { code, stdout: anyPath(stdout.join('\n')), stderr: stderr.map(anyPath) };
}

/** Output with the random reservation ids replaced, and without the `update` object. */
function comparable(r: Result): { code: number; doc: unknown; stderr: string[] } {
  const ids = (text: string) => text.replace(/rsv_[0-9a-f]{12}/g, 'rsv_<id>');
  const text = ids(r.stdout);
  let doc: unknown = text;
  if (text.startsWith('{')) {
    const { update: _update, ...rest } = JSON.parse(text);
    doc = rest;
  }
  return { code: r.code, doc, stderr: r.stderr.map(ids) };
}

/** route, verify, release, status and setup, in that order, as a coordinator would run them. */
async function workflow(m: Machine): Promise<Record<string, Result>> {
  const out: Record<string, Result> = {};
  out.route = await run(['route', '--need', 'coding=mid,agentic=low,reasoning=low', '--json'], m.deps);
  const id = JSON.parse(out.route.stdout).reservation.id as string;
  out.verify = await run(['verify', '--dispatch', 'ctx_1', '--reservation', id, '--json'], m.deps);
  out.status = await run(['status', '--json'], m.deps);
  out.release = await run(['release', '--reservation', id, '--json'], m.deps);
  out.setup = await run(['setup', '--json'], m.deps);
  out.dryRun = await run(['route', '--tier', 'daily', '--dry-run', '--json'], m.deps);
  out.text = await run(['route', '--tier', 'daily'], m.deps);
  return out;
}

describe('the update check does not change routing, verifying, releasing or status', () => {
  it.each([
    ['0.2.6', 'skill-older'], ['0.2.8', 'cli-older'], ['0.2.7-rc.1', 'skill-older'],
    [CURRENT, undefined], ['0.2.7+build.1', undefined], [undefined, undefined],
    ['invalid', undefined], ['0.02.7', undefined], ['0.2.8\n', undefined],
  ])('route with stamp %j changes only the optional Skill notice', async (stamp, kind) => {
    const args = ['route', '--tier', 'daily', '--json'];
    const baseline = await run(args, prepare('notify, nothing new').deps);
    const m = prepare('notify, nothing new');
    const result = await run(stamp === undefined ? args : [...args, '--skill', stamp], m.deps);
    expect(result.code).toBe(0);
    expect(comparable(result)).toEqual(comparable(baseline));
    const notice = JSON.parse(result.stdout).update;
    if (kind) {
      expect(notice).toMatchObject({ kind: 'skill', current: CURRENT, latest: null, skill: { kind, version: stamp } });
      expect(notice.skill.command).toEqual(kind === 'skill-older'
        ? { global: 'orcacompass install --global --yes --skill-only', project: 'orcacompass install --yes --skill-only' }
        : { global: 'orcacompass update --global --yes', project: 'orcacompass update --yes' });
    } else expect(notice).toBeUndefined();
    expect(m.lookups).toBe(1);
    expect(m.spawned).toEqual([]);
  });

  it('claims release and Skill notices together and throttles the pair across text and JSON', async () => {
    const m = prepare('notify, newer known');
    const args = ['route', '--tier', 'daily', '--skill', '0.2.6'];
    const preview = JSON.parse((await run([...args, '--json', '--dry-run'], m.deps)).stdout).update;
    expect(preview).toMatchObject({ kind: 'available', latest: '9.9.9', skill: { kind: 'skill-older' } });
    const text = (await run(args, m.deps)).stderr.filter(line => line.startsWith('update:'));
    expect(text).toHaveLength(1);
    expect(text[0]).toContain(preview.message);
    expect(text[0]).toContain(preview.skill.command.project);
    expect(JSON.parse((await run([...args, '--json'], m.deps)).stdout).update).toBeUndefined();
    const other = [...args.slice(0, -1), '0.2.5', '--json'];
    expect(JSON.parse((await run(other, m.deps)).stdout).update.skill.version).toBe('0.2.5');
    m.deps.update!.clock = () => NOW + 7 * 24 * HOUR;
    expect(JSON.parse((await run([...args, '--json'], m.deps)).stdout).update).toEqual(preview);
    expect(JSON.parse((await run([...args, '--json'], prepare('off').deps)).stdout).update).toBeUndefined();
  });
  it('gives the same answers with the check off, on with nothing new, and on with a newer release known', async () => {
    const results: Record<Scenario, Record<string, Result>> = {} as never;
    for (const s of SCENARIOS) {
      const m = prepare(s);
      const effects = { ...autoEffects, node: vi.fn(autoEffects.node), sleep: vi.fn(autoEffects.sleep), download: vi.fn(autoEffects.download) };
      m.deps.update!.automatic = effects;
      results[s] = await workflow(m);
      expect(effects.node).not.toHaveBeenCalled();
      expect(effects.sleep).not.toHaveBeenCalled();
      expect(effects.download).not.toHaveBeenCalled();
      expect(m.lookups).toBe(s === 'off' || s === 'auto' ? 0 : 1);
      if (s === 'auto') expect(m.spawned[0]).toContain('--automatic');
      else expect(m.spawned).toEqual([]);
    }

    const base = results.off;
    expect(base.route.code).toBe(0);
    expect(JSON.parse(base.route.stdout).status).toBe('ok');
    expect(JSON.parse(base.verify.stdout).status).toBe('started');
    for (const s of SCENARIOS) {
      for (const command of Object.keys(base)) {
        const a = comparable(base[command]!), b = comparable(results[s][command]!);
        expect(b.code, `${s}: ${command} exit code`).toBe(a.code);
        expect(b.doc, `${s}: ${command} output`).toEqual(a.doc);
        // Text output adds the documented notice line on stderr, nothing else.
        const notice = (l: string) => command === 'text' && l.startsWith('update: ');
        expect(b.stderr.filter((l) => !notice(l)), `${s}: ${command} stderr`).toEqual(a.stderr);
      }
      // The fields a coordinator acts on, named one by one.
      const route = JSON.parse(results[s].route.stdout), baseRoute = JSON.parse(base.route.stdout);
      for (const field of ['status', 'route', 'launchArgs', 'quota', 'warnings', 'reasons', 'alternatives', 'effort']) {
        expect(route[field], `${s}: route ${field}`).toEqual(baseRoute[field]);
      }
      expect(Object.keys(route.reservation)).toEqual(Object.keys(baseRoute.reservation));
      expect(route.reservation.buckets).toEqual(baseRoute.reservation.buckets);
    }

    // Only the newer release adds the documented object, on JSON documents that carry it.
    for (const command of ['route', 'verify', 'release', 'setup']) {
      expect(JSON.parse(results.off[command]!.stdout)).not.toHaveProperty('update');
      expect(JSON.parse(results['notify, nothing new'][command]!.stdout)).not.toHaveProperty('update');
    }
    expect(JSON.parse(results['notify, newer known'].route.stdout).update.latest).toBe('9.9.9');
    // Shown once: the setup that followed the route gets none.
    expect(JSON.parse(results['notify, newer known'].setup.stdout)).not.toHaveProperty('update');
    expect(JSON.parse(results['notify, newer known'].verify.stdout)).not.toHaveProperty('update');
    expect(JSON.parse(results['notify, newer known'].release.stdout)).not.toHaveProperty('update');
  });
});

describe('failures of the update check never reach the command', () => {
  const route = ['route', '--tier', 'daily', '--json'];
  const status = ['status', '--json'];

  /** What the commands print with the check off, from a profile like the failing one. */
  async function baseline(args: string[], setup: () => void = () => {}): Promise<ReturnType<typeof comparable>> {
    freshHome();
    setup();
    return comparable(await run(args, machine({ env: { ORCACOMPASS_UPDATE: 'off' } }).deps));
  }

  const npmAnswers: [string, Runner][] = [
    ['npm is not found', async () => ({ code: null, stdout: '', stderr: '', error: 'spawn npm ENOENT' })],
    ['npm answers garbage', async () => ({ code: 0, stdout: '{"latest": [1, 2', stderr: '' })],
    ['npm answers an HTML page', async () => ({ code: 0, stdout: '<!DOCTYPE html><html><body>Proxy login</body></html>', stderr: '' })],
    ['npm never answers', () => new Promise(() => {})],
  ];

  const cases: [string, () => void, Partial<Parameters<typeof machine>[0]>][] = [
    ['the state file is missing', () => {}, {}],
    ['the state file is truncated', () => { mkdirSync(cache, { recursive: true }); writeFileSync(statePath(cache), '{"lastAttemptAt": 17'); }, {}],
    ['the state file is not JSON', () => { mkdirSync(cache, { recursive: true }); writeFileSync(statePath(cache), '\u0000\u0001 binary'); }, {}],
    ['the state file is a directory', () => mkdirSync(statePath(cache), { recursive: true }), {}],
    // A folder with something in it where update.json goes: the temp file is written, the rename over it fails.
    ['the state write fails', () => mkdirSync(join(statePath(cache), 'inner'), { recursive: true }), {}],
    ['the detached spawn throws', () => {}, { spawn: () => { throw new Error('EAGAIN'); } }],
    ['the detached spawn fails', () => {}, { spawn: () => false }],
    ['the locks are held by another process', () => {
      mkdirSync(cache, { recursive: true });
      for (const lock of ['update.lock', 'update.json.lock']) writeFileSync(join(cache, lock), JSON.stringify({ pid: 1, host: hostname(), token: 'other', at: NOW }));
    }, { alive: () => true }],
    ...npmAnswers.map(([what, npm]): [string, () => void, Partial<Parameters<typeof machine>[0]>] => [what, () => {}, { npm }]),
  ];

  it.each(cases)('route and status answer as without the check when %s', async (_what, setup, update) => {
    for (const args of [route, status]) {
      const before = await baseline(args, setup);
      freshHome();
      setup();
      const m = machine(update);
      let result!: Result;
      await expect((async () => { result = await run(args, m.deps); })()).resolves.toBeUndefined();
      const after = comparable(result);
      expect(after.code).toBe(before.code);
      expect(after.doc).toEqual(before.doc);
      expect(after.stderr).toEqual(before.stderr);
      expect(stdout).toHaveLength(1);
    }
  });

  it.each(npmAnswers.filter(([what]) => what !== 'npm never answers'))('the background process exits 0 and records the failure when %s', async (what, npm) => {
    const m = machine({ npm });
    expect(await run(backgroundArgs(), m.deps)).toEqual({ code: 0, stdout: '', stderr: [] });
    const state = JSON.parse(readFileSync(statePath(cache), 'utf8'));
    expect(state.lastError).toMatchObject({ at: NOW, message: expect.any(String), seq: 1 });
    expect(state).not.toHaveProperty('latest');
    // And the next command routes as before.
    expect((await run(route, m.deps)).code, what).toBe(0);
  });

  it('a route that fails still prints nothing and exits 1 for its own reason when the cache folder cannot be written', async () => {
    // The cache folder is a file: neither the ledger nor the update state can be written.
    const blocked = () => writeFileSync(join(home, 'cache'), 'not a folder');
    const before = await baseline(route, blocked);
    expect(before.code).toBe(1);
    expect(before.doc).toBe('');
    freshHome();
    blocked();
    writeFileSync(configPath(), JSON.stringify({ update: { mode: 'notify' } }));
    const m = machine();
    const after = comparable(await run(route, m.deps));
    expect(after).toEqual(before);
    expect(after.stderr.join('\n')).toMatch(/^error: quota could not be reserved/);
    expect(after.stderr.join('\n')).not.toMatch(/update/i);
    expect(m.spawned).toEqual([]);
  });

  it('a route that fails on its ledger shows and uses no notice', async () => {
    freshHome();
    mkdirSync(join(cache, 'reservations.json'), { recursive: true });
    writeFileSync(statePath(cache), JSON.stringify({ lastAttemptAt: NOW, lastCheckAt: NOW, latest: '9.9.9' }));
    const m = machine();
    const r = await run(route, m.deps);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr.join('\n')).toMatch(/^error: quota could not be reserved/);
    expect(JSON.parse(readFileSync(statePath(cache), 'utf8'))).not.toHaveProperty('notified');
  });
});

describe('the reservation ledger is untouched by the update check', () => {
  const ledgerFiles = () => Object.fromEntries(readdirSync(cache).filter((f) => f.startsWith('reservations')).map((f) => [f, readFileSync(join(cache, f), 'utf8')]));

  it('after a background check, update --check and update-mode, the ledger is byte for byte the same and its reservation still works', async () => {
    const m = machine();
    const routed = await run(['route', '--tier', 'daily', '--json'], m.deps);
    expect(routed.code).toBe(0);
    const id = JSON.parse(routed.stdout).reservation.id as string;
    const before = ledgerFiles();
    expect(Object.keys(before)).toContain('reservations.json');

    expect((await run(backgroundArgs(), m.deps)).code).toBe(0);
    expect((await run(['update', '--check', '--json'], m.deps)).code).toBe(0);
    expect((await run(['update-mode', 'off'], m.deps)).code).toBe(0);
    expect((await run(['update-mode', 'notify', '--json'], { ...m.deps, now: NOW + 48 * HOUR })).code).toBe(0);
    expect(m.lookups).toBe(3);
    expect(ledgerFiles()).toEqual(before);

    const verified = await run(['verify', '--dispatch', 'ctx_1', '--reservation', id, '--json'], m.deps);
    expect(JSON.parse(verified.stdout).reservation).toEqual({ id, state: 'running' });
    const released = await run(['release', '--reservation', id, '--json'], m.deps);
    expect(JSON.parse(released.stdout).reservation).toMatchObject({ id, state: 'completed' });
  });
});

describe('the command does not wait for the check', () => {
  it('returns while the lookup it started never answers', async () => {
    let lookupStarted = false;
    let background: Promise<number> | undefined;
    const never: Runner = () => {
      lookupStarted = true;
      return new Promise(() => {});
    };
    const m = machine({ npm: never });
    // The spawner runs the background command in this process, as the detached child would, and returns at
    // once without waiting for it: what the real spawner does with a detached, unreferenced process.
    const spawn = vi.fn<Detach>((_cmd, args) => {
      background = main(args.slice(1), { out: () => {}, err: () => {} }, m.deps);
      return true;
    });
    m.deps = { ...m.deps, update: { ...m.deps.update, spawn } };
    const started = Date.now();
    const r = await run(['route', '--tier', 'daily', '--json'], m.deps);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).status).toBe('ok');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(spawn).toHaveBeenCalledOnce();
    // The spawner's result is a plain boolean: nothing was handed back to wait on.
    expect(spawn.mock.results[0]).toEqual({ type: 'return', value: true });
    expect(lookupStarted).toBe(true);
    const settled = await Promise.race([background!.then(() => 'settled'), new Promise((resolve) => setTimeout(() => resolve('pending'), 50))]);
    expect(settled).toBe('pending');
  });
});

describe('concurrent commands', () => {
  it('each route gets its answer and its reservation, and at most one lookup starts', async () => {
    const m = machine({
      npm: async () => {
        m.lookups++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { code: 0, stdout: '"9.9.9"', stderr: '' };
      },
    });
    const backgrounds: Promise<number>[] = [];
    m.deps = {
      ...m.deps,
      run: async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 35));
        return orca(...args);
      },
      update: {
        ...m.deps.update,
        spawn: (_cmd, args) => {
          m.spawned.push(args);
          backgrounds.push(main(args.slice(1), { out: () => {}, err: () => {} }, m.deps));
          return true;
        },
      },
    };
    const ios = Array.from({ length: 6 }, () => ({ out: [] as string[], err: [] as string[] }));
    const codes = await Promise.all(ios.map((o) => main(['route', '--tier', 'daily', '--json'], { out: (s) => o.out.push(s), err: (s) => o.err.push(s) }, m.deps)));
    await Promise.all(backgrounds);
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
    const ids = ios.map((o) => {
      expect(o.out).toHaveLength(1);
      const d = JSON.parse(o.out[0]!);
      expect(d.status).toBe('ok');
      return d.reservation.id as string;
    });
    expect(new Set(ids).size).toBe(6);
    const ledger = JSON.parse(readFileSync(join(cache, 'reservations.json'), 'utf8'));
    expect(ledger.reservations.map((r: { id: string }) => r.id).sort()).toEqual([...ids].sort());
    // All six found the check due; exactly one took update.lock and ran the lookup in-process.
    expect(m.spawned).toEqual([]);
    expect(m.lookups).toBe(1);
  });

  it('processes that all found the check due run one lookup between them', async () => {
    mkdirSync(cache, { recursive: true });
    let lookups = 0;
    const slow: Runner = async () => {
      lookups++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { code: 0, stdout: '"9.9.9"', stderr: '' };
    };
    // As if several processes were started for the same attempt.
    const attempt = claimAttempt(cache, 24, () => NOW)!;
    await Promise.all([1, 2, 3, 4].map((i) => backgroundCheck(cache, attempt, slow, () => NOW + i)));
    // One more started after the answer was recorded.
    expect(await backgroundCheck(cache, attempt, slow, () => NOW + 100)).toBe('answered');
    expect(lookups).toBe(1);
    expect(existsSync(join(cache, 'update.lock'))).toBe(false);
    expect(existsSync(join(cache, 'update.json.lock'))).toBe(false);
  });
});
