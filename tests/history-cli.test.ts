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

async function routeAndVerify(
  routeArgs: string[],
  dispatchId: string,
  routeAt: number,
  verdictKind: 'started' | 'reported' | 'rejected' | 'failed' | 'stalled' | 'unknown' = 'started',
): Promise<{ reservationId: string; agent: string; model: string }> {
  stdout = [];
  expect(await main(['route', ...routeArgs, '--json'], io, { ...fakeDeps, now: routeAt })).toBe(0);
  const d = JSON.parse(out());
  expect(d.status).toBe('ok');
  stdout = [];
  expect(await main(
    ['verify', '--dispatch', dispatchId, '--reservation', d.reservation.id, ...(verdictKind === 'unknown' ? ['--wait', '0'] : []), '--json'],
    io,
    verifyDeps(verdictKind, d.route.agent, d.route.model, routeAt + 1_000),
  )).toBe(0);
  return { reservationId: d.reservation.id, agent: d.route.agent, model: d.route.model };
}

describe('history CLI', () => {
  it('is on by default (7 days, 50 records), creates no files on read, and records only launched workers', async () => {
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

    // Dry runs, unlaunched ok routes, none, and decide routes write nothing to history.json.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--dry-run', '--json'], io, fakeDeps)).toBe(0);
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'grok', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out()).status).toBe('none');
    const exhaustedOrca = JSON.parse(orcaFixture);
    exhaustedOrca.result.rateLimits.claude.weekly.usedPercent = 95;
    exhaustedOrca.result.rateLimits.claude.updatedAt = NOW + 1_000;
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'claude', '--json'], io, {
      ...fakeDeps,
      now: NOW + 1_000,
      run: async (cmd, args, opts) => args[0] === 'account'
        ? { code: 0, stdout: JSON.stringify(exhaustedOrca), stderr: '' }
        : runner(cmd, args, opts),
    })).toBe(0);
    expect(JSON.parse(out()).status).toBe('decide');
    expect(existsSync(join(cache(), HISTORY_FILE))).toBe(false);

    // Rejected launch writes nothing to history.json either.
    await routeAndVerify(['--tier', 'daily'], 'ctx_rejected', NOW + 2_000, 'rejected');
    expect(existsSync(join(cache(), HISTORY_FILE))).toBe(false);

    // Launched worker verified -> written once with the 7 structured fields.
    const launched = await routeAndVerify(
      ['--need', 'coding=high,agentic=mid,reasoning=low', '--demand', 'mid', '--effort', 'high'],
      'ctx_launched',
      NOW + 3_000,
      'started',
    );
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 20_000 })).toBe(0);
    const listed = JSON.parse(out());
    expect(listed.enabledAt).toBeGreaterThanOrEqual(NOW + 4_000);
    expect(listed).toEqual({
      enabled: true,
      enabledAt: listed.enabledAt,
      retention: { maxRecords: 50, maxDays: 7 },
      total: 1,
      truncated: false,
      records: [{
        dispatchId: 'ctx_launched',
        agent: launched.agent,
        model: launched.model,
        effort: 'high',
        at: NOW + 3_000,
        needs: { coding: 'high', agentic: 'mid', reasoning: 'low' },
        demand: 'mid',
      }],
    });
  });

  it('lists newest first, filters by --limit/--since/--agent, deduplicates verify retries, and supports disable/enable', async () => {
    const first = await routeAndVerify(['--need', 'coding=mid,agentic=low,reasoning=low', '--demand', 'mid'], 'ctx_first', NOW + 1_000, 'started');
    // Re-verifying the same dispatchId is a no-op (no duplicate record).
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_first', '--reservation', first.reservationId, '--json'], io, verifyDeps('reported', first.agent, first.model, NOW + 1_500))).toBe(0);

    await routeAndVerify(['--tier', 'daily', '--use', 'codex/gpt-6.1-terra'], 'ctx_second', NOW + 2_000, 'reported');
    await routeAndVerify(['--tier', 'daily', '--agent', 'codex'], 'ctx_third', NOW + 3_000, 'unknown');

    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    const full = JSON.parse(out());
    expect(full.total).toBe(3);
    expect(full.truncated).toBe(false);
    expect(full.records.map((r: { dispatchId: string }) => r.dispatchId)).toEqual(['ctx_third', 'ctx_second', 'ctx_first']);

    stdout = [];
    expect(await main(['history', '--limit', '2', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ total: 3, truncated: true });
    expect(JSON.parse(out()).records).toHaveLength(2);

    stdout = [];
    expect(await main(['history', '--agent', 'codex', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out()).records.map((r: { dispatchId: string }) => r.dispatchId)).toEqual(['ctx_third', 'ctx_second']);

    // Timezone offset & fractional seconds in --since.
    stdout = [];
    const offsetDate = new Date(NOW + 2_500 + 2 * 3_600_000).toISOString().replace('Z', '+02:00');
    expect(await main(['history', '--since', offsetDate, '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(JSON.parse(out()).records.map((r: { dispatchId: string }) => r.dispatchId)).toEqual(['ctx_third']);

    // Readable 7-column table.
    stdout = [];
    expect(await main(['history'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    expect(out()).toContain('history: on since');
    expect(out()).toContain('dispatch');
    expect(out()).toContain('ctx_first');
    expect(out()).toContain('c=mid,a=low,r=low');

    // Disable writes enabled: false, keeps existing records, and stops recording new workers.
    stdout = [];
    expect(await main(['history', 'disable', '--json'], io, { ...fakeDeps, now: NOW + 6_000 })).toBe(0);
    expect(JSON.parse(out())).toEqual({
      configPath: configPath(),
      enabled: false,
      enabledAt: null,
      retention: { maxRecords: 50, maxDays: 7 },
    });
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ history: { enabled: false } });

    await routeAndVerify(['--tier', 'daily'], 'ctx_while_off', NOW + 7_000, 'started');
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 9_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, enabledAt: null, total: 3 });

    // Enable returns to default (removing history.enabled from config.json) and sets enabledAt.
    stdout = [];
    expect(await main(['history', 'enable', '--json'], io, { ...fakeDeps, now: NOW + 10_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: true, enabledAt: NOW + 10_000 });
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({});
  });

  it('resets enabledAt when history enable runs after a hand-edited disable in config.json', async () => {
    expect(await main(['history', 'enable', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(JSON.parse(out()).enabledAt).toBe(NOW);
    writeFileSync(configPath(), JSON.stringify({ history: { enabled: false } }));
    stdout = [];
    expect(await main(['history', 'enable', '--json'], io, { ...fakeDeps, now: NOW + 10_000 })).toBe(0);
    expect(JSON.parse(out()).enabledAt).toBe(NOW + 10_000);
  });

  it('records on release fallback when verify was skipped, and skips failed-before-launch and release --all', async () => {
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--demand', 'high', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    const a = JSON.parse(out());
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 1_000 })).toBe(0);
    const b = JSON.parse(out());
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 2_000 })).toBe(0);

    // Release A with completed + dispatchId records it.
    expect(await main(['release', '--reservation', a.reservation.id, '--dispatch', 'ctx_rel_a', '--outcome', 'completed', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(0);
    // Release B with failed-before-launch does NOT record it.
    expect(await main(['release', '--reservation', b.reservation.id, '--dispatch', 'ctx_rel_b', '--outcome', 'failed-before-launch', '--json'], io, { ...fakeDeps, now: NOW + 6_000 })).toBe(0);
    // Release --all does NOT record C.
    expect(await main(['release', '--all', '--json'], io, { ...fakeDeps, now: NOW + 7_000 })).toBe(0);

    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 8_000 })).toBe(0);
    const records = JSON.parse(out()).records;
    expect(records).toEqual([{
      dispatchId: 'ctx_rel_a',
      agent: a.route.agent,
      model: a.route.model,
      effort: 'high',
      at: NOW,
      needs: a.needs,
      demand: 'high',
    }]);
  });

  it('self-cleans expired records on read even when recording is disabled', async () => {
    await routeAndVerify(['--tier', 'daily'], 'ctx_exp', NOW, 'started');
    expect(await main(['history', 'disable'], io, { ...fakeDeps, now: NOW + 2_000 })).toBe(0);

    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 8 * DAY })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ enabled: false, total: 0, records: [] });
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records).toEqual([]);
  });

  it('clear and clear --before remove matching and expired records and report counts accurately', async () => {
    await routeAndVerify(['--tier', 'daily'], 'ctx_d0', NOW, 'started');
    await routeAndVerify(['--tier', 'daily'], 'ctx_d1', NOW + DAY, 'started');
    await routeAndVerify(['--tier', 'daily'], 'ctx_d2', NOW + 2 * DAY, 'started');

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

  it('handles lock contention across verify, history list, history enable, and history clear', async () => {
    await routeAndVerify(['--tier', 'daily'], 'ctx_first', NOW, 'started');
    mkdirSync(cache(), { recursive: true });
    writeFileSync(join(cache(), HISTORY_LOCK_FILE), JSON.stringify({ pid: process.pid, host: hostname(), token: 'stuck', at: Date.now() }));

    // verify succeeds with a warning on stderr.
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...fakeDeps, now: NOW + 2_000 })).toBe(0);
    const second = JSON.parse(out());
    stdout = [];
    stderr = [];
    expect(await main(
      ['verify', '--dispatch', 'ctx_contended', '--reservation', second.reservation.id, '--json'],
      io,
      { ...verifyDeps('started', second.route.agent, second.route.model, NOW + 3_000), history: { waitMs: 40 } },
    )).toBe(0);
    expect(err()).toContain('warning: the decision history could not be recorded');

    // history list still succeeds when locked (warns when pruning needed).
    stdout = [];
    expect(await main(['history', '--json'], io, { ...fakeDeps, now: NOW + 10 * DAY, history: { waitMs: 40 } })).toBe(0);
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

  it('rejects mismatched --reservation A --dispatch ctx_b pairs in both verify and release', async () => {
    const a = await routeAndVerify(['--tier', 'daily'], 'ctx_a', NOW, 'started');
    const b = await routeAndVerify(['--tier', 'daily'], 'ctx_b', NOW + 1_000, 'started');

    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_b', '--reservation', a.reservationId, '--json'], io, verifyDeps('reported', a.agent, a.model, NOW + 4_000))).toBe(0);
    expect(JSON.parse(out()).reservationError).toContain(`reservation ${a.reservationId} is bound to dispatch ctx_a, not ctx_b`);

    stdout = [];
    stderr = [];
    expect(await main(['release', '--reservation', a.reservationId, '--dispatch', 'ctx_b', '--json'], io, { ...fakeDeps, now: NOW + 5_000 })).toBe(1);
    expect(err()).toContain(`reservation ${a.reservationId} is bound to dispatch ctx_a, not ctx_b`);
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records.map((r: { dispatchId: string }) => r.dispatchId)).toEqual(['ctx_a', 'ctx_b']);
    expect(b.reservationId).toBeTruthy();
  });

  it('release with broken config stays silent when no history file exists, and warns without pruning when one exists', async () => {
    writeFileSync(configPath(), JSON.stringify({ cursorAuto: 'invalid' }));
    stderr = [];
    expect(await main(['release', '--reservation', 'rsv_missing', '--json'], io, { ...fakeDeps, now: NOW })).toBe(0);
    expect(err()).toBe('');

    writeFileSync(configPath(), JSON.stringify({ history: { enabled: true, maxRecords: 100, maxDays: 90 } }));
    const first = await routeAndVerify(['--tier', 'daily'], 'ctx_long', NOW, 'started');

    writeFileSync(configPath(), JSON.stringify({ cursorAuto: 'invalid', history: { enabled: true, maxRecords: 100, maxDays: 90 } }));
    stdout = [];
    stderr = [];
    expect(await main(['release', '--reservation', first.reservationId, '--json'], io, { ...fakeDeps, now: NOW + 60 * DAY })).toBe(0);
    expect(err()).toContain('warning: the decision history was not updated because the config could not be loaded');
    expect(JSON.parse(readFileSync(join(cache(), HISTORY_FILE), 'utf8')).records).toHaveLength(1);
  });

  it('enforces maxRecords on disk and never stores --tier-reason or absolute paths', async () => {
    writeFileSync(configPath(), JSON.stringify({ history: { enabled: true, maxRecords: 2, maxDays: 7 } }));
    const tierReason = 'Refactor payroll export in /Users/example/private-workspace';
    await routeAndVerify(['--tier', 'daily', '--tier-reason', tierReason], 'ctx_1', NOW, 'started');
    await routeAndVerify(['--tier', 'daily', '--tier-reason', tierReason], 'ctx_2', NOW + 1_000, 'started');
    await routeAndVerify(['--tier', 'daily', '--tier-reason', tierReason], 'ctx_3', NOW + 2_000, 'started');

    const rawFile = readFileSync(join(cache(), HISTORY_FILE), 'utf8');
    const onDisk = JSON.parse(rawFile);
    expect(onDisk.records.map((r: { dispatchId: string }) => r.dispatchId)).toEqual(['ctx_2', 'ctx_3']);
    expect(rawFile).not.toContain(tierReason);
    expect(rawFile).not.toContain('payroll export');
    expect(rawFile).not.toContain('/Users/example');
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
