import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type MainDeps } from '../src/cli.js';
import { configPath } from '../src/paths.js';
import type { Detach, Runner } from '../src/system/run.js';
import { statePath } from '../src/update.js';
import { fakeDeps, NOW } from './helpers/fakes.js';

// Each test here reproduces one review finding through the CLI, the way a user or an orchestrator meets it.

const CURRENT = '0.2.7';
const DAY = 24 * 3_600_000;

let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const savedHome = process.env.ORCACOMPASS_HOME;
let home: string;
let cache: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'oc-update-findings-'));
  process.env.ORCACOMPASS_HOME = home;
  cache = join(home, 'cache');
  const ambient = mkdtempSync(join(tmpdir(), 'oc-update-findings-home-'));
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

interface Spawned {
  cmd: string;
  args: string[];
  cwd: string;
}

/** The fake machine with update checks on: spawns are recorded, npm answers `latest` and counts its calls. */
function machine(opts: { latest?: string; clock?: () => number } = {}) {
  const spawned: Spawned[] = [];
  let lookups = 0;
  const spawn: Detach = (cmd, args, o) => (spawned.push({ cmd, args, cwd: o.cwd }), true);
  const npm: Runner = async () => {
    lookups++;
    return { code: 0, stdout: JSON.stringify(opts.latest ?? '0.2.9'), stderr: '' };
  };
  const deps: MainDeps = { ...fakeDeps, update: { env: {}, spawn, run: npm, version: CURRENT, ...(opts.clock ? { clock: opts.clock } : {}) } };
  return { deps, spawned, lookups: () => lookups };
}

const writeState = (s: object): void => {
  mkdirSync(cache, { recursive: true });
  writeFileSync(statePath(cache), JSON.stringify(s));
};
const readState = (): Record<string, unknown> => JSON.parse(readFileSync(statePath(cache), 'utf8')) as Record<string, unknown>;
const writeConfig = (c: object): void => writeFileSync(configPath(), JSON.stringify(c));
const json = (): Record<string, unknown> => JSON.parse(stdout.join('\n')) as Record<string, unknown>;
const leftovers = (): string[] => (existsSync(cache) ? readdirSync(cache).filter((f) => f !== 'update.json' && f.startsWith('update')) : []);

describe('F3: the cache folder is resolved once and passed to the background process', () => {
  // A folder on another Windows drive has no relative path, so there the test home moves into the
  // working directory's git-ignored tmp/ folder.
  let local: string | undefined;
  beforeEach(() => {
    if (!isAbsolute(relative(process.cwd(), home))) return;
    mkdirSync(join(process.cwd(), 'tmp'), { recursive: true });
    local = home = mkdtempSync(join(process.cwd(), 'tmp', 'oc-update-findings-'));
    process.env.ORCACOMPASS_HOME = home;
    cache = join(home, 'cache');
  });
  afterEach(() => {
    if (local) rmSync(local, { recursive: true, force: true });
    local = undefined;
  });

  it('passes an absolute cache folder, also used as the working directory, when ORCACOMPASS_HOME is relative', async () => {
    process.env.ORCACOMPASS_HOME = relative(process.cwd(), home);
    expect(isAbsolute(process.env.ORCACOMPASS_HOME)).toBe(false);
    const m = machine();
    expect(await main(['rejected', '--json'], io, m.deps)).toBe(0);
    expect(m.spawned).toHaveLength(1);
    const { args, cwd } = m.spawned[0]!;
    expect(cwd).toBe(resolve(home, 'cache'));
    const at = args.indexOf('--cache-dir');
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe(resolve(home, 'cache'));
    expect(isAbsolute(args[at + 1]!)).toBe(true);
  });

  it('refuses a relative or missing cache folder in the background process and creates nothing', async () => {
    const m = machine();
    const rel = relative(process.cwd(), join(home, 'elsewhere'));
    expect(isAbsolute(rel)).toBe(false);
    expect(await main(['__update-check', '--cache-dir', rel, '--attempt', 'ab12', '--seq', '1'], io, m.deps)).toBe(1);
    expect(await main(['__update-check', '--cache-dir', join(home, 'missing'), '--attempt', 'ab12', '--seq', '1'], io, m.deps)).toBe(1);
    expect(m.lookups()).toBe(0);
    expect(existsSync(join(home, 'elsewhere'))).toBe(false);
    expect(existsSync(join(home, 'missing'))).toBe(false);
    expect(existsSync(resolve(rel))).toBe(false);
  });
});

describe('F4: a warning about the update section never crashes a valid command', () => {
  it('keeps a command working with a deeply nested update.mode and warns with a short preview', async () => {
    const deep = `${'['.repeat(20_000)}"notify"${']'.repeat(20_000)}`;
    writeFileSync(configPath(), `{"update":{"mode":${deep},"checkIntervalHours":${'['.repeat(20_000)}1${']'.repeat(20_000)}}}`);
    const m = machine();
    expect(await main(['rejected', '--json'], io, m.deps)).toBe(0);
    const warnings = stderr.filter((l) => l.includes('update.'));
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    for (const w of warnings) expect(w.length).toBeLessThan(300);
    expect(stderr.join('\n')).not.toMatch(/call stack/i);
  });

  it('keeps a command working when update itself is a deeply nested array', async () => {
    writeFileSync(configPath(), `{"update":${'['.repeat(20_000)}${']'.repeat(20_000)}}`);
    expect(await main(['rejected', '--json'], io, machine().deps)).toBe(0);
    expect(stderr.join('\n')).not.toMatch(/call stack/i);
  });
});

describe('F5: update.json is read and written within bounds', () => {
  it('treats a state file over 64 KB as no state', async () => {
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000, padding: 'x'.repeat(70 * 1024) });
    expect(await main(['status', '--json'], io, machine().deps)).toBe(0);
    expect((json().update as { latest: unknown }).latest).toBeNull();
  });

  it('treats a state path that is not a regular file as no state', async () => {
    mkdirSync(statePath(cache), { recursive: true });
    expect(await main(['status', '--json'], io, machine().deps)).toBe(0);
    expect((json().update as { latest: unknown }).latest).toBeNull();
  });

  it('caps a stored error message', async () => {
    writeState({ lastError: { at: NOW - 1000, message: 'e'.repeat(10_000) } });
    expect(await main(['status', '--json'], io, machine().deps)).toBe(0);
    expect((json().update as { lastError: { message: string } }).lastError.message.length).toBeLessThanOrEqual(500);
  });

  it('removes its own temp file when the rename fails', async () => {
    // A non-empty directory in place of update.json: writing the temp file works, renaming over it does not.
    mkdirSync(join(statePath(cache), 'inner'), { recursive: true });
    const m = machine();
    await main(['update', '--check', '--json'], io, m.deps);
    expect(readdirSync(cache).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(leftovers().filter((f) => f !== 'update.json')).toEqual([]);
  });
});

describe('F6: no update advice when updates are off', () => {
  it('keeps the facts in status but leaves out message and command when the configured mode is off', async () => {
    writeConfig({ update: { mode: 'off' } });
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000, lastAttemptAt: NOW - 1000 });
    expect(await main(['status', '--json'], io, machine().deps)).toBe(0);
    const u = json().update as Record<string, unknown>;
    expect(u).toMatchObject({ mode: 'off', source: 'config', current: CURRENT, latest: '0.2.9', lastCheckAt: NOW - 1000, lastAttemptAt: NOW - 1000 });
    expect(u).not.toHaveProperty('message');
    expect(u).not.toHaveProperty('command');
  });

  it('leaves them out when the environment turns updates off', async () => {
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000 });
    const m = machine();
    expect(await main(['status', '--json'], io, { ...m.deps, update: { ...m.deps.update, env: { CI: 'true' } } })).toBe(0);
    const u = json().update as Record<string, unknown>;
    expect(u).toMatchObject({ mode: 'off', latest: '0.2.9' });
    expect(u).not.toHaveProperty('message');
    expect(u).not.toHaveProperty('command');
  });

  it('gives no advice in status text when updates are off', async () => {
    writeConfig({ update: { mode: 'off' } });
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000 });
    expect(await main(['status'], io, machine().deps)).toBe(0);
    const line = stdout.join('\n').split('\n').find((l) => l.startsWith('update:'))!;
    expect(line).toContain('0.2.9');
    expect(line).not.toContain('orcacompass update');
  });
});

describe('F7: the notice is claimed once, and only when shown', () => {
  it('does not use up the notice when the setup wizard is cancelled', async () => {
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000, lastAttemptAt: NOW - 1000 });
    const input = new PassThrough();
    const output = new PassThrough();
    input.end();
    const m = machine();
    expect(await main(['setup'], io, { ...m.deps, terminal: { input, output } })).toBe(1);
    expect(stderr.join('\n')).not.toContain('0.2.9 is available');
    expect(readState()).not.toHaveProperty('notified');
    // The next command still carries it.
    stdout = [];
    expect(await main(['setup', '--json'], io, m.deps)).toBe(0);
    expect(json().update).toMatchObject({ latest: '0.2.9' });
  });

  it('does not show the notice when the claim cannot be recorded', async () => {
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000, lastAttemptAt: NOW - 1000 });
    // Another live process holds the state lock: the claim cannot be recorded, so the notice is not shown.
    writeFileSync(join(cache, 'update.json.lock'), JSON.stringify({ pid: process.pid, host: (await import('node:os')).hostname(), token: 'other', at: Date.now() }));
    const m = machine();
    expect(await main(['setup', '--json'], io, m.deps)).toBe(0);
    expect(json()).not.toHaveProperty('update');
    expect(readState()).not.toHaveProperty('notified');
  });

  it('never uses up the notice on a dry run', async () => {
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000, lastAttemptAt: NOW - 1000 });
    const m = machine();
    expect(await main(['route', '--tier', 'daily', '--dry-run', '--json'], io, m.deps)).toBe(0);
    expect(json().update).toMatchObject({ latest: '0.2.9' });
    expect(readState()).not.toHaveProperty('notified');
  });
});

describe('F8: a clock set back does not hold notices back', () => {
  it('shows a notice whose recorded time is in the future', async () => {
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000, lastAttemptAt: NOW - 1000, notified: [{ version: '0.2.9', at: NOW + 30 * DAY }] });
    expect(await main(['setup', '--json'], io, machine().deps)).toBe(0);
    expect(json().update).toMatchObject({ latest: '0.2.9' });
  });
});

describe('F10: minor', () => {
  it('shows one clipped line of a stored npm error in status text', async () => {
    writeState({ lastAttemptAt: NOW - 1000, lastError: { at: NOW - 1000, message: `npm ERR! code E404\n${'detail '.repeat(400)}\nlast line` } });
    expect(await main(['status'], io, machine().deps)).toBe(0);
    const text = stdout.join('\n').split('\n');
    const line = text.find((l) => l.startsWith('update:'))!;
    expect(line).toContain('npm ERR! code E404');
    expect(line.length).toBeLessThan(400);
    expect(text.some((l) => l.startsWith('last line') || l.startsWith('detail'))).toBe(false);
  });

  it('does not repeat a notice within 7 days when latest moves 0.2.9 → 0.2.8 → 0.2.9', async () => {
    let now = NOW;
    const m = machine({ clock: () => now });
    writeState({ latest: '0.2.9', lastCheckAt: NOW, lastAttemptAt: NOW });
    expect(await main(['setup', '--json'], io, m.deps)).toBe(0);
    expect(json().update).toMatchObject({ latest: '0.2.9' });
    now += DAY;
    writeState({ ...readState(), latest: '0.2.8' });
    stdout = [];
    expect(await main(['setup', '--json'], io, m.deps)).toBe(0);
    expect(json().update).toMatchObject({ latest: '0.2.8' });
    now += DAY;
    writeState({ ...readState(), latest: '0.2.9' });
    stdout = [];
    expect(await main(['setup', '--json'], io, m.deps)).toBe(0);
    expect(json()).not.toHaveProperty('update');
  });

  it('reports the notified versions and times in status --json', async () => {
    writeState({ latest: '0.2.9', lastCheckAt: NOW - 1000, lastAttemptAt: NOW - 1000 });
    const m = machine();
    expect(await main(['setup', '--json'], io, m.deps)).toBe(0);
    stdout = [];
    expect(await main(['status', '--json'], io, m.deps)).toBe(0);
    expect((json().update as { notified: unknown }).notified).toEqual([{ version: '0.2.9', at: NOW }]);
  });
});
