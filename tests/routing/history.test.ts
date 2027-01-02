import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import {
  buildHistoryRecord, clearHistory, CORRUPT_HISTORY_FILE, HISTORY_FILE, HISTORY_LOCK_FILE, inspectHistory,
  pruneRecords, readAndPruneHistory, readHistoryState, recordWorkerHistory, sanitizeDispatchId,
  sanitizeKnownAgentId, sanitizeModelId, type HistoryInput,
} from '../../src/routing/history.js';
import { NOW } from '../helpers/env.js';

const DAY = 86_400_000;
const retention = DEFAULT_CONFIG.history;
let dir: string;

const sample = (overrides: Partial<HistoryInput> = {}): HistoryInput => ({
  dispatchId: 'ctx_a1b2c3d4e5f6',
  agent: 'codex',
  model: 'gpt-6.1-sol',
  effort: 'medium',
  at: NOW,
  needs: { coding: 'mid', agentic: 'low', reasoning: 'low' },
  demand: 'mid',
  ...overrides,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oc-history-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('record validation and lean schema', () => {
  it('builds a 7-field structured record and rejects unsafe or malformed identifiers', () => {
    const rec = buildHistoryRecord(sample());
    expect(rec).toEqual({
      dispatchId: 'ctx_a1b2c3d4e5f6',
      agent: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'medium',
      at: NOW,
      needs: { coding: 'mid', agentic: 'low', reasoning: 'low' },
      demand: 'mid',
    });
    expect(Object.keys(rec!).sort()).toEqual(['agent', 'at', 'demand', 'dispatchId', 'effort', 'model', 'needs']);

    expect(buildHistoryRecord(sample({ effort: null, needs: null, demand: null }))).toEqual({
      dispatchId: 'ctx_a1b2c3d4e5f6',
      agent: 'codex',
      model: 'gpt-6.1-sol',
      effort: null,
      at: NOW,
      needs: null,
      demand: null,
    });

    expect(sanitizeKnownAgentId('claude')).toBe('claude');
    expect(sanitizeKnownAgentId('sk-test-abcdef123456')).toBeUndefined();
    expect(sanitizeModelId('openai/gpt-6.1-sol')).toBe('openai/gpt-6.1-sol');
    expect(sanitizeModelId('xai-grok-4-fast')).toBe('xai-grok-4-fast');
    expect(sanitizeModelId('sk-model-large')).toBe('sk-model-large');
    expect(sanitizeModelId('npm_package_model')).toBe('npm_package_model');
    expect(sanitizeModelId('/Users/alice/evil-model')).toBeUndefined();
    expect(sanitizeModelId('sk-ant-abcdef123456')).toBeUndefined();
    expect(sanitizeModelId('acct_1234567890')).toBeUndefined();
    expect(sanitizeDispatchId('ctx_1a2b3c4d5e6f')).toBe('ctx_1a2b3c4d5e6f');
    expect(sanitizeDispatchId(' ctx_1a2b3c4d5e6f ')).toBeUndefined();
    expect(sanitizeDispatchId('C:\\Users\\Jane Doe\\x')).toBeUndefined();
    expect(sanitizeDispatchId('alice@example.com')).toBeUndefined();
    expect(sanitizeDispatchId('acct_1234567890')).toBeUndefined();
    expect(sanitizeDispatchId('sk-live-abcdef123456')).toBeUndefined();

    expect(buildHistoryRecord(sample({ dispatchId: 'C:\\Users\\Jane Doe\\x' }))).toBeUndefined();
    expect(buildHistoryRecord(sample({ agent: 'unknown-agent' }))).toBeUndefined();
    expect(buildHistoryRecord(sample({ model: '/etc/passwd' }))).toBeUndefined();
    expect(buildHistoryRecord(sample({ at: 1e20 }))).toBeUndefined();
  });

  it('writes once per dispatchId and never mutates an existing record', () => {
    const first = recordWorkerHistory(sample({ dispatchId: 'ctx_one', model: 'gpt-6.1-sol', at: NOW }), NOW, retention, dir);
    expect(first.record?.dispatchId).toBe('ctx_one');
    expect(first.warning).toBeUndefined();

    const dup = recordWorkerHistory(sample({ dispatchId: 'ctx_one', model: 'gpt-6.1-terra', at: NOW + 5_000 }), NOW + 5_000, retention, dir);
    expect(dup).toEqual({});
    expect(readHistoryState(dir).store.records).toEqual([first.record]);
  });
});

describe('retention, self-cleaning, corruption, and lock safety', () => {
  it('prunes by count and removes dropped records from disk', () => {
    for (let i = 0; i < 6; i++) {
      const res = recordWorkerHistory(sample({ dispatchId: `ctx_${i}`, at: NOW + i * 1_000 }), NOW + i * 1_000, { maxRecords: 3, maxDays: 7 }, dir);
      expect(res.warning).toBeUndefined();
    }
    const onDisk = JSON.parse(readFileSync(join(dir, HISTORY_FILE), 'utf8'));
    expect(onDisk.records).toHaveLength(3);
    expect(onDisk.records.map((r: { dispatchId: string }) => r.dispatchId)).toEqual(['ctx_3', 'ctx_4', 'ctx_5']);
  });

  it('prunes records older than maxDays on write, read, and clear --before', () => {
    recordWorkerHistory(sample({ dispatchId: 'ctx_old', at: NOW - 10 * DAY }), NOW - 10 * DAY, retention, dir);
    recordWorkerHistory(sample({ dispatchId: 'ctx_recent', at: NOW - 4 * DAY }), NOW - 4 * DAY, retention, dir);
    expect(readHistoryState(dir).store.records).toHaveLength(2);

    // clear --before 20 days ago still prunes the 10-day-old record under 7-day default retention.
    const cleared = clearHistory(NOW - 20 * DAY, NOW, retention, dir);
    expect(cleared).toEqual({ removed: 1, removedByBefore: 0, removedByRetention: 1, remaining: 1 });
    expect(readHistoryState(dir).store.records.map((r) => r.dispatchId)).toEqual(['ctx_recent']);

    // Reading at NOW + 5 days (9 days after ctx_recent) self-cleans it from disk.
    const read = readAndPruneHistory(NOW + 5 * DAY, retention, dir);
    expect(read.warning).toBeUndefined();
    expect(read.store.records).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, HISTORY_FILE), 'utf8')).records).toEqual([]);
  });

  it('sets aside a corrupt file as history.json.corrupt, preserves original if backup fails, and leaves newer versions untouched', () => {
    writeFileSync(join(dir, HISTORY_FILE), '{broken json');
    const first = recordWorkerHistory(sample({ dispatchId: 'ctx_1' }), NOW, retention, dir);
    expect(first.warning).toContain(CORRUPT_HISTORY_FILE);
    expect(readFileSync(join(dir, CORRUPT_HISTORY_FILE), 'utf8')).toBe('{broken json');
    expect(readHistoryState(dir).store.records).toHaveLength(1);

    // A second corruption overwrites the single .corrupt file; nothing accumulates.
    writeFileSync(join(dir, HISTORY_FILE), '{"version":"bad","records":[]}');
    const second = recordWorkerHistory(sample({ dispatchId: 'ctx_2', at: NOW + 1_000 }), NOW + 1_000, retention, dir);
    expect(second.warning).toContain(CORRUPT_HISTORY_FILE);
    expect(readFileSync(join(dir, CORRUPT_HISTORY_FILE), 'utf8')).toBe('{"version":"bad","records":[]}');
    expect(readdirSync(dir).sort()).toEqual([HISTORY_FILE, CORRUPT_HISTORY_FILE]);

    // If the backup copy target cannot be written (directory at .corrupt), preserve original corrupt file and warn.
    const failDir = mkdtempSync(join(tmpdir(), 'oc-history-corrupt-fail-'));
    try {
      writeFileSync(join(failDir, HISTORY_FILE), '{keep me');
      mkdirSync(join(failDir, CORRUPT_HISTORY_FILE));
      const res = recordWorkerHistory(sample({ dispatchId: 'ctx_3' }), NOW, retention, failDir, { waitMs: 50 });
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

  it('reclaims dead-local, expired live-owner, and foreign-host stale locks, and sweeps orphaned temp/dead files', () => {
    // Live owner lock blocks past bounded wait without throwing.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: process.pid, host: hostname(), token: 'live', at: Date.now() }));
    const blocked = recordWorkerHistory(sample({ dispatchId: 'ctx_blocked' }), NOW, retention, dir, { waitMs: 50 });
    expect(blocked.record).toBeUndefined();
    expect(blocked.warning).toContain('stayed locked');

    // Live owner lock older than liveOwnerMaxMs is taken over.
    const oldTime = new Date(Date.now() - 40_000);
    utimesSync(join(dir, HISTORY_LOCK_FILE), oldTime, oldTime);
    const liveTakeover = recordWorkerHistory(sample({ dispatchId: 'ctx_live' }), NOW, retention, dir, { waitMs: 200, liveOwnerMaxMs: 1_000 });
    expect(liveTakeover.warning).toBeUndefined();
    expect(liveTakeover.record?.dispatchId).toBe('ctx_live');

    // Foreign-host stale lock older than staleMs is taken over.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: 1234, host: 'other-host.example', token: 'foreign', at: Date.now() - 30_000 }));
    utimesSync(join(dir, HISTORY_LOCK_FILE), oldTime, oldTime);
    const foreignTakeover = recordWorkerHistory(sample({ dispatchId: 'ctx_foreign', at: NOW + 1_000 }), NOW + 1_000, retention, dir, { waitMs: 200, staleMs: 1_000 });
    expect(foreignTakeover.warning).toBeUndefined();

    // Dead-process lock + orphaned temp file + old takeover dead lock are reclaimed/swept cleanly.
    writeFileSync(join(dir, HISTORY_LOCK_FILE), JSON.stringify({ pid: 999999, host: hostname(), token: 'dead', at: Date.now() }));
    const orphanTmp = join(dir, `${HISTORY_FILE}.999999.deadbeef.tmp`);
    const orphanTakeover = join(dir, `${HISTORY_LOCK_FILE}.takeover.deadbeef.dead`);
    writeFileSync(orphanTmp, '{"stale":true}');
    writeFileSync(orphanTakeover, '');
    utimesSync(orphanTakeover, oldTime, oldTime);
    const recovered = recordWorkerHistory(sample({ dispatchId: 'ctx_recovered', at: NOW + 2_000 }), NOW + 2_000, retention, dir, { waitMs: 500 });
    expect(recovered.warning).toBeUndefined();
    expect(existsSync(orphanTmp)).toBe(false);
    expect(existsSync(orphanTakeover)).toBe(false);
    expect(readdirSync(dir)).toEqual([HISTORY_FILE]);
  });

  it('prunes pure lists deterministically and drops malformed, duplicate, and out-of-range-epoch entries', () => {
    const r1 = buildHistoryRecord(sample({ dispatchId: 'ctx_1', at: NOW - 2_000 }))!;
    const r2 = buildHistoryRecord(sample({ dispatchId: 'ctx_2', at: NOW - 1_000 }))!;
    const outOfRange = { ...r2, dispatchId: 'ctx_bad_epoch', at: 1e20 };
    expect(pruneRecords([r2, r1], NOW, { maxRecords: 1, maxDays: 7 }).map((r) => r.dispatchId)).toEqual(['ctx_2']);
    const parsed = inspectHistory(JSON.stringify({ version: 1, enabledAt: NOW, records: [r1, r1, outOfRange, { bad: true }, r2] }));
    expect(parsed.corrupt).toBeUndefined();
    expect(parsed.store.records.map((r) => r.dispatchId)).toEqual(['ctx_1', 'ctx_2']);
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
    const cache = join(dir, 'cache');
    mkdirSync(cache);
    writeFileSync(join(cache, HISTORY_LOCK_FILE), JSON.stringify({ pid: 999999, host: hostname(), token: 'deadlock', at: Date.now() }));

    const worker = join(dir, 'history-worker.mjs');
    writeFileSync(worker, [
      'const [moduleUrl, cacheDir, nowStr, startAtStr, tag] = process.argv.slice(2);',
      'const { recordWorkerHistory } = await import(moduleUrl);',
      'const now = Number(nowStr);',
      'const startAt = Number(startAtStr);',
      'if (startAt - Date.now() > 40) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startAt - Date.now() - 40);',
      'while (Date.now() < startAt) { /* synchronize start */ }',
      'const res = recordWorkerHistory({ dispatchId: `ctx_worker_${tag}`, agent: "codex", model: "gpt-6.1-sol", effort: "medium", at: now + Number(tag), needs: { coding: "mid", agentic: "low", reasoning: "low" }, demand: "mid" }, now + Number(tag), { maxRecords: 50, maxDays: 7 }, cacheDir);',
      'process.stdout.write(JSON.stringify({ dispatchId: res.record?.dispatchId ?? null, warning: res.warning ?? null }));',
    ].join('\n'));

    const moduleUrl = new URL('../../src/routing/history.ts', import.meta.url).href;
    const startAt = Date.now() + 1_200;
    const results = await Promise.all(
      Array.from({ length: PROCESSES }, (_, tag) => run<{ dispatchId: string | null; warning: string | null }>(
        worker, moduleUrl, cache, String(NOW), String(startAt), String(tag),
      )),
    );

    expect(results.every((r) => r.dispatchId !== null && r.warning === null), JSON.stringify(results)).toBe(true);
    const parsed = inspectHistory(readFileSync(join(cache, HISTORY_FILE), 'utf8'));
    expect(parsed.corrupt).toBeUndefined();
    expect(parsed.store.records).toHaveLength(PROCESSES);
    expect(parsed.store.records.map((r) => r.dispatchId).sort()).toEqual(
      Array.from({ length: PROCESSES }, (_, tag) => `ctx_worker_${tag}`).sort(),
    );
    expect(readdirSync(cache)).toEqual([HISTORY_FILE]);
  }, 60_000);
});
