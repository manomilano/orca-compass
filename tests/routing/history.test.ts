import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import {
  buildHistoryRecord, clearHistory, CORRUPT_HISTORY_FILE, HISTORY_FILE, HISTORY_LOCK_FILE, inspectHistory,
  pruneRecords, readAndPruneHistory, readHistoryState, recordDecision, recordReleaseLifecycle, recordVerifyLifecycle,
  sanitizePoolName, sanitizeText,
} from '../../src/routing/history.js';
import { planRoute } from '../../src/routing/router.js';
import type { Config, Decision, RouteRequest } from '../../src/types.js';
import { machineEnv, NOW, withPool } from '../helpers/env.js';

const DAY = 86_400_000;
const retention = DEFAULT_CONFIG.history;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oc-history-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('sanitization and record building', () => {
  it('captures request, result, quota, reasons, warnings, alternatives, skipped, and lifecycle defaults', () => {
    const env = machineEnv();
    const req: RouteRequest = {
      needs: { coding: 'mid', agentic: 'low', reasoning: 'low' },
      demand: 'mid',
      agents: ['claude', 'codex'],
      tierReason: 'Secret internal project task description',
    };
    const { decision, selection } = planRoute(req, env, DEFAULT_CONFIG);
    decision.reservation = {
      id: 'rsv_112233445566', state: 'pending',
      buckets: [{ bucket: 'codex:default:weekly', percentPoints: 1.5 }], expiresAt: NOW + 600_000,
    };
    const record = buildHistoryRecord(req, decision, selection, NOW, 'dec_aabbccddeeff');
    expect(record).toMatchObject({
      id: 'dec_aabbccddeeff',
      at: NOW,
      request: { needs: { coding: 'mid', agentic: 'low', reasoning: 'low' }, demand: 'mid', agents: ['claude', 'codex'] },
      result: {
        status: 'ok',
        agent: decision.route!.agent,
        model: decision.route!.model,
        effort: decision.route!.effort,
        costTier: decision.tier,
        confidence: decision.confidence,
        selection: 'automatic',
      },
      reservationId: 'rsv_112233445566',
      dispatchId: null,
      launch: 'unknown',
      outcome: null,
      endedAt: null,
    });
    expect(record.quota).not.toBeNull();
    expect(record.quota!.buckets.length).toBeGreaterThan(0);
    expect(record.quota!.buckets.some((b) => b.binding)).toBe(true);
    expect(record.quota!.buckets[0]).toMatchObject({
      pool: expect.any(String),
      window: expect.stringMatching(/^(session|long)$/),
      reported: expect.any(Number),
      reserved: expect.any(Number),
      buffer: expect.any(Number),
      prospective: expect.any(Number),
      binding: expect.any(Boolean),
    });
    expect(record.alternatives.length).toBeGreaterThan(0);
    expect(record.skipped.length).toBeGreaterThan(0);
    expect(JSON.stringify(record)).not.toContain('Secret internal project task description');
    expect(record.reasons.some((r) => r.startsWith('task tier '))).toBe(false);
  });

  it('records preferred and explicit --use selection modes distinctly', () => {
    const env = machineEnv();
    const prefConfig: Config = { ...DEFAULT_CONFIG, pins: { daily: { agent: 'claude', model: 'claude-sonnet-5-5' } } };
    const prefPlan = planRoute({ tier: 'daily' }, env, prefConfig);
    expect(buildHistoryRecord({ tier: 'daily' }, prefPlan.decision, prefPlan.selection, NOW).result.selection).toBe('preferred');

    const useReq: RouteRequest = { tier: 'daily', use: { agent: 'codex', model: 'gpt-6.1-terra' } };
    const usePlan = planRoute(useReq, env, DEFAULT_CONFIG);
    const useRec = buildHistoryRecord(useReq, usePlan.decision, usePlan.selection, NOW);
    expect(useRec.result.selection).toBe('use');
    expect(useRec.request).toEqual({ tier: 'daily', use: { agent: 'codex', model: 'gpt-6.1-terra' } });
  });

  it('never stores --tier-reason, absolute paths, emails, tokens, env vars, or raw launch commands', () => {
    const sensitiveReason = 'Migrate Acme Corp billing ledger at /Users/alice/private/repo';
    const decision: Decision = {
      status: 'ok',
      requestedTier: 'daily',
      needs: { coding: 'low', agentic: 'low', reasoning: 'low' },
      needsSource: 'tier',
      tier: 'standard',
      tierReason: sensitiveReason,
      downgraded: false,
      upgraded: false,
      route: { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' },
      confidence: 'medium',
      quota: {
        status: 'available',
        binding: 'claude:hash123:weekly',
        score: 20,
        remaining: 70,
        prospective: 31.5,
        buckets: [{
          id: 'claude:hash123:weekly',
          agent: 'claude',
          scope: 'hash123',
          pool: 'bucket:alice@example.com /home/alice/quota',
          kind: 'long',
          windowMinutes: 10080,
          reported: 30,
          reserved: 0,
          workers: 0,
          effective: 30,
          remaining: 70,
          elapsed: 50,
          score: 20,
          status: 'available',
          resetsAt: NOW + DAY,
          snapshotAt: NOW,
          stale: false,
          buffer: 1.5,
          prospective: 31.5,
          prospectiveStatus: 'available',
        }],
      },
      reasons: [
        'claude claude-sonnet-5-5: weekly 30% reported + 1.5 pp for this worker = 31.5% prospective (available)',
        'cost: standard ($4.00/M blended, maker price)',
        'USE: claude claude-sonnet-5-5 with --use claude/claude-sonnet-5-5',
        `task tier daily: ${sensitiveReason}`,
      ],
      warnings: [
        "the reservation ledger could not be written: EACCES open 'C:\\Users\\Jane Doe\\AppData\\Local\\orcacompass\\cache\\reservations.json'",
        'usage of codex is unknown: failed for alice@example.com with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk and sk-ant-secret12345678',
        'ORCACOMPASS_HOME=/Users/alice/.orcacompass ANTHROPIC_API_KEY=secretvalue',
        'orca orchestration worker-start --spec "do secret task" --agent claude --model claude-sonnet-5-5',
      ],
      alternatives: [{
        agent: 'codex',
        model: 'gpt-6.1-terra',
        effort: 'medium',
        tier: 'standard',
        quality: {} as Decision['alternatives'][number]['quality'],
        quota: null,
        confidence: 'low',
        blocked: false,
        reason: 'usage unknown: cannot read /var/lib/orca/account.db for bob@corp.test',
      }],
      skipped: [
        { agent: 'grok', reason: 'no models: ENOENT D:/private/grok/models_cache.json and \\\\fileserver\\share\\file.txt and ~/secrets/key' },
        { agent: '/etc/passwd', reason: 'unknown agent' },
      ],
    };

    const req: RouteRequest = {
      tier: 'daily',
      tierReason: sensitiveReason,
      agents: ['claude', '/Users/alice/evil'],
      excludeAgents: ['grok', 'alice@example.com'],
    };
    const record = buildHistoryRecord(req, decision, 'automatic', NOW);
    const serialized = JSON.stringify(record);

    // Forbidden values must not appear anywhere in the serialized record.
    for (const forbidden of [
      sensitiveReason,
      'Acme Corp',
      '/Users/alice',
      '/home/alice',
      'C:\\Users\\Jane Doe',
      'D:/private/grok',
      '\\\\fileserver\\share',
      '~/secrets/key',
      '/var/lib/orca',
      '/etc/passwd',
      'alice@example.com',
      'bob@corp.test',
      'eyJhbGciOiJIUzI1NiJ9',
      'sk-ant-secret12345678',
      'ORCACOMPASS_HOME=',
      'ANTHROPIC_API_KEY=',
      'secretvalue',
      'do secret task',
      'worker-start',
      'hash123',
    ]) {
      expect(serialized, `must not contain ${forbidden}`).not.toContain(forbidden);
    }

    // Legitimate routing details stay readable.
    expect(record.reasons).toContain('cost: standard ($4.00/M blended, maker price)');
    expect(record.reasons).toContain('USE: claude claude-sonnet-5-5 with --use claude/claude-sonnet-5-5');
    expect(record.request.agents).toEqual(['claude']);
    expect(record.request.excludeAgents).toEqual(['grok']);
  });

  it('sanitizes pool names and preserves normal model/price text', () => {
    expect(sanitizePoolName('bucket:Other Models')).toBe('Other Models');
    expect(sanitizePoolName('bucket:alice@example.com')).toBe('pool');
    expect(sanitizeText('cost: standard ($4.00/M blended, maker price)')).toBe('cost: standard ($4.00/M blended, maker price)');
    expect(sanitizeText('does not support effort high (low/medium)')).toBe('does not support effort high (low/medium)');
    expect(sanitizeText('needs coding=high agentic=mid reasoning=low')).toBe('needs coding=high agentic=mid reasoning=low');
    expect(sanitizeText('USE: opencode openai/gpt-6.1-sol with --use opencode/openai/gpt-6.1-sol')).toBe(
      'USE: opencode openai/gpt-6.1-sol with --use opencode/openai/gpt-6.1-sol',
    );
  });
});

describe('retention, self-cleaning, and corruption recovery', () => {
  it('prunes by count and removes dropped records from disk', () => {
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    for (let i = 0; i < 6; i++) {
      const res = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW + i * 1_000, { maxRecords: 3, maxDays: 30 }, dir);
      expect(res.warning).toBeUndefined();
    }
    const onDisk = JSON.parse(readFileSync(join(dir, HISTORY_FILE), 'utf8'));
    expect(onDisk.records).toHaveLength(3);
    expect(onDisk.records.map((r: { at: number }) => r.at)).toEqual([NOW + 3_000, NOW + 4_000, NOW + 5_000]);
  });

  it('prunes records older than maxDays on write and on read (even when disabled)', () => {
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW - 40 * DAY, retention, dir);
    recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW - 10 * DAY, retention, dir);
    // Writing at NOW - 10d kept both because 40d was only 30d older than 10d; verify both are on disk first.
    expect(readHistoryState(dir).store.records).toHaveLength(2);
    // Reading at NOW self-cleans the 40-day-old record from disk.
    const read = readAndPruneHistory(NOW, retention, dir);
    expect(read.warning).toBeUndefined();
    expect(read.store.records).toHaveLength(1);
    expect(read.store.records[0].at).toBe(NOW - 10 * DAY);
    const onDisk = JSON.parse(readFileSync(join(dir, HISTORY_FILE), 'utf8'));
    expect(onDisk.records).toHaveLength(1);
  });

  it('sets aside a corrupt file as history.json.corrupt (replacing any earlier copy) and starts fresh', () => {
    writeFileSync(join(dir, HISTORY_FILE), '{broken json');
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    const first = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, dir);
    expect(first.warning).toContain(CORRUPT_HISTORY_FILE);
    expect(readFileSync(join(dir, CORRUPT_HISTORY_FILE), 'utf8')).toBe('{broken json');
    expect(readHistoryState(dir).store.records).toHaveLength(1);

    // A second corruption overwrites the single .corrupt file; nothing accumulates.
    writeFileSync(join(dir, HISTORY_FILE), '{"version":999,"records":[]}');
    const second = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW + 1_000, retention, dir);
    expect(second.warning).toContain(CORRUPT_HISTORY_FILE);
    expect(readFileSync(join(dir, CORRUPT_HISTORY_FILE), 'utf8')).toBe('{"version":999,"records":[]}');
    expect(readdirSync(dir).sort()).toEqual([HISTORY_FILE, CORRUPT_HISTORY_FILE]);
  });

  it('never throws when locked or unwritable, and reclaims a dead-process lock immediately', () => {
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    // Live owner lock (this process) blocks past the short bounded wait without failing the route.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: process.pid, host: hostname(), token: 'live', at: Date.now() }));
    const blocked = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, dir, { waitMs: 50 });
    expect(blocked.record).toBeUndefined();
    expect(blocked.warning).toContain('stayed locked');

    // A dead process lock is taken over at once and recording succeeds.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: 999999, host: hostname(), token: 'dead', at: Date.now() }));
    const recovered = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, dir, { waitMs: 500 });
    expect(recovered.warning).toBeUndefined();
    expect(recovered.record).toBeDefined();
    expect(existsSync(join(dir, HISTORY_LOCK_FILE))).toBe(false);

    // Unwritable target (history.json is a directory) warns instead of throwing.
    const badDir = mkdtempSync(join(tmpdir(), 'oc-history-bad-'));
    try {
      mkdirSync(join(badDir, HISTORY_FILE));
      const failed = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, badDir, { waitMs: 50 });
      expect(failed.record).toBeUndefined();
      expect(failed.warning).toContain('could not be');
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }
  });

  it('clears all records or only those strictly before a cutoff date', () => {
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW - 2 * DAY, retention, dir);
    recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW - DAY, retention, dir);
    recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, dir);

    expect(clearHistory(NOW - DAY, dir)).toMatchObject({ removed: 1, remaining: 2 });
    expect(readHistoryState(dir).store.records.map((r) => r.at)).toEqual([NOW - DAY, NOW]);
    expect(clearHistory(undefined, dir)).toMatchObject({ removed: 2, remaining: 0 });
    expect(readHistoryState(dir).store.records).toEqual([]);
  });

  it('updates only the matching reservation on verify and release', () => {
    const env = machineEnv();
    const p1 = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    p1.decision.reservation = { id: 'rsv_aaaaaaaaaaaa', state: 'pending', buckets: [], expiresAt: NOW + 600_000 };
    const p2 = planRoute({ tier: 'advanced' }, env, DEFAULT_CONFIG);
    p2.decision.reservation = { id: 'rsv_bbbbbbbbbbbb', state: 'pending', buckets: [], expiresAt: NOW + 600_000 };

    recordDecision({ tier: 'daily' }, p1.decision, p1.selection, NOW, retention, dir);
    recordDecision({ tier: 'advanced' }, p2.decision, p2.selection, NOW + 1_000, retention, dir);

    const v1 = recordVerifyLifecycle({ reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'ctx_1', launch: 'confirmed' }, NOW + 2_000, retention, dir);
    expect(v1).toEqual({ updated: true });
    const r1 = recordReleaseLifecycle({ reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'ctx_1', outcome: 'completed', endedAt: NOW + 5_000 }, NOW + 5_000, retention, dir);
    expect(r1).toEqual({ updated: true });

    const records = readHistoryState(dir).store.records;
    expect(records[0]).toMatchObject({ reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'ctx_1', launch: 'confirmed', outcome: 'completed', endedAt: NOW + 5_000 });
    expect(records[1]).toMatchObject({ reservationId: 'rsv_bbbbbbbbbbbb', dispatchId: null, launch: 'unknown', outcome: null, endedAt: null });

    // A conflicting dispatchId must never touch the already-bound record.
    expect(recordVerifyLifecycle({ reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'ctx_other', launch: 'refused' }, NOW + 6_000, retention, dir)).toEqual({ updated: false });
    expect(readHistoryState(dir).store.records[0]).toMatchObject({ dispatchId: 'ctx_1', launch: 'confirmed' });
  });

  it('prunes pure lists deterministically and inspects malformed entries cleanly', () => {
    const env = withPool(machineEnv(), 'claude', 'weekly', { usedPercent: 100 });
    const plan = planRoute({ tier: 'daily', agents: ['claude'] }, env, DEFAULT_CONFIG);
    const r1 = buildHistoryRecord({ tier: 'daily', agents: ['claude'] }, plan.decision, plan.selection, NOW - 2_000, 'dec_1');
    const r2 = buildHistoryRecord({ tier: 'daily', agents: ['claude'] }, plan.decision, plan.selection, NOW - 1_000, 'dec_2');
    expect(pruneRecords([r2, r1], NOW, { maxRecords: 1, maxDays: 30 }).map((r) => r.id)).toEqual(['dec_2']);
    const parsed = inspectHistory(JSON.stringify({ version: 1, enabledAt: NOW, records: [r1, r1, { bad: true }, r2] }));
    expect(parsed.corrupt).toBeUndefined();
    expect(parsed.store.records.map((r) => r.id)).toEqual(['dec_1', 'dec_2']);
  });
});

describe('concurrent multi-process writers', () => {
  const node = process.features as { typescript?: unknown };
  const register = pathToFileURL(fileURLToPath(new URL('../helpers/ts-register.mjs', import.meta.url))).href;
  const run = <T>(script: string, ...args: string[]) => new Promise<T>((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--import', register, script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out) as T) : reject(new Error(`worker exited with ${code}: ${err}`))));
  });

  it.skipIf(!node.typescript)('ten separate processes writing at the same instant lose no record and leave a valid file', async () => {
    const PROCESSES = 10;
    const env = machineEnv();
    const { decision, selection } = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    const input = join(dir, 'input.json');
    writeFileSync(input, JSON.stringify({ req: { tier: 'daily' }, decision, selection, now: NOW, retention: DEFAULT_CONFIG.history }));

    // A stale lock left by a dead process must be reclaimed cleanly even under contention.
    const cache = join(dir, 'cache');
    mkdirSync(cache);
    writeFileSync(join(cache, HISTORY_LOCK_FILE), JSON.stringify({ pid: 999999, host: hostname(), token: 'deadlock', at: Date.now() }));

    const worker = join(dir, 'history-worker.mjs');
    writeFileSync(worker, [
      "import { readFileSync } from 'node:fs';",
      'const [moduleUrl, inputFile, cacheDir, startAtStr, tag] = process.argv.slice(2);',
      'const { recordDecision } = await import(moduleUrl);',
      "const { req, decision, selection, now, retention } = JSON.parse(readFileSync(inputFile, 'utf8'));",
      'const startAt = Number(startAtStr);',
      'if (startAt - Date.now() > 40) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startAt - Date.now() - 40);',
      'while (Date.now() < startAt) { /* synchronize start */ }',
      'const res = recordDecision(req, { ...decision, reservation: { id: `rsv_worker_${tag}`, state: "pending", buckets: [], expiresAt: now + 600000 } }, selection, now + Number(tag), retention, cacheDir);',
      'process.stdout.write(JSON.stringify({ id: res.record?.id ?? null, reservationId: res.record?.reservationId ?? null, warning: res.warning ?? null }));',
    ].join('\n'));

    const moduleUrl = new URL('../../src/routing/history.ts', import.meta.url).href;
    const startAt = Date.now() + 1_200;
    const results = await Promise.all(
      Array.from({ length: PROCESSES }, (_, tag) => run<{ id: string | null; reservationId: string | null; warning: string | null }>(
        worker, moduleUrl, input, cache, String(startAt), String(tag),
      )),
    );

    expect(results.every((r) => r.id !== null && r.warning === null), JSON.stringify(results)).toBe(true);
    const parsed = inspectHistory(readFileSync(join(cache, HISTORY_FILE), 'utf8'));
    expect(parsed.corrupt).toBeUndefined();
    expect(parsed.store.records).toHaveLength(PROCESSES);
    expect(parsed.store.records.map((r) => r.reservationId).sort()).toEqual(
      Array.from({ length: PROCESSES }, (_, tag) => `rsv_worker_${tag}`).sort(),
    );
    expect(readdirSync(cache)).toEqual([HISTORY_FILE]);
  }, 60_000);
});
