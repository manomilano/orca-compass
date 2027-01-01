import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type MainDeps } from '../src/cli.js';
import { configPath } from '../src/paths.js';
import { HISTORY_FILE, HISTORY_LOCK_FILE } from '../src/routing/history.js';
import type { Runner } from '../src/system/run.js';
import { fakeDeps, NOW, orcaFixture, runner } from './helpers/fakes.js';

const DAY = 86_400_000;
let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const out = () => stdout.join('\n');
const err = () => stderr.join('\n');
const savedHome = process.env.ORCACOMPASS_HOME;
let home: string;
let ambientHome: string;

const cache = () => join(home, 'cache');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'oc-history-cli-'));
  ambientHome = mkdtempSync(join(tmpdir(), 'oc-history-ambient-'));
  process.env.ORCACOMPASS_HOME = home;
  mkdirSync(join(ambientHome, '.grok'));
  writeFileSync(join(ambientHome, '.grok', 'models_cache.json'), JSON.stringify({ models: {} }));
  vi.stubEnv('HOME', ambientHome);
  vi.stubEnv('USERPROFILE', ambientHome);
  stdout = [];
  stderr = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(ambientHome, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.ORCACOMPASS_HOME;
  else process.env.ORCACOMPASS_HOME = savedHome;
});

function verifyDeps(verdictKind: 'started' | 'reported' | 'rejected' | 'unknown', agent = 'cursor', model = 'claude-sonnet-5-5-medium', now = NOW + 60_000): MainDeps {
  let elapsed = 0;
  const orca: Runner = async (cmd, args, opts) => {
    if (args[0] !== 'orchestration') return runner(cmd, args, opts);
    if (args[1] === 'worker-show') {
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({ ok: true, result: { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch: { requested: { agent, model }, effective: { agent, model } } } } } }),
      };
    }
    if (verdictKind === 'reported') {
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({ ok: true, result: { projection: { stage: { activity: 'done' }, outcome: 'succeeded', liveness: { verdict: 'exited' } }, terminal: { tail: ['=== TASK ===', 'done'] } } }),
      };
    }
    if (verdictKind === 'rejected') {
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          ok: true, stderr: '',
          result: {
            projection: { stage: { activity: 'done', detail: 'input_accepted' }, outcome: 'in_progress', liveness: { verdict: 'live' } },
            terminal: { tail: ['=== TASK ===', `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.`] },
          },
        }),
      };
    }
    return {
      code: 0, stderr: '',
      stdout: JSON.stringify({ ok: true, result: { projection: { stage: { activity: 'working' }, outcome: 'in_progress', liveness: { verdict: 'live' } }, terminal: { tail: ['=== TASK ===', 'working'] } } }),
    };
  };
  return { ...fakeDeps, run: orca, sleep: async (ms) => { elapsed += ms; }, clock: () => now + elapsed, now };
}

describe('history CLI', () => {
  it('is off by default, creates no files on read, and records nothing on route', async () => {
    expect(await main(['history', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out())).toEqual({
      enabled: false,
      enabledAt: null,
      retention: { maxRecords: 50, maxDays: 30 },
      total: 0,
      truncated: false,
      records: [],
    });
    expect(existsSync(join(cache(), HISTORY_FILE))).toBe(false);
    expect(existsSync(configPath())).toBe(false);

    stdout = [];
    expect(await main(['history'], io, fakeDeps)).toBe(0);
    expect(out()).toContain('history: off');
    expect(out()).toContain('no recorded decisions');

    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out()).status).toBe('ok');
    expect(existsSync(join(cache(), HISTORY_FILE))).toBe(false);
  });

  it('enable, record live routes (ok, decide, none), skip dry-run, and disable while keeping records', async () => {
    expect(await main(['history', 'enable', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out())).toEqual({
      configPath: configPath(),
      enabled: true,
      enabledAt: NOW,
      retention: { maxRecords: 50, maxDays: 30 },
    });
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ history: { enabled: true } });

    // Calling enable again preserves the original enabledAt timestamp.
    stdout = [];
    expect(await main(['history', 'enable', '--json'], io, { ...fakeDeps, now: NOW + 500 })).toBe(0);
    expect(JSON.parse(out()).enabledAt).toBe(NOW);

    // Dry run is never recorded.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--dry-run', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out()).status).toBe('ok');
    stdout = [];
    expect(await main(['history', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out()).records).toHaveLength(0);

    // 1) ok (automatic)
    stdout = [];
    expect(await main(['route', '--need', 'coding=mid,agentic=low,reasoning=low', '--demand', 'mid', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    const okDec = JSON.parse(out());
    expect(okDec.status).toBe('ok');

    // 2) ok (explicit --use)
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--use', 'codex/gpt-6.1-terra', '--json'], io, { ...fakeDeps, now: NOW + 2_000 })).toBe(0);
    expect(JSON.parse(out()).status).toBe('ok');

    // 3) none (impossible agent)
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'grok', '--json'], io, { ...fakeDeps, now: NOW + 3_000 })).toBe(0);
    expect(JSON.parse(out()).status).toBe('none');

    // 4) decide (high-risk claude only, newer snapshot timestamp so it supersedes the stored snapshot)
    const exhaustedOrca = JSON.parse(orcaFixture);
    exhaustedOrca.result.rateLimits.claude.weekly.usedPercent = 95;
    exhaustedOrca.result.rateLimits.claude.updatedAt = NOW + 4_000;
    const tightDeps: MainDeps = {
      ...fakeDeps,
      now: NOW + 4_000,
      run: async (cmd, args, opts) => args[0] === 'account'
        ? { code: 0, stdout: JSON.stringify(exhaustedOrca), stderr: '' }
        : runner(cmd, args, opts),
    };
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'claude', '--json'], io, tightDeps)).toBe(0);
    expect(JSON.parse(out()).status).toBe('decide');

    // Verify newest-first listing, filters, and --limit truncation.
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    const full = JSON.parse(out());
    expect(full).toMatchObject({ enabled: true, enabledAt: NOW, total: 4, truncated: false });
    expect(full.records.map((r: { result: { status: string; selection: string | null } }) => [r.result.status, r.result.selection])).toEqual([
      ['decide', null],
      ['none', null],
      ['ok', 'use'],
      ['ok', 'automatic'],
    ]);

    stdout = [];
    expect(await main(['history', '--limit', '2', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ total: 4, truncated: true });
    expect(JSON.parse(out()).records).toHaveLength(2);

    stdout = [];
    expect(await main(['history', '--agent', 'codex', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out()).records).toHaveLength(1);
    expect(JSON.parse(out()).records[0].result.agent).toBe('codex');

    stdout = [];
    expect(await main(['history', '--since', new Date(NOW + 2_500).toISOString(), '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out()).records.map((r: { result: { status: string } }) => r.result.status)).toEqual(['decide', 'none']);

    // Readable text table.
    stdout = [];
    expect(await main(['history', '--limit', '2'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(out()).toContain('history: on since');
    expect(out()).toContain('showing 2 of 4 decisions');

    // Disable keeps previously recorded decisions and stops recording new ones.
    stdout = [];
    expect(await main(['history', 'disable', '--json'], io, { ...fakeDeps, now: NOW + 6_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, enabledAt: null });
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({});

    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 7_000 })).toBe(0);
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 8_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, enabledAt: null, total: 4 });
  });

  it('self-cleans expired records on read even when recording is disabled', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(await main(['history', 'disable'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);

    // 31 days later, reading history prunes the expired record from disk.
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 31 * DAY })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, total: 0, records: [] });
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records).toEqual([]);
  });

  it('clear and clear --before remove the expected records and report counts', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + DAY })).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 2 * DAY })).toBe(0);

    stdout = [];
    const cutoff = new Date(NOW + DAY).toISOString();
    expect(await main(['history', 'clear', '--before', cutoff, '--json'], io, { ...fakeDeps, now: NOW + 2 * DAY })).toBe(0);
    expect(JSON.parse(out())).toEqual({ removed: 1, remaining: 2, before: NOW + DAY });

    stdout = [];
    expect(await main(['history', 'clear'], io, { ...fakeDeps, now: NOW + 2 * DAY })).toBe(0);
    expect(out()).toBe('removed 2 recorded decisions');
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records).toEqual([]);
  });

  it('a failing history write warns and never fails the route', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    // Hold the history lock with this live process so the write times out quickly.
    mkdirSync(cache(), { recursive: true });
    writeFileSync(join(cache(), HISTORY_LOCK_FILE), JSON.stringify({ pid: process.pid, host: hostname(), token: 'stuck', at: Date.now() }));

    stdout = [];
    stderr = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, history: { waitMs: 40 } })).toBe(0);
    const d = JSON.parse(out());
    expect(d.status).toBe('ok');
    expect(d.route).toBeDefined();
    expect(d.warnings.some((w: string) => w.includes('the decision history could not be recorded'))).toBe(true);
  });

  it('verify and release update only their own reservation record and preserve immutable decision fields', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);

    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    const first = JSON.parse(out());
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    const second = JSON.parse(out());

    const beforeSecond = JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records[1];

    // Verify first reservation as started -> confirmed; then release as completed.
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_first', '--reservation', first.reservation.id, '--json'], io, verifyDeps('started', first.route.agent, first.route.model, NOW + 60_000))).toBe(0);
    expect(JSON.parse(out()).status).toBe('started');

    stdout = [];
    expect(await main(['release', '--dispatch', 'ctx_first', '--outcome', 'completed', '--json'], io, { ...fakeDeps, now: NOW + 120_000 })).toBe(0);

    // Verify second reservation with --wait 0 -> unknown (binds dispatch, leaves launch unknown), then refused.
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_second', '--reservation', second.reservation.id, '--wait', '0', '--json'], io, verifyDeps('unknown', second.route.agent, second.route.model, NOW + 130_000))).toBe(0);
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 131_000 })).toBe(0);
    let hist = JSON.parse(out()).records;
    expect(hist.find((r: { reservationId: string }) => r.reservationId === second.reservation.id)).toMatchObject({
      dispatchId: 'ctx_second', launch: 'unknown', outcome: null, endedAt: null,
    });

    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_second', '--reservation', second.reservation.id, '--json'], io, verifyDeps('rejected', second.route.agent, second.route.model, NOW + 140_000))).toBe(0);
    expect(JSON.parse(out()).status).toBe('rejected');

    // A third route verified as already reported -> confirmed.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'codex', '--json'], io, { ...fakeDeps, now: NOW + 145_000 })).toBe(0);
    const third = JSON.parse(out());
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_third', '--reservation', third.reservation.id, '--json'], io, verifyDeps('reported', third.route.agent, third.route.model, NOW + 146_000))).toBe(0);
    expect(JSON.parse(out()).status).toBe('reported');

    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 150_000 })).toBe(0);
    hist = JSON.parse(out()).records;
    const recFirst = hist.find((r: { reservationId: string }) => r.reservationId === first.reservation.id);
    const recSecond = hist.find((r: { reservationId: string }) => r.reservationId === second.reservation.id);
    const recThird = hist.find((r: { reservationId: string }) => r.reservationId === third.reservation.id);

    expect(recFirst).toMatchObject({
      reservationId: first.reservation.id,
      dispatchId: 'ctx_first',
      launch: 'confirmed',
      outcome: 'completed',
      endedAt: NOW + 120_000,
    });
    expect(recSecond).toMatchObject({
      reservationId: second.reservation.id,
      dispatchId: 'ctx_second',
      launch: 'refused',
      outcome: null,
      endedAt: null,
      // Immutable decision fields stayed untouched.
      request: beforeSecond.request,
      result: beforeSecond.result,
      quota: beforeSecond.quota,
    });
    expect(recThird).toMatchObject({
      reservationId: third.reservation.id,
      dispatchId: 'ctx_third',
      launch: 'confirmed',
      outcome: null,
      endedAt: null,
    });
  });

  it('records preferred selection mode and enforces maxRecords on disk', async () => {
    writeFileSync(configPath(), JSON.stringify({
      pins: { daily: { agent: 'codex', model: 'gpt-6.1-terra' } },
      history: { enabled: true, maxRecords: 2, maxDays: 30 },
    }));
    for (let i = 0; i < 3; i++) {
      stdout = [];
      expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + i * 1_000 })).toBe(0);
    }
    const onDisk = JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8'));
    expect(onDisk.records).toHaveLength(2);
    expect(onDisk.records.map((r: { at: number; result: { selection: string } }) => [r.at, r.result.selection])).toEqual([
      [NOW + 1_000, 'preferred'],
      [NOW + 2_000, 'preferred'],
    ]);
  });

  it('never leaks --tier-reason or absolute paths into history.json', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    const tierReason = 'Refactor payroll export in /Users/example/private-workspace';
    stdout = [];
    expect(await main([
      'route', '--tier', 'daily', '--tier-reason', tierReason, '--agent', '/Users/example/evil', '--json',
    ], io, fakeDeps)).toBe(0);
    // route --json still returns tierReason as today, while history.json never stores it.
    expect(JSON.parse(out()).tierReason).toBe(tierReason);

    const rawFile = readFileSync(join(cache(), HISTORY_FILE), 'utf8');
    expect(rawFile).not.toContain(tierReason);
    expect(rawFile).not.toContain('payroll export');
    expect(rawFile).not.toContain('/Users/example');
    expect(rawFile).not.toContain(home);
    expect(rawFile).not.toMatch(/[A-Za-z]:\\/);
  });

  it('validates flags, dates, actions, and config errors with matching exit codes', async () => {
    expect(await main(['history', 'bogus'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('unknown history action "bogus"');

    stderr = [];
    expect(await main(['history', '--limit', '0'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('--limit must be a positive integer');

    stderr = [];
    expect(await main(['history', '--since', '2026-02-30'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('not a valid calendar date');

    stderr = [];
    expect(await main(['history', '--before', '2026-10-28'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('--before only goes with "history clear"');

    stderr = [];
    expect(await main(['history', '--agent', 'not-an-agent'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('unknown agent');

    stderr = [];
    expect(await main(['history', 'enable', '--limit', '5'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('use "history enable"');

    writeFileSync(configPath(), '{"history":{"maxRecords":0}}');
    stderr = [];
    expect(await main(['history'], io, fakeDeps)).toBe(2);
    expect(err()).toContain('config error:');

    stdout = [];
    expect(await main(['--help'], io, fakeDeps)).toBe(0);
    expect(out()).toMatch(/^ {2}history \[--limit <n>\]/m);
    expect(out()).toMatch(/^ {2}history enable \| disable \[--json\]/m);
    expect(out()).toMatch(/^ {2}history clear \[--before <iso-date>\] \[--json\]/m);
  });
});
