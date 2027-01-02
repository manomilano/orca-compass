import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import {
  buildHistoryRecord, clearHistory, CORRUPT_HISTORY_FILE, HISTORY_FILE, HISTORY_LOCK_FILE, inspectHistory,
  pruneRecords, readAndPruneHistory, readHistoryState, recordDecision, recordReleaseLifecycle, recordVerifyLifecycle,
  sanitizeDispatchId, sanitizeKnownAgentId, sanitizeModelId, sanitizePoolName, sanitizeText,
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

/** Collects every string value inside an object tree (decoded, not JSON-escaped). */
function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const item of v) allStrings(item, out);
  else if (v && typeof v === 'object') for (const item of Object.values(v)) allStrings(item, out);
  return out;
}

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
    expect(allStrings(record).join('\n')).not.toContain('Secret internal project task description');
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

  it('redacts unquoted paths with spaces, angle/pipe/brace paths, JSON and prefixed secrets, Basic auth, raw flags, and opaque diagnostics', () => {
    const sensitiveReason = 'Migrate Example Corp billing ledger at /Users/alice/private/repo';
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
        '--use codex//private/Example Team/spec.txt: not available',
        '--use codex/abc: private words: not available',
        'skipped: fix payroll task (unknown agent), codex (not signed in or unavailable: Cookie: session=first; other=secondsecret)',
        `task tier daily: ${sensitiveReason}`,
      ],
      warnings: [
        "Fix C:\\Users\\Jane Doe\\AppData\\Local\\orcacompass\\cache and C:\\Users\\O'Brien\\AppData\\x.json",
        'spawn C:\\Program Files (x86)\\Orca\\bin\\orca.cmd ENOENT and C:\\Users\\Doe, Jane\\AppData\\x.json',
        '/Users/Jane Doe/Library/Application Support/orcacompass/config.json and </home/alice/private/repo>',
        '\\\\fileserver\\My Share\\secret dir\\file.txt and //fileserver/Private Share/secret.txt and ~/My Folder/key.pem',
        'Authorization: Basic dXNlcjpwYXNzd29yZA== and Cookie: session=xyz987secret; second=secondcookie99',
        '{"access_token":"abcd1234efgh5678","apiKey":"zzzz9999yyyy"} and {\'password\': \'hunter2hunter2\'}',
        'orca_session_token=abcdef1234567890, openai_api_key: secret_api_value_99, aws_secret_access_key = awssecretkey99, password: correct horse battery staple',
        'tokens hf_1234567890ab xai-secret987654 gsk_secret456789 sk_live_abcdef123456 sk-ant-secret12345678 acct_1234567890',
        'ORCACOMPASS_HOME=/Users/alice/.orcacompass ANTHROPIC_API_KEY=envsecretvalue',
        'orca orchestration worker-start --spec "do secret task" --prompt "private prompt text" --agent claude',
        'provider failed with --prompt=payroll-details and --task=secret-migration',
        'no quota data (C:\\Program Files (x86)\\Orca\\bin\\orca.cmd) still failed',
        'unknown agent "sk-test-abcdef123456" in --agent: not routed',
      ],
      alternatives: [
        {
          agent: 'codex',
          model: 'gpt-6.1-terra',
          effort: 'medium',
          tier: 'standard',
          quality: {} as Decision['alternatives'][number]['quality'],
          quota: null,
          confidence: 'low',
          blocked: false,
          reason: 'usage unknown (account_id=acct_998877 failed for bob@corp.test with Basic c2VjcmV0OnBhc3M=)',
        },
        {
          agent: 'codex',
          model: '/Users/alice/evil-model',
          effort: 'medium',
          tier: 'standard',
          quality: {} as Decision['alternatives'][number]['quality'],
          quota: null,
          confidence: 'low',
          blocked: false,
          reason: 'bad model id should be dropped',
        },
      ],
      skipped: [
        { agent: 'grok', reason: 'no models: ENOENT D:/private dir/grok/models_cache.json' },
        { agent: 'codex', reason: 'not signed in or unavailable: Authorization: Basic dXNlcjpwYXNzd29yZA== --prompt "secret"' },
        { agent: 'sk-test-abcdef123456', reason: 'unknown agent' },
        { agent: '/etc/passwd', reason: 'unknown agent' },
      ],
    };

    const req: RouteRequest = {
      tier: 'daily',
      tierReason: sensitiveReason,
      agents: ['claude', 'sk-test-abcdef123456', '/Users/alice/evil'],
      excludeAgents: ['grok', 'alice@example.com'],
      use: { agent: 'codex', model: '/private/Example Team/spec.txt' },
    };
    const record = buildHistoryRecord(req, decision, 'automatic', NOW);
    // Assert against decoded strings so Windows/UNC backslashes are checked without JSON-escape mismatches.
    const decoded = allStrings(record).join('\n');

    for (const forbidden of [
      sensitiveReason,
      'Example Corp',
      'Example Team',
      'private words',
      'fix payroll task',
      'secondsecret',
      'secondcookie99',
      'orca.cmd',
      'Doe, Jane',
      'Private Share',
      'awssecretkey99',
      'acct_1234567890',
      'payroll-details',
      'secret-migration',
      'spec.txt',
      'Jane Doe',
      'AppData',
      "O'Brien",
      'Application Support',
      '/home/alice',
      'My Share',
      'secret dir',
      'My Folder',
      'key.pem',
      'dXNlcjpwYXNzd29yZA==',
      'xyz987secret',
      'abcd1234efgh5678',
      'zzzz9999yyyy',
      'hunter2hunter2',
      'abcdef1234567890',
      'secret_api_value_99',
      'correct horse battery staple',
      'hf_1234567890ab',
      'xai-secret987654',
      'gsk_secret456789',
      'sk_live_abcdef123456',
      'sk-ant-secret12345678',
      'sk-test-abcdef123456',
      'ORCACOMPASS_HOME=',
      'ANTHROPIC_API_KEY=',
      'envsecretvalue',
      'do secret task',
      'private prompt text',
      'worker-start',
      'acct_998877',
      'c2VjcmV0OnBhc3M=',
      'alice@example.com',
      'bob@corp.test',
      'D:/private',
      'models_cache.json',
      '/etc/passwd',
      'evil-model',
      'hash123',
    ]) {
      expect(decoded, `decoded record must not contain ${forbidden}`).not.toContain(forbidden);
    }

    // Legitimate routing details stay readable; unsafe identifiers are omitted/redacted.
    expect(record.reasons).toContain('cost: standard ($4.00/M blended, maker price)');
    expect(record.reasons).toContain('USE: claude claude-sonnet-5-5 with --use claude/claude-sonnet-5-5');
    expect(record.request.agents).toEqual(['claude']);
    expect(record.request.excludeAgents).toEqual(['grok']);
    expect(record.request.use).toBeUndefined();
    expect(record.alternatives).toHaveLength(1);
    expect(record.skipped.every((s) => s.agent === 'unknown' || ['grok', 'codex'].includes(s.agent))).toBe(true);
    expect(record.skipped.find((s) => s.agent === 'codex')?.reason).toBe('not signed in or unavailable: [redacted]');
    expect(record.skipped.find((s) => s.agent === 'grok')?.reason).toBe('no models: [redacted]');
  });

  it('validates allowlisted agents, models, dispatchIds, and pool labels while preserving normal prose', () => {
    expect(sanitizeKnownAgentId('claude')).toBe('claude');
    expect(sanitizeKnownAgentId('sk-test-abcdef123456')).toBeUndefined();
    expect(sanitizeModelId('openai/gpt-6.1-sol')).toBe('openai/gpt-6.1-sol');
    expect(sanitizeModelId('xai-grok-4-fast')).toBe('xai-grok-4-fast');
    expect(sanitizeModelId('sk-model-large')).toBe('sk-model-large');
    expect(sanitizeModelId('npm_package_model')).toBe('npm_package_model');
    expect(sanitizeModelId('/private/Example Team/spec.txt')).toBeUndefined();
    expect(sanitizeModelId('codex//private/spec')).toBeUndefined();
    expect(sanitizeModelId('sk-ant-abcdef123456')).toBeUndefined();
    expect(sanitizeModelId('acct_1234567890')).toBeUndefined();
    expect(sanitizeDispatchId('ctx_1a2b3c4d5e6f')).toBe('ctx_1a2b3c4d5e6f');
    expect(sanitizeDispatchId(' ctx_1a2b3c4d5e6f ')).toBeUndefined();
    expect(sanitizeDispatchId('acct_1234567890')).toBeUndefined();
    expect(sanitizeDispatchId('C:\\Users\\Jane Doe\\x alice@example.com')).toBeUndefined();
    expect(sanitizeDispatchId('alice@example.com')).toBeUndefined();
    expect(sanitizeDispatchId('sk-live-abcdef123456')).toBeUndefined();
    expect(sanitizePoolName('bucket:Other Models')).toBe('Other Models');
    expect(sanitizePoolName('bucket:Gemini Models 5h')).toBe('Gemini Models 5h');
    expect(sanitizePoolName('bucket:Claude + GPT')).toBe('Claude + GPT');
    expect(sanitizePoolName('bucket:Gemini 3.5 Pro/Flash')).toBe('Gemini 3.5 Pro/Flash');
    expect(sanitizePoolName('bucket:Auto & Composer')).toBe('Auto & Composer');
    expect(sanitizePoolName('bucket:Basic models')).toBe('Basic models');
    expect(sanitizePoolName('bucket:acct_1234567890')).toBe('pool');
    expect(sanitizePoolName('bucket:alice@example.com')).toBe('pool');
    expect(sanitizePoolName('bucket:/Users/alice/pool')).toBe('pool');
    expect(sanitizeText('cost: standard ($4.00/M blended, maker price)')).toBe('cost: standard ($4.00/M blended, maker price)');
    expect(sanitizeText('does not support effort high (low/medium)')).toBe('does not support effort high (low/medium)');
    expect(sanitizeText('needs coding=high agentic=mid reasoning=low')).toBe('needs coding=high agentic=mid reasoning=low');
    expect(sanitizeText('not signed in or unavailable: the access token expired, sign in again')).toBe(
      'not signed in or unavailable: the access token expired, sign in again',
    );
    expect(sanitizeText('usage of codex is unknown: token limit reached for this window')).toBe(
      'usage of codex is unknown: token limit reached for this window',
    );
    expect(sanitizeText('basic models are available for this plan')).toBe('basic models are available for this plan');
    expect(sanitizeText('USE: opencode openai/gpt-6.1-sol with --use opencode/openai/gpt-6.1-sol')).toBe(
      'USE: opencode openai/gpt-6.1-sol with --use opencode/openai/gpt-6.1-sol',
    );
  });
});

describe('retention, self-cleaning, corruption, and lock safety', () => {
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

  it('prunes records older than maxDays on write, read, and clear --before', () => {
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW - 10 * DAY, retention, dir);
    recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW - 4 * DAY, retention, dir);
    expect(readHistoryState(dir).store.records).toHaveLength(2);

    // clear --before 20 days ago still prunes the 10-day-old record under 7-day default retention.
    const cleared = clearHistory(NOW - 20 * DAY, NOW, retention, dir);
    expect(cleared).toEqual({ removed: 1, removedByBefore: 0, removedByRetention: 1, remaining: 1 });
    expect(readHistoryState(dir).store.records.map((r) => r.at)).toEqual([NOW - 4 * DAY]);

    // Reading at NOW + 5 days (9 days after the remaining record) self-cleans it from disk.
    const read = readAndPruneHistory(NOW + 5 * DAY, retention, dir);
    expect(read.warning).toBeUndefined();
    expect(read.store.records).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, HISTORY_FILE), 'utf8')).records).toEqual([]);
  });

  it('sets aside a corrupt file as history.json.corrupt, preserves original if backup fails, and leaves newer versions untouched', () => {
    writeFileSync(join(dir, HISTORY_FILE), '{broken json');
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    const first = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, dir);
    expect(first.warning).toContain(CORRUPT_HISTORY_FILE);
    expect(readFileSync(join(dir, CORRUPT_HISTORY_FILE), 'utf8')).toBe('{broken json');
    expect(readHistoryState(dir).store.records).toHaveLength(1);

    // A second corruption overwrites the single .corrupt file; nothing accumulates.
    writeFileSync(join(dir, HISTORY_FILE), '{"version":"bad","records":[]}');
    const second = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW + 1_000, retention, dir);
    expect(second.warning).toContain(CORRUPT_HISTORY_FILE);
    expect(readFileSync(join(dir, CORRUPT_HISTORY_FILE), 'utf8')).toBe('{"version":"bad","records":[]}');
    expect(readdirSync(dir).sort()).toEqual([HISTORY_FILE, CORRUPT_HISTORY_FILE]);

    // If the backup copy target cannot be written (directory at .corrupt), preserve original corrupt file and warn.
    const failDir = mkdtempSync(join(tmpdir(), 'oc-history-corrupt-fail-'));
    try {
      writeFileSync(join(failDir, HISTORY_FILE), '{keep me');
      mkdirSync(join(failDir, CORRUPT_HISTORY_FILE));
      const res = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, failDir, { waitMs: 50 });
      expect(res.record).toBeUndefined();
      expect(res.warning).toContain('could not be backed up before reset');
      expect(readFileSync(join(failDir, HISTORY_FILE), 'utf8')).toBe('{keep me');
    } finally {
      rmSync(failDir, { recursive: true, force: true });
    }

    // A newer schema version is left untouched with a warning instead of reset.
    const futureDir = mkdtempSync(join(tmpdir(), 'oc-history-future-'));
    try {
      const futureText = '{"version":2,"enabledAt":123,"records":[]}';
      writeFileSync(join(futureDir, HISTORY_FILE), futureText);
      const read = readAndPruneHistory(NOW, retention, futureDir);
      expect(read.store.records).toEqual([]);
      expect(read.warning).toContain('newer format (version 2)');
      expect(readFileSync(join(futureDir, HISTORY_FILE), 'utf8')).toBe(futureText);
      expect(existsSync(join(futureDir, CORRUPT_HISTORY_FILE))).toBe(false);
    } finally {
      rmSync(futureDir, { recursive: true, force: true });
    }
  });

  it('reclaims dead-local, expired live-owner, and foreign-host stale locks, and sweeps orphaned temp files', () => {
    const env = machineEnv();
    const plan = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    // Live owner lock blocks past bounded wait without throwing.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: process.pid, host: hostname(), token: 'live', at: Date.now() }));
    const blocked = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, dir, { waitMs: 50 });
    expect(blocked.record).toBeUndefined();
    expect(blocked.warning).toContain('stayed locked');

    // Live owner lock older than liveOwnerMaxMs is taken over.
    const oldTime = new Date(Date.now() - 40_000);
    utimesSync(join(dir, HISTORY_LOCK_FILE), oldTime, oldTime);
    const liveTakeover = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW, retention, dir, { waitMs: 200, liveOwnerMaxMs: 1_000 });
    expect(liveTakeover.warning).toBeUndefined();
    expect(liveTakeover.record).toBeDefined();

    // Foreign-host stale lock older than staleMs is taken over.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: 1234, host: 'other-host.example', token: 'foreign', at: Date.now() - 30_000 }));
    utimesSync(join(dir, HISTORY_LOCK_FILE), oldTime, oldTime);
    const foreignTakeover = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW + 1_000, retention, dir, { waitMs: 200, staleMs: 1_000 });
    expect(foreignTakeover.warning).toBeUndefined();

    // Dead-process lock + orphaned temp file + old takeover dead lock are reclaimed/swept cleanly.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: 999999, host: hostname(), token: 'dead', at: Date.now() }));
    const orphanTmp = join(dir, `${HISTORY_FILE}.999999.deadbeef.tmp`);
    const orphanTakeover = join(dir, `${HISTORY_LOCK_FILE}.takeover.deadbeef.dead`);
    writeFileSync(orphanTmp, '{"stale":true}');
    writeFileSync(orphanTakeover, '');
    utimesSync(orphanTakeover, oldTime, oldTime);
    const recovered = recordDecision({ tier: 'daily' }, plan.decision, plan.selection, NOW + 2_000, retention, dir, { waitMs: 500 });
    expect(recovered.warning).toBeUndefined();
    expect(existsSync(orphanTmp)).toBe(false);
    expect(existsSync(orphanTakeover)).toBe(false);
    expect(readdirSync(dir)).toEqual([HISTORY_FILE]);

    // Errors during record construction (e.g. broken input) stay inside the warning boundary and never throw.
    const badDecision = null as unknown as Decision;
    const safeFail = recordDecision({ tier: 'daily' }, badDecision, undefined, NOW, retention, dir);
    expect(safeFail.record).toBeUndefined();
    expect(safeFail.warning).toContain('could not be recorded');
  });

  it('enforces lifecycle isolation, launch finality, dispatch uniqueness, and safe unmatched release', () => {
    const env = machineEnv();
    const p1 = planRoute({ tier: 'daily' }, env, DEFAULT_CONFIG);
    p1.decision.reservation = { id: 'rsv_aaaaaaaaaaaa', state: 'pending', buckets: [], expiresAt: NOW + 600_000 };
    const p2 = planRoute({ tier: 'advanced' }, env, DEFAULT_CONFIG);
    p2.decision.reservation = { id: 'rsv_bbbbbbbbbbbb', state: 'pending', buckets: [], expiresAt: NOW + 600_000 };

    recordDecision({ tier: 'daily' }, p1.decision, p1.selection, NOW, retention, dir);
    recordDecision({ tier: 'advanced' }, p2.decision, p2.selection, NOW + 1_000, retention, dir);

    // Unsafe dispatchId (path/email) is rejected from being persisted.
    recordVerifyLifecycle({ reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'C:\\Users\\Jane Doe\\x alice@example.com', launch: 'unknown' }, NOW + 1_500, retention, dir);
    expect(readHistoryState(dir).store.records[0].dispatchId).toBeNull();

    // Valid verify binds dispatch and sets terminal launch + outcome.
    expect(recordVerifyLifecycle({
      reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'ctx_1', launch: 'refused', outcome: 'failed-before-launch', endedAt: NOW + 2_000,
    }, NOW + 2_000, retention, dir)).toEqual({ updated: true });

    // Launch finality: refused cannot flip to confirmed.
    expect(recordVerifyLifecycle({ reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'ctx_1', launch: 'confirmed' }, NOW + 3_000, retention, dir)).toEqual({ updated: false });
    // Invalid dispatchId must not act as a wildcard on an already-bound record.
    expect(recordVerifyLifecycle({ reservationId: 'rsv_aaaaaaaaaaaa', dispatchId: 'acct_1234567890', launch: 'confirmed', outcome: 'completed' }, NOW + 3_100, retention, dir)).toEqual({ updated: false });
    expect(readHistoryState(dir).store.records[0]).toMatchObject({ launch: 'refused', outcome: 'failed-before-launch', endedAt: NOW + 2_000 });

    // Space-padded dispatchId is rejected without trimming into an existing record.
    expect(recordReleaseLifecycle({
      dispatchId: ' ctx_1 ', outcome: 'completed', endedAt: NOW + 3_500, matchedLedger: false,
    }, NOW + 3_500, retention, dir)).toEqual({ updated: false });

    // Unmatched release with reservation B + dispatch ctx_1 (already bound to A) must NOT bind or update B.
    expect(recordReleaseLifecycle({
      reservationId: 'rsv_bbbbbbbbbbbb', dispatchId: 'ctx_1', outcome: 'completed', endedAt: NOW + 4_000, matchedLedger: false,
    }, NOW + 4_000, retention, dir)).toEqual({ updated: false });
    // Unmatched release with reservation B + brand-new dispatch ctx_new must NOT invent a binding on B.
    expect(recordReleaseLifecycle({
      reservationId: 'rsv_bbbbbbbbbbbb', dispatchId: 'ctx_new', outcome: 'completed', endedAt: NOW + 4_000, matchedLedger: false,
    }, NOW + 4_000, retention, dir)).toEqual({ updated: false });
    expect(readHistoryState(dir).store.records[1]).toMatchObject({ reservationId: 'rsv_bbbbbbbbbbbb', dispatchId: null, outcome: null, endedAt: null });

    // Matched release with an unsafe dispatchId still records outcome/endedAt by reservationId and skips only the binding.
    expect(recordReleaseLifecycle({
      reservationId: 'rsv_bbbbbbbbbbbb', dispatchId: 'acct_1234567890', outcome: 'completed', endedAt: NOW + 4_500, matchedLedger: true,
    }, NOW + 4_500, retention, dir)).toEqual({ updated: true });
    expect(readHistoryState(dir).store.records[1]).toMatchObject({ reservationId: 'rsv_bbbbbbbbbbbb', dispatchId: null, outcome: 'completed', endedAt: NOW + 4_500 });
  });

  it('prunes pure lists deterministically and inspects malformed and out-of-range-epoch entries cleanly', () => {
    const env = withPool(machineEnv(), 'claude', 'weekly', { usedPercent: 100 });
    const plan = planRoute({ tier: 'daily', agents: ['claude'] }, env, DEFAULT_CONFIG);
    const r1 = buildHistoryRecord({ tier: 'daily', agents: ['claude'] }, plan.decision, plan.selection, NOW - 2_000, 'dec_1');
    const r2 = buildHistoryRecord({ tier: 'daily', agents: ['claude'] }, plan.decision, plan.selection, NOW - 1_000, 'dec_2');
    const outOfRange = { ...r2, id: 'dec_bad_epoch', at: 1e20 };
    expect(pruneRecords([r2, r1], NOW, { maxRecords: 1, maxDays: 7 }).map((r) => r.id)).toEqual(['dec_2']);
    const parsed = inspectHistory(JSON.stringify({ version: 1, enabledAt: NOW, records: [r1, r1, outOfRange, { bad: true }, r2] }));
    expect(parsed.corrupt).toBeUndefined();
    expect(parsed.store.records.map((r) => r.id)).toEqual(['dec_1', 'dec_2']);
    expect(inspectHistory(JSON.stringify({ version: 1, enabledAt: 1e20, records: [] })).corrupt).toContain('enabledAt');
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
