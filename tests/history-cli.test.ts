import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type MainDeps } from '../src/cli.js';
import { configPath } from '../src/paths.js';
import { HISTORY_FILE, HISTORY_LOCK_FILE } from '../src/routing/history.js';
import { LEDGER_FILE } from '../src/routing/reservations.js';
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

function verifyDeps(
  verdictKind: 'started' | 'reported' | 'rejected' | 'failed' | 'stalled' | 'unknown',
  agent = 'cursor',
  model = 'claude-sonnet-5-5-medium',
  now = NOW + 60_000,
): MainDeps {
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
          ok: true,
          result: {
            projection: { stage: { activity: 'done', detail: 'input_accepted' }, outcome: 'in_progress', liveness: { verdict: 'live' } },
            terminal: { tail: ['=== TASK ===', `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.`] },
          },
        }),
      };
    }
    if (verdictKind === 'failed') {
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            projection: { stage: { activity: 'done', detail: 'exited_early' }, outcome: 'failed', liveness: { verdict: 'exited' } },
            terminal: { tail: ['=== TASK ===', 'fatal crash'] },
          },
        }),
      };
    }
    if (verdictKind === 'stalled') {
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          ok: true,
          result: {
            projection: { stage: { activity: 'done' }, outcome: 'in_progress', liveness: { verdict: 'live' } },
            terminal: { tail: ['=== TASK ===', 'waiting for user'] },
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
  it('is on by default (7 days, 50 records), creates no files on read, records live routes, and can be disabled', async () => {
    expect(await main(['history', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out())).toEqual({
      enabled: true,
      enabledAt: null,
      retention: { maxRecords: 50, maxDays: 7 },
      total: 0,
      truncated: false,
      records: [],
    });
    expect(existsSync(join(cache(), HISTORY_FILE))).toBe(false);
    expect(existsSync(configPath())).toBe(false);

    stdout = [];
    expect(await main(['history'], io, fakeDeps)).toBe(0);
    expect(out()).toContain('history: on');
    expect(out()).toContain('7 days');
    expect(out()).toContain('no recorded decisions');

    // Dry run is never recorded even when enabled by default.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--dry-run', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out()).status).toBe('ok');
    expect(existsSync(join(cache(), HISTORY_FILE))).toBe(false);

    // Live route records automatically by default.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out()).status).toBe('ok');
    expect(existsSync(join(cache(), HISTORY_FILE))).toBe(true);

    // Disable writes enabled: false to config, keeps earlier records, and stops future recording.
    stdout = [];
    expect(await main(['history', 'disable', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    expect(JSON.parse(out())).toEqual({
      configPath: configPath(),
      enabled: false,
      enabledAt: null,
      retention: { maxRecords: 50, maxDays: 7 },
    });
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ history: { enabled: false } });

    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 2_000 })).toBe(0);
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 3_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, enabledAt: null, total: 1 });
  });

  it('enable, record live routes (ok, decide, none), skip dry-run, and disable while keeping records', async () => {
    expect(await main(['history', 'enable', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out())).toEqual({
      configPath: configPath(),
      enabled: true,
      enabledAt: NOW,
      retention: { maxRecords: 50, maxDays: 7 },
    });
    // Enabling returns to the default, removing history.enabled from config.json.
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({});

    // Calling enable again while already enabled preserves enabledAt.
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

    // 1) ok (automatic) with both demand and effort shown in table
    stdout = [];
    expect(await main(['route', '--need', 'coding=mid,agentic=low,reasoning=low', '--demand', 'mid', '--effort', 'high', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    expect(JSON.parse(out()).status).toBe('ok');

    // 2) ok (explicit --use)
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--use', 'codex/gpt-6.1-terra', '--json'], io, { ...fakeDeps, now: NOW + 2_000 })).toBe(0);
    expect(JSON.parse(out()).status).toBe('ok');

    // 3) none (unavailable agent)
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'grok', '--json'], io, { ...fakeDeps, now: NOW + 3_000 })).toBe(0);
    expect(JSON.parse(out()).status).toBe('none');

    // 4) decide (high-risk claude only, newer snapshot timestamp)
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

    // Timezone offset & fractional seconds in --since.
    stdout = [];
    const offsetDate = new Date(NOW + 2_500 + 2 * 3_600_000).toISOString().replace('Z', '+02:00');
    expect(await main(['history', '--since', offsetDate, '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out()).records.map((r: { result: { status: string } }) => r.result.status)).toEqual(['decide', 'none']);

    // Readable text table shows both demand and effort.
    stdout = [];
    expect(await main(['history'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(out()).toContain('history: on since');
    expect(out()).toContain('(mid, effort=high)');

    // Disable keeps previously recorded decisions and stops recording new ones.
    stdout = [];
    expect(await main(['history', 'disable', '--json'], io, { ...fakeDeps, now: NOW + 6_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, enabledAt: null });
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ history: { enabled: false } });

    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 7_000 })).toBe(0);
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 8_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, enabledAt: null, total: 4 });
  });

  it('resets enabledAt when history enable runs after a hand-edited disable in config.json', async () => {
    expect(await main(['history', 'enable', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(JSON.parse(out()).enabledAt).toBe(NOW);
    // Simulate hand-editing config.json to disable without running `history disable`.
    writeFileSync(configPath(), JSON.stringify({ history: { enabled: false } }));
    stdout = [];
    expect(await main(['history', 'enable', '--json'], io, { ...fakeDeps, now: NOW + 10_000 })).toBe(0);
    expect(JSON.parse(out()).enabledAt).toBe(NOW + 10_000);
  });

  it('self-cleans expired records on read even when recording is disabled', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(await main(['history', 'disable'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);

    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 8 * DAY })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, total: 0, records: [] });
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records).toEqual([]);
  });

  it('clear and clear --before remove matching and expired records and report counts accurately', async () => {
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + DAY })).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 2 * DAY })).toBe(0);

    stdout = [];
    const cutoff = new Date(NOW + DAY).toISOString();
    expect(await main(['history', 'clear', '--before', cutoff, '--json'], io, { ...fakeDeps, now: NOW + 2 * DAY })).toBe(0);
    expect(JSON.parse(out())).toEqual({ removed: 1, remaining: 2, before: NOW + DAY });

    // When retention also drops records past maxDays, text output attributes both criteria.
    stdout = [];
    expect(await main(['history', 'clear', '--before', new Date(NOW - 5 * DAY).toISOString()], io, { ...fakeDeps, now: NOW + 8.5 * DAY })).toBe(0);
    expect(out()).toContain('0 before');
    expect(out()).toContain('1 by retention');

    stdout = [];
    expect(await main(['history', 'clear'], io, { ...fakeDeps, now: NOW + 8.5 * DAY })).toBe(0);
    expect(out()).toBe('removed 1 recorded decision');
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records).toEqual([]);
  });

  it('handles lock contention across route, history list, history enable, and history clear', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    mkdirSync(cache(), { recursive: true });
    writeFileSync(join(cache(), HISTORY_LOCK_FILE), JSON.stringify({ pid: process.pid, host: hostname(), token: 'stuck', at: Date.now() }));

    // route succeeds with a warning.
    stdout = [];
    stderr = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, history: { waitMs: 40 } })).toBe(0);
    const d = JSON.parse(out());
    expect(d.status).toBe('ok');
    expect(d.warnings.some((w: string) => w.includes('the decision history could not be recorded'))).toBe(true);

    // history list still succeeds when locked (warns when pruning needed).
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 35 * DAY, history: { waitMs: 40 } })).toBe(0);
    const listed = JSON.parse(out());
    expect(listed.records).toEqual([]);
    expect(listed.warning).toContain('could not be pruned');

    // history enable warns on stderr without failing the config write.
    stdout = [];
    stderr = [];
    expect(await main(['history', 'enable', '--json'], io, { ...fakeDeps, history: { waitMs: 40 } })).toBe(0);
    expect(err()).toContain('warning: the decision history could not be updated');

    // history clear exits 1 when lock cannot be acquired.
    stdout = [];
    stderr = [];
    expect(await main(['history', 'clear'], io, { ...fakeDeps, history: { waitMs: 40 } })).toBe(1);
    expect(err()).toContain('stayed locked');
  });

  it('verify and release update only their own record, close terminal verify verdicts, and preserve immutable fields', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);

    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    const first = JSON.parse(out());
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    const second = JSON.parse(out());

    const beforeSecond = JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records[1];

    // Verify first as started -> confirmed; then release by --dispatch only.
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_first', '--reservation', first.reservation.id, '--json'], io, verifyDeps('started', first.route.agent, first.route.model, NOW + 60_000))).toBe(0);
    stdout = [];
    expect(await main(['release', '--dispatch', 'ctx_first', '--outcome', 'completed', '--json'], io, { ...fakeDeps, now: NOW + 120_000 })).toBe(0);

    // Verify second with --wait 0 -> unknown, then rejected -> refused + failed-before-launch.
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_second', '--reservation', second.reservation.id, '--wait', '0', '--json'], io, verifyDeps('unknown', second.route.agent, second.route.model, NOW + 130_000))).toBe(0);
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_second', '--reservation', second.reservation.id, '--json'], io, verifyDeps('rejected', second.route.agent, second.route.model, NOW + 140_000))).toBe(0);

    // Third route verified as reported -> confirmed + completed; a subsequent release --outcome cancelled preserves completed.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'codex', '--json'], io, { ...fakeDeps, now: NOW + 145_000 })).toBe(0);
    const third = JSON.parse(out());
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_third', '--reservation', third.reservation.id, '--json'], io, verifyDeps('reported', third.route.agent, third.route.model, NOW + 146_000))).toBe(0);
    stdout = [];
    expect(await main(['release', '--dispatch', 'ctx_third', '--outcome', 'cancelled', '--json'], io, { ...fakeDeps, now: NOW + 147_000 })).toBe(0);

    // Fourth route verified as failed -> launch unknown, outcome cancelled.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'codex', '--json'], io, { ...fakeDeps, now: NOW + 148_000 })).toBe(0);
    const fourth = JSON.parse(out());
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_fourth', '--reservation', fourth.reservation.id, '--json'], io, verifyDeps('failed', fourth.route.agent, fourth.route.model, NOW + 149_000))).toBe(0);

    // Fifth route verified as stalled -> launch unknown, outcome null; release --all leaves outcome null.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'codex', '--json'], io, { ...fakeDeps, now: NOW + 150_000 })).toBe(0);
    const fifth = JSON.parse(out());
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_fifth', '--reservation', fifth.reservation.id, '--json'], io, verifyDeps('stalled', fifth.route.agent, fifth.route.model, NOW + 151_000))).toBe(0);
    stdout = [];
    expect(await main(['release', '--all', '--json'], io, { ...fakeDeps, now: NOW + 152_000 })).toBe(0);

    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 155_000 })).toBe(0);
    const hist = JSON.parse(out()).records;
    const byRsv = (id: string) => hist.find((r: { reservationId: string }) => r.reservationId === id);

    expect(byRsv(first.reservation.id)).toMatchObject({ dispatchId: 'ctx_first', launch: 'confirmed', outcome: 'completed', endedAt: NOW + 120_000 });
    expect(byRsv(second.reservation.id)).toMatchObject({
      dispatchId: 'ctx_second',
      launch: 'refused',
      outcome: 'failed-before-launch',
      // Every immutable decision field stayed untouched.
      request: beforeSecond.request,
      result: beforeSecond.result,
      quota: beforeSecond.quota,
      reasons: beforeSecond.reasons,
      warnings: beforeSecond.warnings,
      alternatives: beforeSecond.alternatives,
      skipped: beforeSecond.skipped,
    });
    expect(byRsv(third.reservation.id)).toMatchObject({ dispatchId: 'ctx_third', launch: 'confirmed', outcome: 'completed', endedAt: NOW + 146_000 });
    expect(byRsv(fourth.reservation.id)).toMatchObject({ dispatchId: 'ctx_fourth', launch: 'unknown', outcome: 'cancelled', endedAt: NOW + 149_000 });
    expect(byRsv(fifth.reservation.id)).toMatchObject({ dispatchId: 'ctx_fifth', launch: 'unknown', outcome: null, endedAt: null });
  });

  it('rejects mismatched --reservation A --dispatch ctx_b pairs in both verify and release, and keeps settled ledger outcomes consistent', async () => {
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    const a = JSON.parse(out());
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    const b = JSON.parse(out());

    expect(await main(['verify', '--dispatch', 'ctx_a', '--reservation', a.reservation.id, '--json'], io, verifyDeps('started', a.route.agent, a.route.model, NOW + 2_000))).toBe(0);
    expect(await main(['verify', '--dispatch', 'ctx_b', '--reservation', b.reservation.id, '--json'], io, verifyDeps('started', b.route.agent, b.route.model, NOW + 3_000))).toBe(0);

    // Mismatched pair on verify reports conflict and leaves B untouched.
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_b', '--reservation', a.reservation.id, '--json'], io, verifyDeps('reported', a.route.agent, a.route.model, NOW + 4_000))).toBe(0);
    expect(JSON.parse(out()).reservationError).toContain(`reservation ${a.reservation.id} is bound to dispatch ctx_a, not ctx_b`);

    // Mismatched pair on release exits 1 and leaves both A and B untouched.
    stdout = [];
    stderr = [];
    expect(await main(['release', '--reservation', a.reservation.id, '--dispatch', 'ctx_b', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(1);
    expect(err()).toContain(`reservation ${a.reservation.id} is bound to dispatch ctx_a, not ctx_b`);

    let records = JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records;
    expect(records.find((r: { reservationId: string }) => r.reservationId === a.reservation.id)).toMatchObject({ dispatchId: 'ctx_a', outcome: null });
    expect(records.find((r: { reservationId: string }) => r.reservationId === b.reservation.id)).toMatchObject({ dispatchId: 'ctx_b', outcome: null });

    // Complete A in ledger while history outcome is still null (e.g. simulate a stray failed verify after ledger completion):
    // settled ledger outcome `completed` wins instead of `cancelled`.
    expect(await main(['release', '--reservation', a.reservation.id, '--outcome', 'completed', '--json'], io, { ...fakeDeps, now: NOW + 6_000 })).toBe(0);
    const raw = JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8'));
    raw.records.find((r: { reservationId: string }) => r.reservationId === a.reservation.id).outcome = null;
    raw.records.find((r: { reservationId: string }) => r.reservationId === a.reservation.id).endedAt = null;
    writeFileSync(join(cache(), HISTORY_FILE), JSON.stringify(raw));

    expect(await main(['verify', '--dispatch', 'ctx_a', '--reservation', a.reservation.id, '--json'], io, verifyDeps('failed', a.route.agent, a.route.model, NOW + 7_000))).toBe(0);
    records = JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records;
    expect(records.find((r: { reservationId: string }) => r.reservationId === a.reservation.id)).toMatchObject({ outcome: 'completed', endedAt: NOW + 6_000 });
  });

  it('release with broken config stays silent when no history file exists, and warns without pruning when one exists', async () => {
    // No history.json yet -> release with broken config does not emit a history warning.
    writeFileSync(configPath(), JSON.stringify({ cursorAuto: 'invalid' }));
    stderr = [];
    expect(await main(['release', '--reservation', 'rsv_missing', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(err()).toBe('');

    // Now create a record under 90-day retention, then break config 60 days later.
    writeFileSync(configPath(), JSON.stringify({ history: { enabled: true, maxRecords: 100, maxDays: 90 } }));
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    const first = JSON.parse(out());

    writeFileSync(configPath(), JSON.stringify({ cursorAuto: 'invalid', history: { enabled: true, maxRecords: 100, maxDays: 90 } }));
    stdout = [];
    stderr = [];
    expect(await main(['release', '--reservation', first.reservation.id, '--json'], io, { ...fakeDeps, now: NOW + 60 * DAY })).toBe(0);
    expect(err()).toContain('warning: the decision history was not updated because the config could not be loaded');
    // The 60-day-old record was NOT pruned down to the 7-day default.
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records).toHaveLength(1);
  });

  it('release with missing ledger never invents a dispatch binding or corrupts another decision', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    const a = JSON.parse(out());
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    const b = JSON.parse(out());
    expect(await main(['verify', '--dispatch', 'ctx_b', '--reservation', b.reservation.id, '--wait', '0', '--json'], io, verifyDeps('unknown', b.route.agent, b.route.model, NOW + 2_000))).toBe(0);

    // Delete the reservation ledger to simulate an aged-out/missing ledger.
    rmSync(join(cache(), LEDGER_FILE), { force: true });

    stdout = [];
    expect(await main(['release', '--reservation', a.reservation.id, '--dispatch', 'ctx_b', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out())).toEqual({ reservation: null });

    const records = JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records;
    expect(records.find((r: { reservationId: string }) => r.reservationId === a.reservation.id)).toMatchObject({ dispatchId: null, outcome: null, endedAt: null });
    expect(records.find((r: { reservationId: string }) => r.reservationId === b.reservation.id)).toMatchObject({ dispatchId: 'ctx_b', outcome: null, endedAt: null });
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

  it('never leaks --tier-reason, absolute paths, or token-shaped flags into history.json', async () => {
    expect(await main(['history', 'enable'], io, fakeDeps)).toBe(0);
    const tierReason = 'Refactor payroll export in /Users/example/private-workspace';
    stdout = [];
    expect(await main([
      'route', '--tier', 'daily', '--tier-reason', tierReason,
      '--agent', 'sk-test-abcdef123456', '--use', 'codex//private/Example Team/spec.txt', '--json',
    ], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out()).tierReason).toBe(tierReason);

    const rawFile = readFileSync(join(cache(), HISTORY_FILE), 'utf8');
    expect(rawFile).not.toContain(tierReason);
    expect(rawFile).not.toContain('payroll export');
    expect(rawFile).not.toContain('/Users/example');
    expect(rawFile).not.toContain('sk-test-abcdef123456');
    expect(rawFile).not.toContain('Example Team');
    expect(rawFile).not.toContain('spec.txt');
    expect(rawFile).not.toContain(home);
    expect(rawFile).not.toMatch(/[A-Za-z]:\\\\/);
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
    expect(await main(['history', '--since', '2026-10-28T12:00:00'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('must be an ISO date');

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
