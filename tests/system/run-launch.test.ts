import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

import { runCommand, runInteractive, spawnDetached } from '../../src/system/run.js';

const child = () => Object.assign(new EventEmitter(), {
  pid: 4242,
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  kill: vi.fn(),
});

// Launch options are what keep a console hidden, so they are checked on every CI platform.
describe('Windows launch options', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

  beforeEach(() => {
    spawn.mockReset();
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    delete process.env.OC_PARENT;
  });

  it('hides the console of a background command', async () => {
    const c = child();
    spawn.mockReturnValue(c);
    const run = runCommand('orca', ['account', 'list', '--json']);
    c.emit('close', 0);
    await run;
    expect(spawn).toHaveBeenCalledOnce();
    const [line, options] = spawn.mock.calls[0];
    expect(line).toBe('orca account list --json');
    expect(options).toMatchObject({ shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  });

  it('hides taskkill and keeps child and taskkill ref\'d when a background command times out', async () => {
    const c = Object.assign(child(), { unref: vi.fn() });
    const k = Object.assign(child(), { unref: vi.fn() });
    spawn.mockReturnValueOnce(c).mockReturnValueOnce(k);
    const r = await runCommand('agy', ['models'], { timeoutMs: 1 });
    expect(r.error).toMatch(/timed out/);
    expect(spawn.mock.calls[1][0]).toBe('taskkill');
    expect(spawn.mock.calls[1][1]).toEqual(['/T', '/F', '/PID', '4242']);
    expect(spawn.mock.calls[1][2]).toMatchObject({ windowsHide: true, stdio: 'ignore' });
    expect(c.unref).not.toHaveBeenCalled();
    expect(k.unref).not.toHaveBeenCalled();
  });

  it('issues a best-effort kill and unrefs child and taskkill without waiting on abort so exit stays immediate', async () => {
    const c = Object.assign(child(), { unref: vi.fn() });
    const k = Object.assign(child(), { unref: vi.fn() });
    spawn.mockReturnValueOnce(c).mockReturnValueOnce(k);
    const ac = new AbortController();
    const run = runCommand('npm', ['view', 'orcacompass'], { timeoutMs: 20_000, signal: ac.signal });
    ac.abort();
    const r = await run;
    expect(r).toEqual({ code: null, stdout: '', stderr: '', error: 'aborted' });
    expect(spawn.mock.calls[1][0]).toBe('taskkill');
    expect(c.unref).toHaveBeenCalledOnce();
    expect(k.unref).toHaveBeenCalledOnce();
  });

  it('adds extra environment variables to the inherited environment', async () => {
    process.env.OC_PARENT = 'kept';
    const c = child();
    spawn.mockReturnValue(c);
    const run = runCommand('agy', ['models'], { env: { OC_EXTRA: '1' } });
    c.emit('close', 0);
    await run;
    expect(spawn.mock.calls[0][1].env).toMatchObject({ OC_PARENT: 'kept', OC_EXTRA: '1' });
  });

  it('leaves interactive commands attached to the terminal', async () => {
    const c = child();
    spawn.mockReturnValue(c);
    const run = runInteractive('npx', ['skills', 'add']);
    c.emit('close', 0);
    await run;
    const [line, options] = spawn.mock.calls[0];
    expect(line).toBe('npx skills add');
    expect(options).toMatchObject({ shell: true, stdio: 'inherit' });
    expect(options.windowsHide).toBeUndefined();
  });
});

describe('spawnDetached', () => {
  beforeEach(() => spawn.mockReset());

  it('starts a detached, windowless, unreferenced process with its output discarded in the given folder', () => {
    const c = Object.assign(new EventEmitter(), { unref: vi.fn() });
    spawn.mockReturnValue(c);
    expect(spawnDetached('/usr/bin/node', ['/pkg/dist/cli.js', '__update-check', '--attempt', '1'], { cwd: '/cache' })).toBe(true);
    const [cmd, args, options] = spawn.mock.calls[0];
    expect(cmd).toBe('/usr/bin/node');
    expect(args).toEqual(['/pkg/dist/cli.js', '__update-check', '--attempt', '1']);
    expect(options).toMatchObject({ cwd: '/cache', detached: true, stdio: 'ignore', windowsHide: true });
    expect(options.shell).toBeUndefined();
    expect(c.unref).toHaveBeenCalledOnce();
    // A start failure arrives later as an event and is swallowed.
    expect(() => c.emit('error', new Error('spawn ENOENT'))).not.toThrow();
  });

  it('can start the automatic installer with exactly the sanitized environment', () => {
    spawn.mockReturnValue(Object.assign(new EventEmitter(), { unref: vi.fn() }));
    expect(spawnDetached('node', [], { cwd: '/cache', env: { HOME: '/profile' }, inheritEnv: false })).toBe(true);
    expect(spawn.mock.calls[0][2].env).toEqual({ HOME: '/profile' });
  });

  it('reports a process that could not be started instead of throwing', () => {
    spawn.mockReturnValue({
      on: () => {
        throw new Error('EAGAIN');
      },
    });
    expect(spawnDetached('node', [], { cwd: '/cache' })).toBe(false);
  });
});
