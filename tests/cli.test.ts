import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTextFile } from '../src/placements/agents/deps.js';
import { fakeDeps, fakeRunner, fixture, NOW, orcaDownRunner, orcaFixture, runner } from './helpers/fakes.js';
import { createHash } from 'node:crypto';
import { EVIDENCE_MANIFEST_URL } from '../src/evidence/source.js';
import type { Runner } from '../src/system/run.js';
import { main, type MainDeps } from '../src/cli.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { DEMAND_EFFORT } from '../src/routing/effort.js';
import { VERSION } from '../src/version.js';
import { configPath } from '../src/paths.js';
import { writeRejections } from '../src/routing/rejections.js';

const deps: MainDeps = fakeDeps;

let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const out = () => stdout.join('\n');
const err = () => stderr.join('\n');
const savedHome = process.env.ORCACOMPASS_HOME;

beforeEach(() => {
  process.env.ORCACOMPASS_HOME = mkdtempSync(join(tmpdir(), 'oc-cli-'));
  // homedir() follows these variables, so this synthetic cache fails any test that reaches past the fake machine.
  const ambientHome = mkdtempSync(join(tmpdir(), 'oc-ambient-home-'));
  mkdirSync(join(ambientHome, '.grok'));
  writeFileSync(join(ambientHome, '.grok', 'models_cache.json'), JSON.stringify({ models: { 'grok-4.7': { info: { id: 'grok-4.7' } } } }));
  vi.stubEnv('HOME', ambientHome);
  vi.stubEnv('USERPROFILE', ambientHome);
  stdout = [];
  stderr = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (savedHome === undefined) delete process.env.ORCACOMPASS_HOME;
  else process.env.ORCACOMPASS_HOME = savedHome;
});

describe('metadata output', () => {
  it.each(['status', 'refresh', 'tiers', 'ranking', 'route'])('%s omits the retired data providers from text and JSON', async (command) => {
    const args = command === 'route' ? [command, '--tier', 'daily'] : [command];
    expect(await main(args, io, deps)).toBe(0);
    expect(out()).not.toMatch(/models\.dev|model index/i);
    stdout = [];
    expect(await main([...args, '--json'], io, deps)).toBe(0);
    expect(out()).not.toMatch(/models\.dev|model index/i);
  });
});

describe('route', () => {
  it('caps need skips by model in text while retaining every JSON skip and other diagnostics', async () => {
    writeFileSync(configPath(), JSON.stringify({ banModels: ['gpt-6.1-terra'] }));
    expect(await main(['route', '--tier', 'frontier', '--json'], io, deps)).toBe(0);
    const decision = JSON.parse(out());
    const needSkips = decision.skipped.filter((s: { reason: string }) => /^(below need on |unranked:)/.test(s.reason));
    const models = new Set(needSkips.map((s: { agent: string; model: string }) => `${s.agent} ${s.model}`));
    expect(models.size).toBeGreaterThan(6);
    expect(needSkips.filter((s: { agent: string; model: string }) => s.agent === 'claude' && s.model === 'claude-haiku-5-5')).toHaveLength(3);
    stdout = [];
    expect(await main(['route', '--tier', 'frontier'], io, deps)).toBe(0);
    const line = out().split('\n').find((s) => s.trimStart().startsWith('skipped:'))!;
    expect(line).toBeDefined();
    expect(line.match(/\((?:below need on |unranked:)/g)).toHaveLength(6);
    expect(line).toContain(`… ${models.size - 6} more (route --json lists them)`);
    // Raw evidence replaces the hint nudge; the refreshed snapshot uses the spec's raw-score cuts.
    expect(line).toContain('claude claude-haiku-5-5 (below need on coding 68.4 < 82, agentic 53.5 < 80, reasoning 74.6 < 89)');
    for (const skip of decision.skipped.filter((s: { reason: string }) => !/^(below need on |unranked:)/.test(s.reason))) {
      expect(line).toContain(`${skip.agent}${skip.model ? ` ${skip.model}` : ''} (${skip.reason})`);
    }
    expect(line).toContain('banned by you');
  });
  it.each([
    'coding=high,agentic=mid', 'coding=high,agentic=mid,reasoning=low,coding=min',
    'coding=huge,agentic=mid,reasoning=low', 'coding = high, agentic=mid,reasoning=low',
    'CODING=high,agentic=mid,reasoning=low', 'coding=High,agentic=mid,reasoning=LOW',
  ])('rejects malformed --need %s with usage', async (need) => {
    expect(await main(['route', '--need', need], io, deps)).toBe(1);
    expect(err()).toMatch(/must name all three axes/);
    expect(err()).toContain('usage: orcacompass');
    expect(stdout).toEqual([]);
  });

  it('accepts reordered needs, preserves quality and sources, and reserves the route', async () => {
    expect(await main(['route', '--need', 'reasoning=low,coding=high,agentic=mid', '--json'], io, deps)).toBe(0);
    const d = JSON.parse(out());
    expect(d).toMatchObject({ needs: { coding: 'high', agentic: 'mid', reasoning: 'low' }, needsSource: 'need', evidenceSource: 'snapshot', scoreSource: 'snapshot', catalogSource: 'snapshot', placementsBuiltAt: NOW });
    // The refreshed snapshot's Frontier coding cut is 82 on raw evidence.
    for (const quality of [d.quality, ...d.alternatives.map((a: { quality: unknown }) => a.quality)]) {
      expect(quality.axes.coding).toMatchObject({ score: expect.any(Number), band: expect.any(String), evidence: expect.any(String), benchmarks: expect.any(Number), need: 'high', cut: 82 });
    }
    const { reservations } = JSON.parse(readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'reservations.json'), 'utf8'));
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toMatchObject({ id: d.reservation.id, state: 'pending', agent: d.route.agent, model: d.route.model, createdAt: NOW });
    expect(d.reservation.buckets.map((b: { bucket: string }) => b.bucket)).toEqual(d.quota.buckets.map((b: { id: string }) => b.id));
  });

  it('requires exactly one of need and tier', async () => {
    expect(await main(['route'], io, deps)).toBe(1);
    expect(err()).toContain('--need is required (or --tier as a shorthand)');
    stderr = [];
    expect(await main(['route', '--tier', 'daily', '--need', 'coding=low,agentic=low,reasoning=low'], io, deps)).toBe(1);
    expect(err()).toContain('use either --need or --tier, not both');
  });

  it('warns once for each removed config key during routing', async () => {
    writeFileSync(configPath(), JSON.stringify({ scoreWeight: 0.5, modelsDevTtlHours: 12 }));
    expect(await main(['route', '--tier', 'light', '--json'], io, deps)).toBe(0);
    expect(stderr.filter((s) => s.startsWith('warning: scoreWeight is no longer used'))).toHaveLength(1);
    expect(stderr.filter((s) => s.startsWith('warning: modelsDevTtlHours is no longer used'))).toHaveLength(1);
  });
  it.each([
    { agent: 'cursor', exe: 'cursor-agent', listing: 'gpt-6.1-sol-high - Example\n', model: 'gpt-6.1-sol-high', base: 'gpt-6.1-sol', effort: undefined },
    { agent: 'antigravity', exe: 'agy', listing: 'gemini-3.8-flash-high\tExample\n', model: 'gemini-3.8-flash-high', base: 'gemini-3.8-flash', effort: undefined },
    { agent: 'grok', exe: 'grok', listing: 'Available models:\n  * grok-4.7\n', model: 'grok-4.7', base: 'grok-4.7', effort: 'high' },
    { agent: 'opencode', exe: 'opencode', listing: 'openai/gpt-6.1-sol\n', model: 'openai/gpt-6.1-sol', base: 'gpt-6.1-sol', effort: undefined },
  ])('passes $agent command output through JSON cache, status and launch arguments', async ({ agent, exe, listing, model, base, effort }) => {
    writeFileSync(configPath(), JSON.stringify({ allowAgents: [agent], tierOverrides: { [base]: 'daily' }, cursorAuto: false }));
    const calls: string[][] = [];
    let offline = false;
    const testDeps: MainDeps = {
      ...deps, readFile: readTextFile, find: (name) => name === exe ? `/fake/bin/${exe}` : undefined,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return args[0] === 'models' && !offline
          ? { code: 0, stdout: listing, stderr: '' }
          : { code: 1, stdout: '', stderr: 'offline' };
      },
    };
    const args = ['route', '--tier', 'light', '--agent', agent, ...(agent === 'opencode' ? [] : ['--effort', 'high']), '--json'];
    expect(await main(args, io, testDeps)).toBe(0);
    const live = JSON.parse(out());
    expect(live.route, JSON.stringify(live)).toEqual({ agent, model, effort: effort ?? null });
    expect(live.launch).toBe(`orca orchestration worker-start --spec "<task>" --agent ${agent} --model ${model}${effort ? ` --effort ${effort}` : ''}`);
    expect(calls).toContainEqual([`/fake/bin/${exe}`, 'models']);
    const saved = JSON.parse(readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', `${agent}-models.json`), 'utf8'));
    expect(saved).toMatchObject({ schemaVersion: 1, agent, fetchedAt: NOW, models: [{ id: model }] });
    offline = true;
    stdout = [];
    expect(await main(args, io, testDeps)).toBe(0);
    expect(JSON.parse(out()).route).toEqual(live.route);
    expect(JSON.parse(out()).launch).toBe(live.launch);
    stdout = [];
    expect(await main(['status', '--json'], io, testDeps)).toBe(0);
    // The listing command did not run again: the fresh placement table carries the model.
    expect(calls.filter((c) => c[1] === 'models')).toHaveLength(1);
    expect(JSON.parse(out()).agents.find((a: { agent: string }) => a.agent === agent)).toMatchObject({ models: 1 });
  });

  it('returns the coordinator tier reason in JSON and text without changing selection', async () => {
    const reason = 'Local endpoint change with clear acceptance tests.';
    const args = ['route', '--tier', 'daily', '--tier-reason', reason];
    expect(await main([...args, '--json'], io, deps)).toBe(0);
    const explained = JSON.parse(out());
    expect(explained.tierReason).toBe(reason);
    expect(explained.reasons).toContain(`task tier daily: ${reason}`);
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(out()).route).toEqual(explained.route);
    stdout = [];
    expect(await main(args, io, deps)).toBe(0);
    expect(out()).toContain(reason);
    expect(await main(['route', '--tier', 'daily', '--tier-reason', '  '], io, deps)).toBe(1);
  });
  it('prints one JSON document with the decision, launch command and catalog source', async () => {
    const code = await main(['route', '--tier', 'frontier', '--json'], io, deps);
    expect(code).toBe(0);
    const d = JSON.parse(out());
    expect(d).toMatchObject({ status: 'ok', catalogSource: 'snapshot', scoreSource: 'snapshot' });
    // Every window is 60% elapsed: Cursor's Other Models bucket scores highest (6.25% used), ahead of Codex (20%) and Claude (50%).
    expect(d.route).toEqual({ agent: 'cursor', model: 'claude-opus-5-5-high', effort: null });
    expect(d.launch).toBe('orca orchestration worker-start --spec "<task>" --agent cursor --model claude-opus-5-5-high');
    expect(d.quota).toMatchObject({ status: 'available', binding: expect.stringMatching(/^cursor:[0-9a-f]{12}:bucket:other models$/), score: 53.75, remaining: 93.75 });
    expect(d.buckets.map((b: { agent: string; pool: string; reported: number }) => `${b.agent} ${b.pool} ${b.reported}`)).toContain('claude fableWeekly 75');
    expect(d.skipped.some((x: { agent: string }) => x.agent === 'gemini')).toBe(false);
    // Orca's "unavailable" outranks "not installed".
    expect(d.skipped).toContainEqual({ agent: 'grok', reason: 'not signed in or unavailable: Not signed in to Grok — run grok login' });
    // Muse is routed from its built-in lineup, so its models are weighed one by one.
    expect(d.skipped).toContainEqual(expect.objectContaining({ agent: 'muse', model: 'muse-wonder-1.0' }));
  });

  it('prints a compact text decision', async () => {
    expect(await main(['route', '--tier', 'daily'], io, deps)).toBe(0);
    const lines = out().split('\n');
    // Sonnet competes at standard cost, on the bucket with the highest pace score.
    expect(lines[0]).toBe('daily → cursor · claude-sonnet-5-5-medium (high confidence)');
    expect(lines.slice(1, -1).every((l) => l.startsWith('  '))).toBe(true);
    expect(lines[1]).toBe('  cursor claude-sonnet-5-5-medium: Other Models 6.25% reported + 1.5 pp for this worker = 7.75% prospective (available), 60% of the window elapsed, score +53.75, resets in 12d');
    expect(lines.at(-2)).toMatch(/^ {2}reserved rsv_[0-9a-f]{12}: Other Models \+1\.5 pp; after worker-start run: orcacompass verify --dispatch <id> --reservation rsv_[0-9a-f]{12}$/);
    expect(lines.at(-1)).toBe('orca orchestration worker-start --spec "<task>" --agent cursor --model claude-sonnet-5-5-medium');
  });

  it('heads the text decision with the tier that was asked for and names the cost tier on its own line', async () => {
    // An Advanced job that a standard-cost model covers: the head is the request, never the cost.
    expect(await main(['route', '--tier', 'advanced', '--agent', 'codex', '--dry-run'], io, deps)).toBe(0);
    const lines = out().split('\n');
    expect(lines[0]).toBe('advanced → codex · gpt-6.1-sol · medium (high confidence)');
    expect(lines).toContain('  cost: standard ($4.00/M blended, maker price)');
    expect(out()).not.toMatch(/^(economy|standard|premium|xpremium) →/m);
  });

  it('passes agent, exclude-agent, effort and no-downgrade through to the router', async () => {
    await main(['route', '--tier', 'frontier', '--agent', 'claude', '--effort', 'max', '--json'], io, deps);
    expect(JSON.parse(out()).route).toEqual({ agent: 'claude', model: 'claude-opus-5-5', effort: 'max' });
    stdout = [];
    await main(['route', '--tier', 'frontier', '--exclude-agent', 'cursor', '--exclude-agent', 'codex', '--json'], io, deps);
    expect(JSON.parse(out()).route.agent).toBe('claude');
    stdout = [];
    await main(['route', '--tier', 'advanced', '--agent', 'codex', '--no-downgrade', '--json'], io, deps);
    // Sol covers Advanced needs at Daily cost; a cheaper covering pick is not a downgrade.
    expect(JSON.parse(out())).toMatchObject({ status: 'ok', tier: 'standard', requestedTier: 'advanced', upgraded: false, downgraded: false, route: { agent: 'codex', model: 'gpt-6.1-sol' } });
  });

  it('routes cursor-only Daily to a named model', async () => {
    await main(['route', '--tier', 'daily', '--agent', 'cursor', '--json'], io, deps);
    const d = JSON.parse(out());
    expect(d).toMatchObject({ route: { agent: 'cursor', model: 'claude-sonnet-5-5-medium', effort: null }, launchArgs: ['--agent', 'cursor', '--model', 'claude-sonnet-5-5-medium'], confidence: 'high' });
  });

  it('routes on with a warning and a suggestion for an unknown agent id', async () => {
    expect(await main(['route', '--tier', 'daily', '--exclude-agent', 'cursor-agent', '--json'], io, deps)).toBe(0);
    const d = JSON.parse(out());
    expect(d.status).toBe('ok');
    expect(d.warnings).toContain('unknown agent "cursor-agent" in --exclude-agent: nothing excluded for it (did you mean cursor?)');

    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'Cusor', '--json'], io, deps)).toBe(0);
    const only = JSON.parse(out());
    expect(only.status).toBe('none');
    expect(only.warnings).toContain('unknown agent "Cusor" in --agent: not routed (did you mean cursor?)');

    stdout = [];
    await main(['route', '--tier', 'daily', '--agent', 'claude', '--agent', 'zzz', '--json'], io, deps);
    const mixed = JSON.parse(out());
    expect(mixed.route.agent).toBe('claude');
    expect(mixed.warnings.join('\n')).toMatch(/unknown agent "zzz" in --agent: not routed \(known: claude, codex/);
  });

  it('exits 1 on usage errors', async () => {
    expect(await main(['route', '--tier', 'huge'], io, deps)).toBe(1);
    expect(err()).toMatch(/tier/);
    expect(await main(['route'], io, deps)).toBe(1);
    expect(await main(['route', '--tier', 'daily', '--effort', 'turbo'], io, deps)).toBe(1);
    expect(await main(['route', '--tier', 'daily', '--bogus'], io, deps)).toBe(1);
    expect(await main(['launch'], io, deps)).toBe(1);
    expect(await main([], io, deps)).toBe(1);
    expect(stdout).toEqual([]);
  });

  it.each([
    ['low', 'low'], ['mid', 'mid'], ['high', 'high'], ['top', 'top'], ['MID', 'mid'], [' Top ', 'top'],
    // The names before the rename, which a Skill installed then still sends.
    ['moderate', 'mid'], ['exceptional', 'top'], ['Moderate', 'mid'], ['EXCEPTIONAL', 'top'],
  ] as const)('reads --demand %s as the %s demand', async (given, demand) => {
    expect(await main(['route', '--tier', 'daily', '--agent', 'claude', '--demand', given, '--dry-run', '--json'], io, deps)).toBe(0);
    const d = JSON.parse(out());
    expect(d.status).toBe('ok');
    expect(d.effort).toMatchObject({ source: 'demand', demand, policy: 'balanced', target: DEMAND_EFFORT.balanced[demand] });
    expect(d.reasons.join('\n')).toContain(`from ${demand} effort demand (balanced policy)`);
  });

  it.each(['medium', 'min', 'xhigh', 'frontier', 'bogus', '', '   '])('rejects --demand "%s" and names the four demands', async (given) => {
    expect(await main(['route', '--tier', 'daily', '--demand', given], io, deps)).toBe(1);
    expect(err()).toContain(`unknown demand "${given}" (expected low, mid, high, top)`);
    expect(err()).not.toMatch(/moderate|exceptional/);
    expect(stdout).toEqual([]);
  });

  it('lists the four demands in the help text', async () => {
    expect(await main(['--help'], io, deps)).toBe(0);
    expect(out()).toContain('[--demand <low|mid|high|top>]');
  });

  it('still answers with low confidence when Orca is not reachable', async () => {
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...deps, run: orcaDownRunner })).toBe(0);
    const d = JSON.parse(out());
    expect(d.status).toBe('ok');
    expect(d.confidence).toBe('low');
    expect(d.reasons[0]).toMatch(/usage unknown/);
  });

  it('exits 2 with a one-line config error for malformed config.json', async () => {
    writeFileSync(configPath(), '{bad');
    expect(await main(['route', '--tier', 'light'], io, deps)).toBe(2);
    expect(err()).toMatch(/^config error: .*config\.json/);
    expect(err()).not.toMatch(/\n\s+at /);
    expect(stdout).toEqual([]);
  });
});

describe('status', () => {
  it('warns in status and route when the evidence is older than the bundled snapshot', async () => {
    // A manifest that dates the bundled snapshot after its contents stands in for a damaged install.
    const bundledManifest = join(process.env.ORCACOMPASS_HOME!, 'bundled-manifest.json');
    writeFileSync(bundledManifest, JSON.stringify({ schemaVersion: 1, generatedAt: '2099-01-01T00:00:00Z', sha256: '0'.repeat(64), bytes: 1 }));
    const behind = { ...deps, bundled: new URL('./fixtures/evidence-mini.json', import.meta.url), bundledManifest };
    const warning = 'evidence of 2026-11-10 is older than the snapshot bundled with this release (2099-01-01); run orcacompass refresh';
    expect(await main(['status'], io, behind)).toBe(0);
    expect(out().split('\n')[1]).toBe(`  warning: ${warning}`);
    stdout = [];
    expect(await main(['status', '--json'], io, behind)).toBe(0);
    expect(JSON.parse(out()).evidenceWarning).toBe(warning);
    stdout = [];
    expect(await main(['route', '--tier', 'light', '--json'], io, behind)).toBe(0);
    expect(JSON.parse(out()).warnings).toContain(warning);
    stdout = [];
    expect(await main(['status', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(out()).evidenceWarning).toBeNull();
  });
  it('reports evidence, thresholds and reservations without legacy score metadata', async () => {
    expect(await main(['status', '--json'], io, deps)).toBe(0);
    const s = JSON.parse(out());
    expect(s.evidence).toMatchObject({ source: 'snapshot', generatedAt: expect.any(String), models: expect.any(Number) });
    expect(s.reservations).toEqual([]);
    expect(s.riskThresholds).toEqual({ cautionPercent: 85, highPercent: 90 });
    for (const key of ['handouts', 'handoutMinutes', 'handoutPercent']) expect(s).not.toHaveProperty(key);
    for (const key of ['catalog', 'scores', 'scored', 'scoreScale']) expect(s).not.toHaveProperty(key);
    expect(s.placements).not.toHaveProperty('scoreScale');
    stdout = [];
    await main(['status'], io, deps);
    expect(out()).toMatch(/^evidence: snapshot, \d+ models \(LLMBenchmark\.ai, CC BY 4\.0, data of \d{4}-\d{2}-\d{2}\), fetched /m);
  });
  it('reports agents, usage pools, tiers, unclassified models and evidence', async () => {
    expect(await main(['status', '--json'], io, deps)).toBe(0);
    const s = JSON.parse(out());
    expect(s.agents.find((a: { agent: string }) => a.agent === 'antigravity')).toMatchObject({ installed: false });
    expect(s.agents.some((a: { agent: string }) => a.agent === 'gemini')).toBe(false);
    const claude = s.agents.find((a: { agent: string }) => a.agent === 'claude');
    expect(claude).toMatchObject({ installed: true, usage: { status: 'ok' } });
    expect(claude.models).toBeGreaterThan(0);
    // Reported, reserved and effective usage are separate fields; nothing is projected.
    expect(claude.usage.pools.find((p: { name: string }) => p.name === 'fableWeekly')).toMatchObject({
      usedPercent: 75,
      reported: 75,
      reserved: 0,
      workers: 0,
      effective: 75,
      remaining: 25,
      elapsed: 60,
      score: -15,
      status: 'available',
      resetsAt: 1793473920000,
      snapshotAt: NOW,
      stale: false,
    });
    // The 5-hour session has a reset time and no clock: it is scored on the capacity it has left.
    expect(claude.usage.pools.find((p: { name: string }) => p.name === 'session')).toMatchObject({ reported: 10, elapsed: null, score: 90, resetsAt: 1793239200000 });
    expect(claude.usage.pools[0]).not.toHaveProperty('headroom');
    // Advanced needs are covered by Daily-cost Sonnet; Frontier needs by Advanced-cost Opus.
    expect(s.tiers.advanced.pick).toMatchObject({ agent: 'cursor', model: 'claude-sonnet-5-5-medium', reason: expect.stringContaining('(standard cost tier)') });
    expect(s.tiers.frontier.pick).toMatchObject({ agent: 'cursor', model: 'claude-opus-5-5-high' });
    expect(s.tiers.light.pick.agent).toBeDefined();
    expect(s.unclassified.length).toBeGreaterThan(0);
    expect(s.evidence).toMatchObject({ source: 'snapshot' });
    expect(s.evidence.models).toBeGreaterThan(0);
    expect(s).not.toHaveProperty('scored');
    expect(s.unclassified).toContainEqual({ agent: 'cursor', model: 'auto' });
    for (const tier of ['light', 'daily', 'advanced', 'frontier']) {
      expect(s.tiers[tier].pick?.model).not.toBe('auto');
      expect(s.tiers[tier].alternatives.some((a: { model: string }) => a.model === 'auto'), tier).toBe(false);
    }
  });

  it('lists cursor auto as unclassified with cursorAuto: false', async () => {
    writeFileSync(configPath(), '{"cursorAuto":false}');
    expect(await main(['status', '--json'], io, deps)).toBe(0);
    const s = JSON.parse(out());
    expect(s.unclassified).toContainEqual({ agent: 'cursor', model: 'auto' });
    expect(s.tiers.daily.alternatives.some((a: { model: string }) => a.model === 'auto')).toBe(false);
  });

  it('prints readable text', async () => {
    expect(await main(['status'], io, deps)).toBe(0);
    expect(out()).not.toMatch(/^\s+gemini\s/m);
    expect(out()).toMatch(/grok\s+not installed \(grok not found\)/);
    expect(out()).toMatch(/antigravity\s+not installed \(agy not found\)/);
    expect(out()).toMatch(/muse\s+4 models, usage unknown: Orca reports no usage for muse$/m);
    expect(out()).toMatch(/frontier/);
    expect(out()).toMatch(/evidence: snapshot/);
    expect(out()).toMatch(/evidence: snapshot, \d+ models/);
    expect(out()).toContain('unclassified (not routed automatically):');
    expect(out()).not.toContain('never routed');
  });
});

describe('refresh', () => {
  it('reloads evidence and reports source and model counts', async () => {
    // Newer than the bundled fixture: an older repository snapshot would not replace it.
    const snapshot = JSON.stringify({ ...JSON.parse(fixture('evidence-mini.json')), generatedAt: '2026-11-13T04:00:00Z' });
    const manifest = { schemaVersion: 1, generatedAt: JSON.parse(snapshot).generatedAt, bytes: Buffer.byteLength(snapshot), sha256: createHash('sha256').update(snapshot).digest('hex') };
    const fetchImpl = async (url: string | URL | Request) => new Response(String(url) === EVIDENCE_MANIFEST_URL ? JSON.stringify(manifest) : snapshot);
    const code = await main(['refresh'], io, { ...deps, fetchImpl: fetchImpl as typeof fetch });
    expect(code).toBe(0);
    expect(out()).toMatch(/^evidence: network, \d+ models \(snapshot of /);
    expect(err()).toBe('');
  });

  it('keeps the bundled snapshot without reporting the repository as unreachable when the repository lags it', async () => {
    // The mini snapshot (2026-11-10) is older than the bundled fixture (2026-11-12).
    const snapshot = fixture('evidence-mini.json');
    const manifest = { schemaVersion: 1, generatedAt: JSON.parse(snapshot).generatedAt, bytes: Buffer.byteLength(snapshot), sha256: createHash('sha256').update(snapshot).digest('hex') };
    const fetchImpl = async (url: string | URL | Request) => new Response(String(url) === EVIDENCE_MANIFEST_URL ? JSON.stringify(manifest) : snapshot);
    expect(await main(['refresh', '--json'], io, { ...deps, fetchImpl: fetchImpl as typeof fetch })).toBe(0);
    expect(JSON.parse(out()).evidence).toMatchObject({ source: 'network', generatedAt: '2026-11-12T18:30:45.747Z' });
    expect(err()).toBe('');
  });

  it('reports when the network is unavailable', async () => {
    expect(await main(['refresh'], io, deps)).toBe(0);
    expect(out()).toMatch(/snapshot/);
    expect(err()).toMatch(/could not reach the OrcaCompass repository/);
    expect(stderr).toHaveLength(1);
  });

  it('reports evidence and placements as JSON', async () => {
    expect(await main(['refresh', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ evidence: { source: 'snapshot', generatedAt: expect.any(String) }, placements: expect.any(Object) });
  });
});

describe('placement table in the CLI', () => {
  it('shows cost and evidence separately in ranking text and JSON', async () => {
    expect(await main(['ranking'], io, deps)).toBe(0);
    expect(out()).toMatch(/^claude-sonnet-5-5\s+standard \$4\.00\/M price\s+evidence frontier\s+coding 84\.3 F measured\(5\)/m);
    expect(out().split('\n').find((l) => l.startsWith('claude-sonnet-5-5  '))).not.toContain('hint:');
    stdout = [];
    expect(await main(['ranking', '--json'], io, deps)).toBe(0);
    const r = JSON.parse(out());
    expect(r.models.find((m: { id: string }) => m.id === 'claude-sonnet-5-5')).toMatchObject({ cost: { tier: 'standard', blended: 4, source: 'price' } });
    expect(r.models[0].cost.tier).toBe('xpremium');
    const tiers = ['economy', 'standard', 'premium', 'xpremium'];
    for (let i = 1; i < r.models.length; i++) {
      const a = r.models[i - 1], b = r.models[i];
      expect(tiers.indexOf(a.cost?.tier) >= tiers.indexOf(b.cost?.tier)).toBe(true);
      if (a.cost?.tier === b.cost?.tier) {
        expect(tiers.indexOf(a.class) >= tiers.indexOf(b.class)).toBe(true);
        if (a.class === b.class) {
          const score = (m: typeof a) => ['coding', 'agentic', 'reasoning'].reduce((sum, axis) => sum + (m.axes[axis].score ?? 0), 0);
          expect(score(a)).toBeGreaterThanOrEqual(score(b));
          if (score(a) === score(b)) expect(a.id.localeCompare(b.id)).toBeLessThanOrEqual(0);
        }
      }
    }
  });

  it('groups tiers by cost and keeps evidence cuts in the axis view', async () => {
    expect(await main(['tiers'], io, deps)).toBe(0);
    expect(out()).toMatch(/^cost: economy < \$1 ≤ standard < \$5 ≤ premium < \$12 ≤ xpremium \(per million tokens, 3:1 blended\)$/m);
    expect(out()).toMatch(/^standard:\n(.*\n)*? {2}claude claude-sonnet-5-5 /m);
    expect(out()).not.toMatch(/^coding:/m);
    stdout = [];
    expect(await main(['tiers', '--axis', 'coding'], io, deps)).toBe(0);
    expect(out()).toMatch(/^coding: light < 70 ≤ daily < 78 ≤ advanced < 82 ≤ frontier; the top need takes 83\.5 or more$/m);
    expect(out()).not.toMatch(/^cost:/m);
  });

  it('uses configured cost cuts in the tiers header', async () => {
    writeFileSync(configPath(), JSON.stringify({ costBands: [0.5, 4, 10] }));
    expect(await main(['tiers'], io, deps)).toBe(0);
    expect(out()).toContain('cost: economy < $0.5 ≤ standard < $4 ≤ premium < $10 ≤ xpremium');
  });

  it('carries quality.cost and the cost reason in route JSON', async () => {
    expect(await main(['route', '--tier', 'daily', '--json'], io, deps)).toBe(0);
    const d = JSON.parse(out());
    expect(d.quality.cost).toEqual({ tier: 'standard', blended: 4, source: 'price' });
    expect(d.reasons).toContain('cost: standard ($4.00/M blended, maker price)');
    expect(d.reasons.some((s: string) => /eligible routes: \d+ across all cost tiers$/.test(s))).toBe(true);
  });

  it('ranks deduplicated profiles and exposes the snapshot sources', async () => {
    expect(await main(['ranking'], io, deps)).toBe(0);
    expect(out()).toMatch(/^claude-opus-5-5\s+premium \$8\.00\/M price\s+evidence frontier\s+coding 87\.3 F measured\(5\)/m);
    expect(out()).toMatch(/auto\s+unranked no price\s+evidence unranked.*coding unranked/);
    stdout = [];
    expect(await main(['ranking', '--json'], io, deps)).toBe(0);
    const r = JSON.parse(out());
    expect(r.models[0]).toMatchObject({ id: 'claude-fable-5-2', class: 'frontier' });
    expect(r.sources).toContainEqual(expect.objectContaining({ label: 'LLMBenchmark.ai', license: 'CC BY 4.0' }));
    expect(r.generatedAt).toEqual(expect.any(String));
    // The one-time fixture refresh includes the raw-evidence bands and scores.
    expect(r.bands.coding).toEqual([70, 78, 82]);
    expect(new Set(r.models.map((m: { id: string }) => m.id)).size).toBe(r.models.length);
    expect(r.models.find((m: { id: string }) => m.id === 'claude-opus-5-5')).toMatchObject({ class: 'frontier', axes: { coding: { score: 87.3, band: 'frontier', label: 'measured', benchmarks: 5 } }, agents: ['claude', 'cursor'] });
    stdout = [];
    expect(await main(['ranking', '--axis', 'coding'], io, deps)).toBe(0);
    expect(out()).not.toMatch(/agentic|reasoning/);
    expect(out().indexOf('claude-opus-5-5')).toBeLessThan(out().indexOf('claude-fable-5-1'));
  });

  it('uses cached snapshot provenance and data date after refresh', async () => {
    const snapshot = JSON.parse(fixture('evidence-mini.json'));
    snapshot.generatedAt = '2026-11-13T04:00:00Z';
    snapshot.sources[0].dataDate = '2026-11-09';
    const text = JSON.stringify(snapshot);
    const manifest = { schemaVersion: 1, generatedAt: snapshot.generatedAt, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
    const fetchImpl = async (url: string | URL | Request) => new Response(String(url) === EVIDENCE_MANIFEST_URL ? JSON.stringify(manifest) : text);
    expect(await main(['refresh', '--json'], io, { ...deps, fetchImpl: fetchImpl as typeof fetch })).toBe(0);
    stdout = [];
    expect(await main(['ranking', '--json'], io, deps)).toBe(0);
    const ranking = JSON.parse(out());
    expect(ranking.generatedAt).toBe(snapshot.generatedAt);
    expect(ranking.sources).toEqual(snapshot.sources);
    stdout = [];
    expect(await main(['status'], io, deps)).toBe(0);
    expect(out()).toContain('data of 2026-11-09');
    stdout = [];
    expect(await main(['refresh', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(out()).evidence.source).toBe('cache');
    expect(err()).toContain('still using the cache from');
  });

  it('selects tiers by axis and rejects unknown axes for both views', async () => {
    expect(await main(['tiers', '--axis', 'agentic'], io, deps)).toBe(0);
    // The refreshed raw-evidence snapshot moves the Advanced agentic cut from 70 to 72.
    expect(out()).toMatch(/^agentic: light < 60 ≤ daily < 72 ≤ advanced < 80 ≤ frontier; the top need takes 82 or more$/m);
    expect(out()).not.toMatch(/^coding:|^reasoning:/m);
    for (const command of ['tiers', 'ranking']) {
      expect(await main([command, '--axis', 'Coding'], io, deps)).toBe(1);
      expect(err()).toMatch(/unknown axis/);
    }
  });
  const HOUR = 3_600_000;

  it('route runs only orca account list when the table is fresh and says when it was built', async () => {
    expect(await main(['status'], io, deps)).toBe(0);
    const calls: string[] = [];
    const run: Runner = async (cmd, args) => (calls.push(args[0]), runner(cmd, args));
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...deps, run, now: NOW + 60_000 })).toBe(0);
    expect(calls).toEqual(['account']);
    expect(JSON.parse(out()).placementsBuiltAt).toBe(NOW);
  });

  it('status reports the placement table', async () => {
    expect(await main(['status'], io, deps)).toBe(0);
    expect(out()).toContain(`placements: built now: no table yet (orcacompass ${VERSION})`);
    stdout = [];
    expect(await main(['status', '--json'], io, { ...deps, now: NOW + 2 * HOUR })).toBe(0);
    const s = JSON.parse(out());
    expect(s.placements).toMatchObject({ builtAt: NOW, age: 2 * HOUR, version: VERSION, rebuilt: null, saveError: null });
    expect(s.placements).not.toHaveProperty('scoreScale');
    expect(s).not.toHaveProperty('scored');
    stdout = [];
    expect(await main(['status'], io, { ...deps, now: NOW + 2 * HOUR })).toBe(0);
    expect(out()).toContain(`placements: built 2h ago (orcacompass ${VERSION})`);
  });

  it('tiers prints every model under its tier with the detail behind it', async () => {
    expect(await main(['tiers'], io, deps)).toBe(0);
    const text = out();
    expect(text).toContain(`placements: built now: no table yet (orcacompass ${VERSION})`);
    expect(text).toMatch(/^cost: economy < \$1 ≤ standard < \$5 ≤ premium < \$12 ≤ xpremium/m);
    expect(text).toMatch(/^xpremium:$/m);
    // Astra's coding score is now the raw 83.8, without the Frontier hint nudge.
    expect(text).toMatch(/^  codex gpt-6-astra  xpremium \$20\.00\/M price  evidence frontier  coding 83\.8 F measured\(5\)/m);
    expect(text).toMatch(/^  claude claude-haiku-5-5  /m);
    expect(text).toMatch(/^unclassified: \d+$/m);
    stdout = [];
    expect(await main(['tiers', '--json'], io, { ...deps, now: NOW + HOUR })).toBe(0);
    const t = JSON.parse(out());
    expect(t).toMatchObject({ schemaVersion: 6, version: VERSION, builtAt: NOW, age: HOUR });
    expect(t.agents.map((a: { agent: string }) => a.agent)).toContain('codex');
  });

  it('refresh rebuilds the table', async () => {
    expect(await main(['refresh'], io, deps)).toBe(0);
    expect(out()).toMatch(/\nplacements: \d+ models across 7 agents \(built now\)$/);
    stdout = [];
    expect(await main(['refresh', '--json'], io, deps)).toBe(0);
    const j = JSON.parse(out());
    expect(j.placements).toMatchObject({ builtAt: NOW, agents: 7 });
    expect(j.placements.models).toBeGreaterThan(0);
  });

  it('status and tiers say when the table could not be saved', async () => {
    writeFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache'), 'a file where the cache folder should be');
    expect(await main(['status'], io, deps)).toBe(0);
    expect(out()).toMatch(/^placements: could not be saved: /m);
    stdout = [];
    expect(await main(['tiers'], io, deps)).toBe(0);
    expect(out()).toMatch(/^placements: could not be saved: /m);
  });
});

describe('Orca agent switches', () => {
  const disabled = (agents: string[]): MainDeps => ({ ...deps, readOrcaAgents: async () => ({ known: true, disabled: agents, source: '/fake/orca/profile-state.db' }) });
  const unknown: MainDeps = { ...deps, readOrcaAgents: async () => ({ known: false, reason: 'Orca profile index not found' }) };

  it('never routes an agent the user has not enabled in Orca', async () => {
    await main(['route', '--tier', 'daily', '--json'], io, disabled(['claude']));
    const d = JSON.parse(out());
    expect(d.route.agent).not.toBe('claude');
    expect(d.skipped).toContainEqual({ agent: 'claude', reason: 'not enabled in Orca' });
  });

  it('says in status where the switches came from, or that they are unknown', async () => {
    await main(['status'], io, disabled(['codex']));
    expect(out()).toMatch(/^orca agent switches: read from \/fake\/orca\/profile-state\.db \(experimental\); disabled: codex$/m);
    expect(out()).toMatch(/codex\s+\d+ models, .* — skipped: not enabled in Orca/);
    stdout = [];
    await main(['status', '--json'], io, unknown);
    const s = JSON.parse(out());
    expect(s.orcaAgents).toEqual({ known: false, reason: 'Orca profile index not found' });
    expect(s.agents.find((a: { agent: string }) => a.agent === 'claude').enabledInOrca).toBe('unknown');
    stdout = [];
    await main(['status'], io, unknown);
    expect(out()).toMatch(/^orca agent switches: unknown \(Orca profile index not found\); every installed agent counts as enabled$/m);
  });
});

describe('agents', () => {
  it('lists every known agent with installed, Orca switch, usage, choice and verdict', async () => {
    writeFileSync(configPath(), '{"denyAgents":["codex"]}');
    const withDisabled: MainDeps = { ...deps, readOrcaAgents: async () => ({ known: true, disabled: ['cursor'], source: '/fake/db' }) };
    expect(await main(['agents', '--json'], io, withDisabled)).toBe(0);
    const a = JSON.parse(out());
    expect(a.orcaAgents).toEqual({ known: true, disabled: ['cursor'], source: '/fake/db' });
    expect(a.configPath).toBe(configPath());
    expect(a.agents.map((x: { agent: string }) => x.agent)).toEqual(['claude', 'codex', 'cursor', 'grok', 'antigravity', 'opencode', 'muse']);
    const row = (agent: string) => a.agents.find((x: { agent: string }) => x.agent === agent);
    expect(row('claude')).toEqual({ agent: 'claude', installed: true, enabledInOrca: 'yes', orcaUsage: 'ok', chosen: true, used: true, verdict: 'used' });
    expect(row('codex')).toMatchObject({ chosen: false, used: false, verdict: 'not used: excluded by config' });
    expect(row('cursor')).toMatchObject({ enabledInOrca: 'no', chosen: true, verdict: 'not used: not enabled in Orca' });
    expect(row('grok')).toMatchObject({ installed: false, orcaUsage: 'unavailable', orcaUsageError: 'Not signed in to Grok — run grok login' });
    expect(row('grok').verdict).toMatch(/^not used: not signed in or unavailable/);
    expect(row('antigravity')).toMatchObject({ installed: false, verdict: expect.stringMatching(/^not used: not signed in or unavailable/) });

    stdout = [];
    expect(await main(['agents'], io, withDisabled)).toBe(0);
    const text = out();
    expect(text).toMatch(/^orca agent switches: read from \/fake\/db \(experimental\); disabled: cursor$/m);
    expect(text).toMatch(/^agent\s+installed\s+enabled in Orca\s+Orca usage\s+chosen\s+verdict$/m);
    expect(text).toMatch(/^claude\s+yes\s+yes\s+ok\s+yes\s+used$/m);
    expect(text).toMatch(/^codex\s+yes\s+yes\s+ok\s+no\s+not used: excluded by config$/m);
  });

  it('disable, enable, only and reset write the choice to the config file', async () => {
    writeFileSync(configPath(), '{\n  "cursorAuto": false\n}\n');
    expect(await main(['agents', 'disable', 'grok', 'Cursor'], io, deps)).toBe(0);
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ cursorAuto: false, denyAgents: ['grok', 'cursor'] });
    expect(out()).toMatch(/^wrote .*config\.json$/m);
    expect(out()).toMatch(/^chosen: claude, codex, antigravity, opencode, muse$/m);
    expect(out()).toMatch(/^not chosen: cursor, grok$/m);

    stdout = [];
    await main(['agents', 'enable', 'cursor', '--json'], io, deps);
    expect(JSON.parse(out())).toMatchObject({ configPath: configPath(), denyAgents: ['grok'], chosen: ['claude', 'codex', 'cursor', 'antigravity', 'opencode', 'muse'] });

    await main(['agents', 'only', 'claude', 'codex'], io, deps);
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ cursorAuto: false, denyAgents: ['grok'], allowAgents: ['claude', 'codex'] });
    stdout = [];
    await main(['route', '--tier', 'daily', '--json'], io, deps);
    expect(['claude', 'codex']).toContain(JSON.parse(out()).route.agent);

    await main(['agents', 'reset'], io, deps);
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ cursorAuto: false });
  });

  it('rejects unknown agent ids and missing ids without touching the config', async () => {
    writeFileSync(configPath(), '{"denyAgents":["codex"]}');
    expect(await main(['agents', 'disable', 'gpt'], io, deps)).toBe(1);
    expect(err()).toMatch(/unknown agent "gpt" \(known: claude, codex, cursor, grok, antigravity, opencode, muse\)/);
    expect(await main(['agents', 'enable', 'gemini'], io, deps)).toBe(1);
    expect(err()).toMatch(/unknown agent "gemini"/);
    expect(await main(['agents', 'only'], io, deps)).toBe(1);
    expect(await main(['agents', 'reset', 'claude'], io, deps)).toBe(1);
    expect(await main(['agents', 'shuffle'], io, deps)).toBe(1);
    expect(readFileSync(configPath(), 'utf8')).toBe('{"denyAgents":["codex"]}');
  });

  it('exits 2 and leaves a malformed config alone', async () => {
    writeFileSync(configPath(), '{bad');
    expect(await main(['agents', 'disable', 'grok'], io, deps)).toBe(2);
    expect(readFileSync(configPath(), 'utf8')).toBe('{bad');
  });
});

describe('prefer', () => {
  const config = () => JSON.parse(readFileSync(configPath(), 'utf8'));

  it('sets, lists and clears a preferred route per tier, keeping other keys', async () => {
    writeFileSync(configPath(), '{"cursorAuto":false}');
    expect(await main(['prefer', 'daily', 'claude', 'claude-sonnet-5-5'], io, deps)).toBe(0);
    expect(out()).toMatch(/^daily → claude claude-sonnet-5-5$/m);
    expect(await main(['prefer', 'frontier', 'codex'], io, deps)).toBe(0);
    expect(config()).toEqual({ cursorAuto: false, pins: { daily: { agent: 'claude', model: 'claude-sonnet-5-5' }, frontier: { agent: 'codex' } } });

    stdout = [];
    expect(await main(['prefer', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ preferRiskLimit: 90, pins: { daily: { agent: 'claude', model: 'claude-sonnet-5-5' }, frontier: { agent: 'codex' } } });
    stdout = [];
    await main(['prefer'], io, deps);
    expect(out()).toMatch(/^ {2}light\s+none$/m);
    expect(out()).toMatch(/^ {2}frontier\s+codex \(its best model\)$/m);
    expect(out()).toMatch(/^preferred routes \(used while their usage, with reserved workers and one more, stays below 90%\):$/m);

    await main(['prefer', 'clear', 'daily'], io, deps);
    expect(config()).toEqual({ cursorAuto: false, pins: { frontier: { agent: 'codex' } } });
    await main(['prefer', 'clear', '--all'], io, deps);
    expect(config()).toEqual({ cursorAuto: false });
  });

  it('routes to the preference and explains a skipped one', async () => {
    await main(['prefer', 'frontier', 'claude', 'claude-fable-5-2'], io, deps);
    stdout = [];
    await main(['route', '--tier', 'frontier', '--json'], io, deps);
    const d = JSON.parse(out());
    expect(d.route).toMatchObject({ agent: 'claude', model: 'claude-fable-5-2' });
    expect(d.reasons).toContain('preferred route, available');
    // Fable's own weekly quota binds it: 75% reported, 3 pp for a Frontier worker at high effort.
    expect(d.quota).toMatchObject({ status: 'available', binding: expect.stringMatching(/:fableweekly$/), score: -15, remaining: 25, prospective: 78 });
    expect(d.alternatives[0].quota).toMatchObject({ prospective: expect.any(Number), buckets: expect.any(Array) });
    expect(d).not.toHaveProperty('risk');

    await main(['prefer', 'advanced', 'codex', 'gpt-6.1-terra'], io, deps);
    await main(['prefer', '--risk-limit', '20'], io, deps);
    stdout = [];
    await main(['route', '--tier', 'advanced', '--dry-run'], io, deps);
    expect(out()).toMatch(/warning: preferred codex gpt-6\.1-terra skipped: weekly would be 21\.5% used with this worker \(limit 20%\); resets in 2d/);
  });

  it('routes a preferred unranked model cleanly in JSON and text without downgrade, shortfall warning, or skipped entry', async () => {
    const reason = 'Manually preferred model; benchmark data unavailable. Task coverage could not be verified.';
    const withMystery: MainDeps = {
      ...deps,
      run: async (cmd, args) => args[0] === 'models'
        ? { code: 0, stdout: `${fixture('cursor-list-models.txt')}\nmystery-9 - Mystery 9\n`, stderr: '' }
        : runner(cmd, args),
    };
    expect(await main(['prefer', 'frontier', 'cursor', 'mystery-9'], io, withMystery)).toBe(0);
    stdout = [];
    expect(await main(['route', '--tier', 'frontier', '--json'], io, withMystery)).toBe(0);
    const d = JSON.parse(out());
    expect(d).toMatchObject({
      status: 'ok', downgraded: false, upgraded: false,
      route: { agent: 'cursor', model: 'mystery-9' },
      quality: { class: null, covers: null, shortfall: 0, evidence: 'unranked' },
    });
    expect(d.reasons).toContain(reason);
    expect(d.warnings.some((w: string) => w.includes('falls short'))).toBe(false);
    expect(d.skipped.some((s: { agent: string; model?: string }) => s.agent === 'cursor' && s.model === 'mystery-9')).toBe(false);

    stdout = [];
    expect(await main(['route', '--tier', 'frontier'], io, withMystery)).toBe(0);
    expect(out()).toContain(`  ${reason}`);
    expect(out()).not.toContain('falls short');
    expect(out()).not.toContain('cursor mystery-9 (unranked');
  });

  it('shows a preferred unranked model consistently in status: routed for its tier, listed as not routed automatically', async () => {
    const reason = 'Manually preferred model; benchmark data unavailable. Task coverage could not be verified.';
    const withMystery: MainDeps = {
      ...deps,
      run: async (cmd, args) => args[0] === 'models'
        ? { code: 0, stdout: `${fixture('cursor-list-models.txt')}\nmystery-9 - Mystery 9\n`, stderr: '' }
        : runner(cmd, args),
    };
    expect(await main(['prefer', 'frontier', 'cursor', 'mystery-9'], io, withMystery)).toBe(0);
    stdout = [];
    expect(await main(['status', '--json'], io, withMystery)).toBe(0);
    const s = JSON.parse(out());
    expect(s.tiers.frontier.pick).toMatchObject({ agent: 'cursor', model: 'mystery-9', note: reason });
    for (const tier of ['light', 'daily', 'advanced']) expect(s.tiers[tier].pick, tier).not.toHaveProperty('note');
    expect(s.unclassified).toContainEqual({ agent: 'cursor', model: 'mystery-9', preferredFor: ['frontier'] });
    expect(s.unclassified).toContainEqual({ agent: 'cursor', model: 'auto' });

    stdout = [];
    expect(await main(['status'], io, withMystery)).toBe(0);
    const text = out();
    expect(text).toMatch(/^ {2}frontier {2}cursor · mystery-9\b.*$\n {14}note: Manually preferred model; benchmark data unavailable\. Task coverage could not be verified\.$/m);
    expect(text).not.toContain('never routed');
    expect(text).toMatch(/^unclassified \(not routed automatically\): \d+$/m);
    // The preferred one is named first and annotated, so the list never contradicts the route above it.
    expect(text).toMatch(/^ {2}cursor: mystery-9 \(preferred for frontier\), /m);
  });

  it('keeps the informational reason when --use takes an unranked model', async () => {
    const withMystery: MainDeps = {
      ...deps,
      run: async (cmd, args) => args[0] === 'models'
        ? { code: 0, stdout: `${fixture('cursor-list-models.txt')}\nmystery-9 - Mystery 9\n`, stderr: '' }
        : runner(cmd, args),
    };
    expect(await main(['route', '--tier', 'daily', '--use', 'cursor/mystery-9', '--dry-run', '--json'], io, withMystery)).toBe(0);
    const d = JSON.parse(out());
    const chosen = 'Explicitly chosen model (--use); benchmark data unavailable. Task coverage could not be verified.';
    expect(d).toMatchObject({ status: 'ok', downgraded: false, route: { agent: 'cursor', model: 'mystery-9' }, coverageNote: chosen });
    expect(d.reasons).toContain(chosen);
  });

  it('validates tier, agent and the model of an installed agent, and warns for an agent not installed', async () => {
    expect(await main(['prefer', 'huge', 'claude'], io, deps)).toBe(1);
    expect(await main(['prefer', 'daily', 'gemini'], io, deps)).toBe(1);
    expect(err()).toMatch(/unknown agent "gemini"/);
    expect(await main(['prefer', 'daily', 'claude', 'claude-nope-9'], io, deps)).toBe(1);
    expect(err()).toMatch(/unknown model "claude-nope-9" for claude/);
    expect(await main(['prefer', 'daily'], io, deps)).toBe(1);
    expect(await main(['prefer', 'clear'], io, deps)).toBe(1);
    stderr = [];
    expect(await main(['prefer', 'light', 'grok', 'grok-4.7'], io, deps)).toBe(0);
    expect(err()).toMatch(/^warning: grok is not installed right now; saved without checking the model$/m);
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).pins).toEqual({ light: { agent: 'grok', model: 'grok-4.7' } });
  });

  it('sets the risk limit, and the default removes the key', async () => {
    writeFileSync(configPath(), '{"cursorAuto":false}');
    expect(await main(['prefer', '--risk-limit', '95%'], io, deps)).toBe(0);
    expect(config()).toEqual({ cursorAuto: false, preferRiskLimit: 95 });
    expect(out()).toMatch(/stays below 95%\):$/m);
    stdout = [];
    expect(await main(['prefer', '--risk-limit', '90', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ preferRiskLimit: 90 });
    expect(config()).toEqual({ cursorAuto: false });

    expect(await main(['prefer', '--risk-limit', 'lots'], io, deps)).toBe(1);
    expect(err()).toMatch(/--risk-limit must be a non-negative percent \(got "lots"\)/);
    expect(await main(['prefer', '--risk-limit', '-5'], io, deps)).toBe(1);
    expect(await main(['prefer', 'daily', 'claude', '--risk-limit', '90'], io, deps)).toBe(1);
    expect(config()).toEqual({ cursorAuto: false });
  });
});

describe('ban', () => {
  const config = () => JSON.parse(readFileSync(configPath(), 'utf8'));

  it('bans models and families, lists them with their matches, and unbans', async () => {
    expect(await main(['ban', 'claude-sonnet', 'Grok-9'], io, deps)).toBe(0);
    expect(config()).toEqual({ banModels: ['claude-sonnet', 'grok-9'] });
    expect(err()).toMatch(/^warning: "grok-9" matches no model discovered right now; saved anyway$/m);
    expect(err()).not.toMatch(/claude-sonnet"/);

    stdout = [];
    await main(['ban', '--json'], io, deps);
    const listed = JSON.parse(out());
    expect(listed.banModels).toEqual(['claude-sonnet', 'grok-9']);
    expect(listed.matches['claude-sonnet']).toContainEqual({ agent: 'claude', model: 'claude-sonnet-5-5' });
    expect(listed.matches['grok-9']).toEqual([]);

    stdout = [];
    await main(['route', '--tier', 'daily', '--json'], io, deps);
    const d = JSON.parse(out());
    expect(d.route.model).not.toMatch(/sonnet/);
    expect(d.skipped).toContainEqual({ agent: 'claude', model: 'claude-sonnet-5-5', reason: 'banned by you' });

    stdout = [];
    await main(['status'], io, deps);
    expect(out()).toMatch(/^banned by you: .*claude claude-sonnet-5-5/m);

    await main(['unban', 'claude-sonnet'], io, deps);
    expect(config()).toEqual({ banModels: ['grok-9'] });
    await main(['unban', 'grok-9'], io, deps);
    expect(config()).toEqual({});
  });

  it('points agent ids to agents disable, but accepts an agent id that is also a model family', async () => {
    expect(await main(['ban', 'codex'], io, deps)).toBe(1);
    expect(err()).toMatch(/"codex" is an agent; to stop using it run: orcacompass agents disable codex/);
    stderr = [];
    expect(await main(['ban', 'grok'], io, deps)).toBe(0);
    expect(config()).toEqual({ banModels: ['grok'] });
    expect(err()).toMatch(/"grok" bans the grok model family; to stop using the Grok Build agent run: orcacompass agents disable grok/);
    expect(await main(['ban'], io, { ...deps })).toBe(0);
    expect(await main(['unban'], io, deps)).toBe(1);
  });
});

describe('verify and rejected', () => {
  it('uses a sixty-second total default and rejects longer waits', async () => {
    let elapsed = 0;
    const run: Runner = async (_cmd, args, options) => {
      if (args[1] === 'worker-show') {
        elapsed += Math.min(20_000, options?.timeoutMs ?? 20_000);
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: {} }) };
      }
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: {} }) };
    };
    const timing: MainDeps = { run, clock: () => elapsed, sleep: async (ms) => { elapsed += ms; }, update: fakeDeps.update };
    expect(await main(['verify', '--dispatch', 'ctx_1', '--json'], io, timing)).toBe(0);
    expect(JSON.parse(out()).status).toBe('unknown');
    expect(elapsed).toBe(60_000);
    expect(await main(['verify', '--dispatch', 'ctx_1', '--wait', '61'], io, timing)).toBe(1);
    expect(err()).toContain('between 0 and 60');
  });
  const refusal = "There's an issue with the selected model (claude-sonnet-5-5). It may not exist or you may not have access to it.";
  const orcaWorker: Runner = async (cmd, args, opts) => {
    if (args[0] !== 'orchestration') return runner(cmd, args, opts);
    if (args[1] === 'worker-show') {
      const launch = { agent: 'claude', model: 'claude-sonnet-5-5' };
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch: { effective: launch } } } } }) };
    }
    const projection = { stage: { activity: 'done', detail: 'input_accepted' }, outcome: 'in_progress', liveness: { verdict: 'live' } };
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { projection, terminal: { tail: ['=== TASK ===', `● ${refusal} Run`, '  /model to pick a different model.'] } } }) };
  };
  const verifyDeps: MainDeps = { ...deps, run: orcaWorker, sleep: async () => {}, clock: () => NOW };

  it('records a refusal, routes around it, lists it and forgets it on --clear', async () => {
    expect(await main(['verify', '--dispatch', 'ctx_1', '--json'], io, verifyDeps)).toBe(0);
    const v = JSON.parse(out());
    expect(v).toMatchObject({ status: 'rejected', agent: 'claude', model: 'claude-sonnet-5-5', taskId: 'task_1', message: refusal, skippedForHours: 1 });
    expect(v.next).toEqual([
      'clean up: orca orchestration worker-stop --dispatch ctx_1 --json, then orca orchestration worker-release --dispatch ctx_1 --json',
      'route again with the same flags; claude claude-sonnet-5-5 is skipped for 1h',
      'start the replacement on the same Task: orca orchestration worker-start --task task_1 --retry-of ctx_1 --worktree <same placement> <new launchArgs> --json',
      "tell the user that claude refused claude-sonnet-5-5, why (the agent's message), what replaced it, and that it is skipped for 1h unless they ask to unblock or retry it sooner",
      'only when the user asks to unblock or retry it: orcacompass rejected --clear --agent claude --model claude-sonnet-5-5, then route again',
    ]);

    stdout = [];
    await main(['route', '--tier', 'daily', '--agent', 'claude', '--json'], io, deps);
    const d = JSON.parse(out());
    expect(d.route?.model).not.toBe('claude-sonnet-5-5');
    expect(d.skipped).toContainEqual({ agent: 'claude', model: 'claude-sonnet-5-5', reason: `refused by claude 0m ago: "${refusal}"` });

    stdout = [];
    await main(['rejected'], io, deps);
    expect(out()).toBe(`refused at launch, skipped for 1h after:\n  claude claude-sonnet-5-5: refused by claude 0m ago: "${refusal}"`);
    stdout = [];
    await main(['status'], io, deps);
    expect(out()).toMatch(/^skipped claude claude-sonnet-5-5, refused by claude 0m ago: .*\(orcacompass rejected --clear --agent claude --model claude-sonnet-5-5 forgets it\)$/m);
    expect(out()).not.toMatch(/^banned by you/m);

    stdout = [];
    await main(['rejected', '--clear'], io, deps);
    expect(out()).toBe('forgot 1 refused model');
    stdout = [];
    await main(['route', '--tier', 'daily', '--agent', 'claude', '--json'], io, deps);
    expect(JSON.parse(out()).route.model).toBe('claude-sonnet-5-5');
  });

  it('prints the verdict and next steps as text, and needs --dispatch', async () => {
    await main(['verify', '--dispatch', 'ctx_1'], io, verifyDeps);
    expect(out()).toMatch(/^rejected: claude · claude-sonnet-5-5 — claude refused claude-sonnet-5-5\n  agent said: There's an issue/);
    expect(out()).toMatch(/\nnext:\n  1\. clean up: /);
    expect(out()).toMatch(/\n  4\. tell the user that claude refused claude-sonnet-5-5, .* skipped for 1h unless they ask to unblock or retry it sooner\n  5\. only when the user asks to unblock or retry it: orcacompass rejected --clear --agent claude --model claude-sonnet-5-5, then route again\n/);
    expect(await main(['verify'], io, verifyDeps)).toBe(1);
    expect(err()).toMatch(/^--dispatch <id> is required/);
    expect(await main(['verify', '--dispatch', 'x', '--wait', 'soon'], io, verifyDeps)).toBe(1);
  });

  const HOUR = 3_600_000;
  const claudeDaily = ['route', '--tier', 'daily', '--agent', 'claude', '--dry-run', '--json'];
  const json = async (args: string[], d: MainDeps = deps) => {
    stdout = [];
    expect(await main(args, io, d), err()).toBe(0);
    return JSON.parse(out());
  };
  const text = async (args: string[], d: MainDeps = deps) => {
    stdout = [];
    expect(await main(args, io, d), err()).toBe(0);
    return out();
  };
  const refused = (agent: string, model: string, at = NOW) => ({ agent, model, message: `no ${model} here`, at });
  const savedFile = () => JSON.parse(readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'rejected-models.json'), 'utf8')).rejections;

  it('skips a refused model for one hour by default, then routes it again by itself', async () => {
    expect((await json(['verify', '--dispatch', 'ctx_1', '--json'], verifyDeps)).skippedForHours).toBe(1);
    // In the same run, and for the rest of the hour, the refused model is never routed again.
    for (const later of [0, 60_000, 59 * 60_000, HOUR - 1]) {
      const d = await json(claudeDaily, { ...deps, now: NOW + later });
      expect(d.route.model, `${later} ms later`).not.toBe('claude-sonnet-5-5');
      expect(d.skipped.some((s: { model?: string; reason: string }) => s.model === 'claude-sonnet-5-5' && s.reason.startsWith('refused by claude'))).toBe(true);
    }
    expect((await json(['rejected', '--json'], { ...deps, now: NOW + 59 * 60_000 })).rejections).toHaveLength(1);
    expect(await text(['status'], { ...deps, now: NOW + 59 * 60_000 })).toMatch(/^skipped claude claude-sonnet-5-5, refused by claude 59m ago/m);

    // One hour after the refusal it is a candidate again, with nothing cleared.
    const after = { ...deps, now: NOW + HOUR };
    const d = await json(claudeDaily, after);
    expect(d.route.model).toBe('claude-sonnet-5-5');
    expect(d.skipped.some((s: { reason: string }) => s.reason.startsWith('refused by'))).toBe(false);
    expect(await json(['rejected', '--json'], after)).toEqual({ rejectionTtlHours: 1, cleared: 0, rejections: [] });
    expect(await text(['rejected'], after)).toBe('no refused models');
    expect(await text(['status'], after)).not.toMatch(/^skipped claude claude-sonnet-5-5/m);
  });

  it('a model refused again after its hour is skipped for another hour', async () => {
    await json(['verify', '--dispatch', 'ctx_1', '--json'], verifyDeps);
    await json(['verify', '--dispatch', 'ctx_2', '--json'], { ...verifyDeps, clock: () => NOW + 2 * HOUR });
    expect(savedFile()).toEqual([{ agent: 'claude', model: 'claude-sonnet-5-5', message: refusal, at: NOW + 2 * HOUR }]);
    expect((await json(claudeDaily, { ...deps, now: NOW + 2 * HOUR + 59 * 60_000 })).route.model).not.toBe('claude-sonnet-5-5');
    expect((await json(claudeDaily, { ...deps, now: NOW + 3 * HOUR })).route.model).toBe('claude-sonnet-5-5');
  });

  it('follows rejectionTtlHours from the config: a longer time, or a fraction of an hour', async () => {
    writeFileSync(configPath(), JSON.stringify({ rejectionTtlHours: 168 }));
    const week = await json(['verify', '--dispatch', 'ctx_1', '--json'], verifyDeps);
    expect(week.skippedForHours).toBe(168);
    expect(week.next[1]).toBe('route again with the same flags; claude claude-sonnet-5-5 is skipped for 168h');
    const sixDays = await json(claudeDaily, { ...deps, now: NOW + 167 * HOUR });
    expect(sixDays.route?.model).not.toBe('claude-sonnet-5-5');
    expect(sixDays.skipped.some((s: { model?: string; reason: string }) => s.model === 'claude-sonnet-5-5' && s.reason.startsWith('refused by claude 6d ago'))).toBe(true);
    expect((await json(claudeDaily, { ...deps, now: NOW + 168 * HOUR })).skipped.some((s: { reason: string }) => s.reason.startsWith('refused by'))).toBe(false);

    writeFileSync(configPath(), JSON.stringify({ rejectionTtlHours: 0.5 }));
    const half = await json(['verify', '--dispatch', 'ctx_1', '--json'], verifyDeps);
    expect(half.skippedForHours).toBe(0.5);
    expect(half.next[3]).toContain('it is skipped for 0.5h unless they ask to unblock or retry it sooner');
    expect(await text(['rejected'])).toMatch(/^refused at launch, skipped for 0\.5h after:\n  claude claude-sonnet-5-5: /);
    expect((await json(claudeDaily, { ...deps, now: NOW + 29 * 60_000 })).route.model).not.toBe('claude-sonnet-5-5');
    expect((await json(claudeDaily, { ...deps, now: NOW + 30 * 60_000 })).route.model).toBe('claude-sonnet-5-5');
  });

  it('remembers nothing with rejectionTtlHours 0, and says how to route around the refusal for this job', async () => {
    writeFileSync(configPath(), JSON.stringify({ rejectionTtlHours: 0 }));
    const v = await json(['verify', '--dispatch', 'ctx_1', '--json'], verifyDeps);
    expect(v).toMatchObject({ status: 'rejected', skippedForHours: 0, reservation: null });
    expect(v.next).toEqual([
      'clean up: orca orchestration worker-stop --dispatch ctx_1 --json, then orca orchestration worker-release --dispatch ctx_1 --json',
      'route again with --exclude-agent claude for this job: rejectionTtlHours is 0, so claude-sonnet-5-5 is not skipped',
      'start the replacement on the same Task: orca orchestration worker-start --task task_1 --retry-of ctx_1 --worktree <same placement> <new launchArgs> --json',
      "tell the user which model was refused, why (the agent's message) and what replaced it",
    ]);
    expect(v.next.join('\n')).not.toContain('rejected --clear');
    expect(savedFile()).toEqual([]);
    expect(await text(['rejected'])).toBe('no refused models');
    // The same flags would route the refused model again; the flag the next step names does not.
    expect((await json(claudeDaily)).route.model).toBe('claude-sonnet-5-5');
    expect((await json(['route', '--tier', 'daily', '--exclude-agent', 'claude', '--dry-run', '--json'])).route.agent).not.toBe('claude');
  });

  it('says so when a refusal could not be saved because Orca named no agent for the worker', async () => {
    const nameless: Runner = async (cmd, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch: { effective: { model: 'claude-sonnet-5-5' } } } } } }) };
      }
      return orcaWorker(cmd, args, opts);
    };
    const v = await json(['verify', '--dispatch', 'ctx_1', '--json'], { ...verifyDeps, run: nameless });
    expect(v).toMatchObject({ status: 'rejected', model: 'claude-sonnet-5-5', detail: 'the agent refused claude-sonnet-5-5' });
    expect(v).not.toHaveProperty('skippedForHours');
    expect(v.next[1]).toBe('route again with --exclude-agent <agent> for this job: the refusal could not be saved, so claude-sonnet-5-5 is not skipped');
    expect(v.next.join('\n')).not.toContain('rejected --clear');
    expect(await text(['rejected'])).toBe('no refused models');
  });

  describe('rejected --clear with --agent and --model', () => {
    const list = [refused('claude', 'claude-sonnet-5-5'), refused('claude', 'claude-opus-5-5'), refused('codex', 'gpt-6.1-terra'), refused('cursor', 'claude-sonnet-5-5')];
    beforeEach(() => writeRejections(list));

    it('forgets one agent and model, leaving the other refusals in place', async () => {
      expect(await text(['rejected', '--clear', '--agent', 'claude', '--model', 'claude-sonnet-5-5'])).toBe('forgot 1 refused model: claude claude-sonnet-5-5');
      expect(savedFile()).toEqual([list[1], list[2], list[3]]);
      // Routes pick it again at once, and still skip what was not named.
      const d = await json(claudeDaily);
      expect(d.route.model).toBe('claude-sonnet-5-5');
      expect(d.skipped).toContainEqual({ agent: 'claude', model: 'claude-opus-5-5', reason: 'refused by claude 0m ago: "no claude-opus-5-5 here"' });
      expect((await json(['rejected', '--json'])).rejections).toEqual([list[1], list[2], list[3]]);
    });

    it('reports the count and what is still skipped as JSON', async () => {
      expect(await json(['rejected', '--clear', '--agent', 'codex', '--model', 'gpt-6.1-terra', '--json'])).toEqual({ rejectionTtlHours: 1, cleared: 1, rejections: [list[0], list[1], list[3]] });
      expect(await json(['rejected', '--clear', '--agent', 'codex', '--model', 'gpt-6.1-terra', '--json'])).toEqual({ rejectionTtlHours: 1, cleared: 0, rejections: [list[0], list[1], list[3]] });
    });

    it('forgets every refusal of an agent with --agent alone, in any letter case', async () => {
      expect(await text(['rejected', '--clear', '--agent', 'Claude'])).toBe('forgot 2 refused models: claude claude-sonnet-5-5, claude claude-opus-5-5');
      expect(savedFile()).toEqual([list[2], list[3]]);
    });

    it('forgets a model under every agent with --model alone', async () => {
      expect(await text(['rejected', '--clear', '--model', 'claude-sonnet-5-5'])).toBe('forgot 2 refused models: claude claude-sonnet-5-5, cursor claude-sonnet-5-5');
      expect(savedFile()).toEqual([list[1], list[2]]);
    });

    it('changes nothing and exits 0 when no saved refusal is named, listing what is skipped', async () => {
      const before = readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'rejected-models.json'), 'utf8');
      expect(await text(['rejected', '--clear', '--agent', 'codex', '--model', 'claude-sonnet-5-5']))
        .toBe('no saved refusal of codex claude-sonnet-5-5 (still skipped: claude claude-sonnet-5-5, claude claude-opus-5-5, codex gpt-6.1-terra, cursor claude-sonnet-5-5)');
      // The model is the id as saved, not a prefix or a family.
      expect(await text(['rejected', '--clear', '--model', 'claude-sonnet'])).toMatch(/^no saved refusal of claude-sonnet \(still skipped: /);
      expect(await text(['rejected', '--clear', '--agent', 'grok'])).toMatch(/^no saved refusal of grok \(still skipped: /);
      expect(readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'rejected-models.json'), 'utf8')).toBe(before);
      writeRejections([]);
      expect(await text(['rejected', '--clear', '--agent', 'codex', '--model', 'gpt-6.1-terra'])).toBe('no saved refusal of codex gpt-6.1-terra');
    });

    it('drops expired entries from the file when it writes, without counting them as still skipped', async () => {
      const old = refused('grok', 'grok-4.7', NOW - 2 * HOUR);
      writeRejections([old, ...list]);
      expect(await json(['rejected', '--clear', '--agent', 'codex', '--json'])).toEqual({ rejectionTtlHours: 1, cleared: 1, rejections: [list[0], list[1], list[3]] });
      expect(savedFile()).toEqual([list[0], list[1], list[3]]);
    });

    it('bare --clear still forgets everything, as text and as JSON', async () => {
      expect(await text(['rejected', '--clear'])).toBe('forgot 4 refused models');
      expect(savedFile()).toEqual([]);
      writeRejections(list);
      expect(await json(['rejected', '--clear', '--json'])).toEqual({ rejectionTtlHours: 1, cleared: 4, rejections: [] });
      expect(await json(['rejected', '--clear', '--json'])).toEqual({ rejectionTtlHours: 1, cleared: 0, rejections: [] });
      expect(await text(['rejected', '--clear'])).toBe('forgot 0 refused models');
    });

    it.each([
      [['rejected', '--agent', 'claude'], /^--agent and --model only go with "rejected --clear"/],
      [['rejected', '--model', 'claude-sonnet-5-5', '--json'], /^--agent and --model only go with "rejected --clear"/],
      [['rejected', '--clear', '--agent', 'cursor-agent'], /^unknown agent "cursor-agent" \(known: /],
      [['rejected', '--clear', '--model', ' '], /^--model takes a model id/],
      [['rejected', '--clear', '--agent'], /--agent/],
    ])('%j is a usage error that forgets nothing', async (args, message) => {
      expect(await main(args, io, deps)).toBe(1);
      expect(err()).toMatch(message);
      expect(err()).toContain('usage: orcacompass');
      expect(stdout).toEqual([]);
      expect(savedFile()).toEqual(list);
    });
  });

  it('--use does not override a refusal: it names the unblock command, and takes the route once that ran', async () => {
    writeRejections([refused('claude', 'claude-sonnet-5-5')]);
    const use = ['route', '--tier', 'daily', '--use', 'claude/claude-sonnet-5-5', '--dry-run'];
    const blocked = await json([...use, '--json']);
    expect(blocked).toMatchObject({ status: 'none', launch: null });
    expect(blocked.reasons.slice(0, 2)).toEqual([
      '--use claude/claude-sonnet-5-5: not available (refused by claude 0m ago: "no claude-sonnet-5-5 here")',
      'to route it before the refusal expires: orcacompass rejected --clear --agent claude --model claude-sonnet-5-5, then route again',
    ]);
    expect(await text(use)).toContain('\n  to route it before the refusal expires: orcacompass rejected --clear --agent claude --model claude-sonnet-5-5, then route again\n');

    // The command it names is one the CLI takes as written.
    expect(await text(['rejected', '--clear', '--agent', 'claude', '--model', 'claude-sonnet-5-5'])).toBe('forgot 1 refused model: claude claude-sonnet-5-5');
    expect(await json([...use, '--json'])).toMatchObject({ status: 'ok', route: { agent: 'claude', model: 'claude-sonnet-5-5' } });
  });

  it('prints the version for --version, -v and version', async () => {
    for (const flag of ['--version', '-v', 'version']) {
      stdout = [];
      expect(await main([flag], io, deps)).toBe(0);
      expect(out()).toMatch(/^\d+\.\d+\.\d+/);
    }
  });

  it('tells the coordinator not to reroute when the prompt was never sent', async () => {
    const idleWorker: Runner = async (cmd, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-read') {
        const projection = { stage: { activity: 'done', detail: 'input_accepted' }, outcome: 'in_progress', liveness: { verdict: 'live' } };
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { projection, terminal: { tail: ['  >_ OpenAI Codex', '›'] } } }) };
      }
      return orcaWorker(cmd, args, opts);
    };
    let elapsed = 0;
    const timed = { ...verifyDeps, run: idleWorker, sleep: async (ms: number) => { elapsed += ms; }, clock: () => NOW + elapsed };
    await main(['verify', '--dispatch', 'ctx_1', '--wait', '5', '--json'], io, timed);
    const v = JSON.parse(out());
    expect(v).toMatchObject({ status: 'unknown', unsent: true });
    expect(v.next[0]).toBe('do not reroute: the model was not refused and the agent has not started the task');
  });

  it('tells the coordinator to report a failed start to the user, and records no skip', async () => {
    const failedWorker: Runner = async (cmd, args, opts) => {
      if (args[0] === 'orchestration' && args[1] === 'worker-read') {
        const projection = { stage: { activity: 'failed', detail: 'agent_readiness' }, outcome: 'failed', liveness: { verdict: 'exited' } };
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { projection, terminal: { tail: ['Choose a theme', '  enter Confirm'] } } }) };
      }
      return orcaWorker(cmd, args, opts);
    };
    await main(['verify', '--dispatch', 'ctx_1', '--json'], io, { ...verifyDeps, run: failedWorker });
    const v = JSON.parse(out());
    expect(v.status).toBe('failed');
    expect(v.next).toContain('tell the user which agent failed to start, why, and how they can fix it');

    stdout = [];
    await main(['rejected'], io, deps);
    expect(out()).not.toContain('claude-sonnet-5-5');
  });
});

describe('quota reservations', () => {
  const ledger = () => JSON.parse(readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'reservations.json'), 'utf8')) as { reservations: { id: string; state: string; dispatchId?: string }[] };
  const claudeRoute = ['route', '--tier', 'daily', '--agent', 'claude', '--json'];
  const routed = async (args = claudeRoute) => {
    stdout = [];
    expect(await main(args, io, deps)).toBe(0);
    return JSON.parse(out());
  };
  const weekly = async () => {
    stdout = [];
    await main(['status', '--json'], io, deps);
    const s = JSON.parse(out());
    return { status: s, pool: s.agents.find((a: { agent: string }) => a.agent === 'claude').usage.pools.find((p: { name: string }) => p.name === 'weekly') };
  };
  /** Orca's answers for one worker: the launch it was started with, and what its terminal shows. */
  const worker = (projection: object, tail: string[] = ['=== TASK ===', 'working']): MainDeps => ({
    ...deps, sleep: async () => {}, clock: () => NOW + 60_000,
    run: async (cmd, args, opts) => {
      if (args[0] !== 'orchestration') return runner(cmd, args, opts);
      const launch = { agent: 'claude', model: 'claude-sonnet-5-5' };
      const result = args[1] === 'worker-show'
        ? { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch: { effective: launch } } } }
        : { projection, terminal: { tail } };
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result }) };
    },
  });

  it('route reserves the worker\'s buffer per quota bucket, and status shows reported, reserved and effective apart', async () => {
    const d = await routed();
    expect(d.route).toEqual({ agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(d.reservation).toMatchObject({ id: expect.stringMatching(/^rsv_/), state: 'pending', expiresAt: NOW + 600_000 });
    expect(d.reservation.buckets.map((b: { percentPoints: number }) => b.percentPoints)).toEqual([1.5, 1.5]);
    expect(ledger().reservations).toMatchObject([{ id: d.reservation.id, state: 'pending' }]);
    const { status, pool } = await weekly();
    expect(pool).toMatchObject({ reported: 50, usedPercent: 50, reserved: 1.5, workers: 1, effective: 51.5, status: 'available' });
    // The windows Orca reports, not every declared one: this account has no `monthly`, so the record holds nothing there.
    expect(status.reservations).toMatchObject([{ id: d.reservation.id, state: 'pending', live: true, agent: 'claude', model: 'claude-sonnet-5-5', tier: 'standard', effort: 'medium', pools: ['session', 'weekly', 'monthly'] }]);
    expect(status.reservations[0].buckets).toEqual([{ pool: 'session', percentPoints: 1.5 }, { pool: 'weekly', percentPoints: 1.5 }]);
    stdout = [];
    await main(['status'], io, deps);
    expect(out()).toContain('    weekly 50% reported + 1.5 pp reserved (1 worker) = 51.5% effective, available; 60% of the window elapsed, score +8.5; resets in 2d');
    expect(out()).toContain('    session 10% reported + 1.5 pp reserved (1 worker) = 11.5% effective, available; short window (scored on the capacity left), score +88.5; resets in 2h');
    expect(out()).toContain('    fableWeekly 75% reported, available; 60% of the window elapsed, score -15; resets in 2d');
    expect(out()).toMatch(/^reservations \(1 counting against quota\):\n {2}rsv_[0-9a-f]{12} {2}claude claude-sonnet-5-5 {2}pending for 0m {2}\(session \+1\.5 pp, weekly \+1\.5 pp\)$/m);
    // A second route sees the first one's reservation; a dry run reserves nothing.
    const second = await routed();
    expect(second.quota.buckets.find((b: { pool: string }) => b.pool === 'weekly')).toMatchObject({ reported: 50, reserved: 1.5, effective: 51.5, prospective: 53 });
    expect((await routed([...claudeRoute, '--dry-run'])).reservation).toBeUndefined();
    expect(ledger().reservations).toHaveLength(2);
  });

  it('verify marks the same reservation running once the worker has started (#12)', async () => {
    const d = await routed();
    stdout = [];
    const started = worker({ stage: { activity: 'working' }, outcome: 'in_progress', liveness: { verdict: 'live' } });
    let now = NOW + 60_000;
    expect(await main(['verify', '--dispatch', 'ctx_7', '--reservation', d.reservation.id, '--json'], io, { ...started, clock: () => (now += 5_000) })).toBe(0);
    const v = JSON.parse(out());
    expect(v).toMatchObject({ status: 'started', reservation: { id: d.reservation.id, state: 'running' } });
    expect(ledger().reservations).toMatchObject([{ id: d.reservation.id, state: 'running', dispatchId: 'ctx_7' }]);
    expect((await weekly()).pool).toMatchObject({ reserved: 1.5, workers: 1 });
  });

  it('verify finds the reservation under the id the worker was started with when Orca reports another (V4)', async () => {
    const d = await routed();
    // Orca 1.4.304 keeps the id it was given as `requested` and can report it split as `effective`.
    const split = (activity: string, tail: string[]): MainDeps => ({
      ...deps, sleep: async () => {},
      run: async (cmd, args, opts) => {
        if (args[0] !== 'orchestration') return runner(cmd, args, opts);
        const launch = { requested: { agent: 'claude', model: 'claude-sonnet-5-5', effort: null }, effective: { agent: 'claude', model: 'claude-sonnet', effort: '5-5' } };
        const result = args[1] === 'worker-show'
          ? { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch } } }
          : { projection: { stage: { activity }, outcome: 'in_progress', liveness: { verdict: 'live' } }, terminal: { tail } };
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result }) };
      },
    });
    let now = NOW + 60_000;
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_7', '--json'], io, { ...split('working', ['=== TASK ===', 'working']), clock: () => (now += 5_000) })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({
      status: 'started', model: 'claude-sonnet-5-5', launchIds: ['claude-sonnet-5-5', 'claude-sonnet'], reservation: { id: d.reservation.id, state: 'running' },
    });
    // A refusal that names only the id Orca reports is still this launch's, and is recorded under the routed id.
    const second = await routed();
    stdout = [];
    const refusal = "There's an issue with the selected model (claude-sonnet). It may not exist or you may not have access to it.";
    expect(await main(['verify', '--dispatch', 'ctx_8', '--json'], io, { ...split('done', ['=== TASK ===', `● ${refusal}`]), clock: () => NOW + 60_000 })).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ status: 'rejected', model: 'claude-sonnet-5-5', message: refusal, reservation: { id: second.reservation.id, state: 'failed_before_launch' } });
    stdout = [];
    await main(['rejected'], io, deps);
    expect(out()).toContain('  claude claude-sonnet-5-5: refused by claude');
  });

  it('verify releases the reservation at once when the agent refused the model (#11)', async () => {
    const d = await routed();
    const refusal = "There's an issue with the selected model (claude-sonnet-5-5). It may not exist or you may not have access to it.";
    stdout = [];
    const refused = worker({ stage: { activity: 'done' }, outcome: 'in_progress', liveness: { verdict: 'live' } }, ['=== TASK ===', `● ${refusal}`]);
    // Without --reservation the worker is matched to the pending reservation for the same agent and model.
    expect(await main(['verify', '--dispatch', 'ctx_8'], io, refused)).toBe(0);
    expect(out()).toMatch(new RegExp(`^reservation ${d.reservation.id}: pending → failed before launch$`, 'm'));
    expect(ledger().reservations).toMatchObject([{ id: d.reservation.id, state: 'failed_before_launch', dispatchId: 'ctx_8' }]);
    expect((await weekly()).pool).toMatchObject({ reported: 50, reserved: 0, workers: 0, effective: 50 });
  });

  it('release ends a reservation: held until a fresh snapshot, or freed at once when nothing launched (#10 #32)', async () => {
    const first = await routed();
    const second = await routed();
    stdout = [];
    expect(await main(['release', '--reservation', first.reservation.id], io, deps)).toBe(0);
    expect(out()).toBe(`reservation ${first.reservation.id}: pending → completed, held until a fresh usage snapshot covers it`);
    stdout = [];
    expect(await main(['release', '--reservation', second.reservation.id, '--outcome', 'cancelled', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(out()).reservation).toMatchObject({ id: second.reservation.id, state: 'cancelled_after_consumption' });
    // Both workers are gone, but Orca's snapshot is still the one from before: both stay counted.
    expect((await weekly()).pool).toMatchObject({ reserved: 3, workers: 2, effective: 53 });
    const third = await routed();
    stdout = [];
    expect(await main(['release', '--reservation', third.reservation.id, '--outcome', 'failed-before-launch'], io, deps)).toBe(0);
    expect(out()).toBe(`reservation ${third.reservation.id}: pending → failed before launch`);
    expect((await weekly()).pool).toMatchObject({ reserved: 3, workers: 2 });

    stdout = [];
    expect(await main(['release', '--dispatch', 'ctx_unknown'], io, deps)).toBe(0);
    expect(out()).toBe('reservation: none matched this worker (route with orcacompass to reserve quota)');
    expect(await main(['release'], io, deps)).toBe(1);
    expect(err()).toContain('--reservation <id> or --dispatch <id> is required (or --all)');
    expect(await main(['release', '--reservation', 'x', '--outcome', 'maybe'], io, deps)).toBe(1);
    expect(err()).toContain('unknown outcome "maybe" (expected completed, cancelled, failed-before-launch)');
    stdout = [];
    expect(await main(['release', '--all'], io, deps)).toBe(0);
    expect(out()).toBe('forgot 2 live reservations');
    expect((await weekly()).pool).toMatchObject({ reserved: 0, workers: 0, effective: 50 });
  });

  it('returns the decision to the Orchestrator and takes --use as its answer (#22)', async () => {
    const tight = JSON.parse(orcaFixture);
    tight.result.rateLimits.claude.weekly.usedPercent = 93;
    const tightDeps: MainDeps = { ...deps, run: fakeRunner(() => ({ code: 0, stdout: JSON.stringify(tight), stderr: '' })) };
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'claude'], io, tightDeps)).toBe(0);
    const lines = out().split('\n');
    expect(lines[0]).toBe('daily → your decision: WAIT (2d), USE or LOWER');
    expect(lines).toContain('  USE: claude claude-sonnet-5-5 with --use claude/claude-sonnet-5-5 (weekly 94.5% prospective, high risk)');
    expect(lines.some((l) => l.startsWith('orca orchestration worker-start'))).toBe(false);
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'claude', '--json'], io, tightDeps)).toBe(0);
    const d = JSON.parse(out());
    expect(d).toMatchObject({ status: 'decide', launch: null, options: { wait: { until: 1793473920000 }, lower: [] } });
    expect(d).not.toHaveProperty('reservation');
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--agent', 'claude', '--use', 'claude/claude-sonnet-5-5', '--json'], io, tightDeps)).toBe(0);
    const used = JSON.parse(out());
    expect(used).toMatchObject({ status: 'ok', route: { agent: 'claude', model: 'claude-sonnet-5-5' }, quota: { status: 'high' }, reservation: { state: 'pending' } });
    expect(used.warnings).toContain('weekly quota would be 94.5% used with this worker (high risk); resets in 2d');
    expect(await main(['route', '--tier', 'daily', '--use', 'claude'], io, tightDeps)).toBe(1);
    expect(err()).toContain('--use takes <agent>/<model> (got "claude")');
  });

  it('keeps the last valid usage when Orca cannot be read (#23)', async () => {
    await routed([...claudeRoute, '--dry-run']);
    stdout = [];
    expect(await main(claudeRoute, io, { ...deps, run: orcaDownRunner, now: NOW + 5 * 60_000 })).toBe(0);
    const down = JSON.parse(out());
    // The snapshot of five minutes ago stands in, at lower confidence: never 0% used.
    expect(down).toMatchObject({ status: 'ok', confidence: 'medium' });
    expect(down.quota.buckets.find((b: { pool: string }) => b.pool === 'weekly')).toMatchObject({ reported: 50, snapshotAt: NOW });
    stdout = [];
    await main(['status', '--json'], io, { ...deps, run: orcaDownRunner, now: NOW + 5 * 60_000 });
    const usage = JSON.parse(out()).agents.find((a: { agent: string }) => a.agent === 'claude').usage;
    expect(usage).toMatchObject({ status: 'ok', retained: true, error: expect.stringMatching(/^Orca not reachable/) });
    // The ledger's stand-in is internal: never in the output.
    expect(usage).not.toHaveProperty('standIn');
    stdout = [];
    await main(['status'], io, { ...deps, run: orcaDownRunner, now: NOW + 5 * 60_000 });
    expect(out()).toMatch(/^ {2}claude +\d+ models, usage retained \(Orca not reachable[^\n]*\), updated 5m ago/m);
  });

  const ledgerDir = () => join(process.env.ORCACOMPASS_HOME!, 'cache', 'reservations.json');

  it('fails closed when quota cannot be reserved: nothing on stdout, exit 1 (#1)', async () => {
    mkdirSync(ledgerDir(), { recursive: true });
    stdout = [];
    stderr = [];
    expect(await main(claudeRoute, io, deps)).toBe(1);
    expect(out()).toBe('');
    expect(err()).toMatch(/^error: quota could not be reserved \(.+\): nothing was routed\. Fix .+, or route with --dry-run for an unreserved decision$/);
  });

  it('decides without reserving on --dry-run when the ledger cannot be written, and says so (#1)', async () => {
    mkdirSync(ledgerDir(), { recursive: true });
    const d = await routed([...claudeRoute, '--dry-run']);
    expect(d).toMatchObject({ status: 'ok', route: { agent: 'claude' } });
    expect(d).not.toHaveProperty('reservation');
    expect(d.warnings).toContainEqual(expect.stringMatching(/^the reservation ledger could not be written: /));
  });

  it('says when a corrupt ledger was quarantined and rebuilt, in route and status', async () => {
    mkdirSync(join(process.env.ORCACOMPASS_HOME!, 'cache'), { recursive: true });
    writeFileSync(ledgerDir(), '{not json');
    const d = await routed();
    expect(d.status).toBe('ok');
    expect(d.warnings).toContainEqual(expect.stringMatching(/^the reservation ledger was unreadable \(not valid JSON\) and was reset; the old file is kept as reservations\.json\.corrupt/));
    expect(readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'reservations.json.corrupt'), 'utf8')).toBe('{not json');
    writeFileSync(ledgerDir(), '{not json');
    stdout = [];
    await main(['status', '--json'], io, deps);
    expect(JSON.parse(out()).ledgerRecovered).toMatch(/^the reservation ledger was unreadable/);
    writeFileSync(ledgerDir(), '{not json');
    stdout = [];
    await main(['status'], io, deps);
    expect(out()).toMatch(/^ {2}warning: the reservation ledger was unreadable \(not valid JSON\) and was reset/m);
  });

  it('verify --wait 0 binds the Dispatch but leaves the reservation pending, and never rebinds it (#8)', async () => {
    const d = await routed();
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_7', '--reservation', d.reservation.id, '--wait', '0', '--json'], io, worker({}))).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ status: 'unknown', reservation: { id: d.reservation.id, state: 'pending' } });
    expect(ledger().reservations).toMatchObject([{ id: d.reservation.id, state: 'pending', dispatchId: 'ctx_7' }]);
    // Another Dispatch on the same reservation is a conflict: reported, nothing changes.
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_9', '--reservation', d.reservation.id, '--wait', '0', '--json'], io, worker({}))).toBe(0);
    const second = JSON.parse(out());
    expect(second).toMatchObject({ status: 'unknown', reservation: null });
    expect(second.reservationError).toBe(`reservation ${d.reservation.id} is bound to dispatch ctx_7, not ctx_9; nothing changed`);
    expect(ledger().reservations).toMatchObject([{ id: d.reservation.id, state: 'pending', dispatchId: 'ctx_7' }]);
    // release refuses the same way.
    stdout = [];
    stderr = [];
    expect(await main(['release', '--reservation', d.reservation.id, '--dispatch', 'ctx_9'], io, deps)).toBe(1);
    expect(out()).toBe('');
    expect(err()).toBe(`error: reservation ${d.reservation.id} is bound to dispatch ctx_7, not ctx_9; nothing changed`);
    expect(ledger().reservations).toMatchObject([{ id: d.reservation.id, state: 'pending', dispatchId: 'ctx_7' }]);
  });

  it('status shows usage Orca kept after a failed refresh as retained, with its error (#9)', async () => {
    const data = JSON.parse(orcaFixture);
    Object.assign(data.result.rateLimits.claude, { status: 'error', error: 'Claude usage is unavailable.', updatedAt: NOW - 12 * 60_000 });
    const keptDeps: MainDeps = { ...deps, run: fakeRunner(() => ({ code: 0, stdout: JSON.stringify(data), stderr: '' })) };
    stdout = [];
    await main(['status'], io, keptDeps);
    expect(out()).toMatch(/^ {2}claude +\d+ models, usage retained \(Claude usage is unavailable\.\), updated 12m ago$/m);
    expect(out()).not.toMatch(/^ {2}claude +\d+ models, usage ok/m);
    stdout = [];
    await main(['status', '--json'], io, keptDeps);
    const usage = JSON.parse(out()).agents.find((a: { agent: string }) => a.agent === 'claude').usage;
    expect(usage).toMatchObject({ status: 'ok', retained: true, error: 'Claude usage is unavailable.', updatedAt: NOW - 12 * 60_000 });
    expect(usage).not.toHaveProperty('standIn');
  });

  it('status holds no points for a record that is no longer live (#10d)', async () => {
    const d = await routed();
    stdout = [];
    expect(await main(['release', '--reservation', d.reservation.id, '--outcome', 'failed-before-launch'], io, deps)).toBe(0);
    stdout = [];
    await main(['status', '--json'], io, deps);
    const r = JSON.parse(out()).reservations.find((x: { id: string }) => x.id === d.reservation.id);
    expect(r).toMatchObject({ state: 'failed_before_launch', live: false });
    expect(r.buckets).toEqual([{ pool: 'session', percentPoints: 0 }, { pool: 'weekly', percentPoints: 0 }]);
  });

  it('status computes a record\'s points with the plan it was reserved on (#10d)', async () => {
    writeFileSync(configPath(), JSON.stringify({ reservations: { overrides: [{ agent: 'claude', plan: 'max_5x', scale: 2 }] } }));
    const onPlan = (plan: string, updatedAt: number): MainDeps => {
      const data = JSON.parse(orcaFixture);
      Object.assign(data.result.rateLimits.claude, { planType: plan, updatedAt });
      return { ...deps, run: fakeRunner(() => ({ code: 0, stdout: JSON.stringify(data), stderr: '' })) };
    };
    stdout = [];
    expect(await main(claudeRoute, io, onPlan('max_5x', NOW))).toBe(0);
    const d = JSON.parse(out());
    expect(d.reservation.buckets.map((b: { percentPoints: number }) => b.percentPoints)).toEqual([3, 3]);
    expect(ledger().reservations).toMatchObject([{ id: d.reservation.id, plan: 'max_5x' }]);
    // The account moves to another plan: the record keeps the points it was reserved with.
    stdout = [];
    await main(['status', '--json'], io, { ...onPlan('pro', NOW + 60_000), now: NOW + 60_000 });
    const r = JSON.parse(out()).reservations.find((x: { id: string }) => x.id === d.reservation.id);
    expect(r).toMatchObject({ live: true, plan: 'max_5x' });
    expect(r.buckets.map((b: { percentPoints: number }) => b.percentPoints)).toEqual([3, 3, 3]);
  });
});

describe('final audit: status and setup', () => {
  const ledgerFile = () => join(process.env.ORCACOMPASS_HOME!, 'cache', 'reservations.json');
  const seed = (reservations: object[]) => {
    mkdirSync(join(process.env.ORCACOMPASS_HOME!, 'cache'), { recursive: true });
    writeFileSync(ledgerFile(), JSON.stringify({ version: 2, reservations, snapshots: {} }));
  };
  const statusJson = async (d: MainDeps = deps) => {
    stdout = [];
    expect(await main(['status', '--json'], io, d)).toBe(0);
    return JSON.parse(out());
  };
  const statusText = async (d: MainDeps = deps) => {
    stdout = [];
    expect(await main(['status'], io, d)).toBe(0);
    return out();
  };
  const tierLine = (text: string, tier: string) => text.split('\n').find((l) => l.startsWith(`  ${tier.padEnd(8)}  `));

  it('breaks a reservation down by the windows Orca reports: every window of an Antigravity group, no fallback name, no settled window', async () => {
    const bucket = (windowMinutes: number, usedPercent: number) =>
      ({ name: 'Gemini Models', group: 'Gemini Models', usedPercent, windowMinutes, resetsAt: NOW + 86_400_000, resetDescription: null });
    const data = JSON.parse(orcaFixture);
    data.result.rateLimits.antigravity = {
      provider: 'antigravity', session: null, weekly: { usedPercent: 40, windowMinutes: 10080, resetsAt: NOW + 86_400_000, resetDescription: null },
      buckets: [bucket(300, 40), bucket(10080, 10), bucket(1440, 20)], updatedAt: NOW, error: null, status: 'ok', usageMetadata: { source: 'cli' },
    };
    const agy: MainDeps = { ...deps, run: fakeRunner(() => ({ code: 0, stdout: JSON.stringify(data), stderr: '' })) };
    // A finished Gemini worker as the Antigravity adapter declares it: the 5-hour window, the group, and the fallback
    // names. A fresh reading already covered the 5-hour window; the group is still open.
    seed([{
      id: 'rsv_agy', state: 'completed', agent: 'antigravity', model: 'gemini-4-neon-high', tier: 'xpremium', effort: 'medium', scope: 'default',
      pools: ['bucket:gemini models 5h', 'bucket:gemini models', 'session', 'weekly'], settled: ['bucket:gemini models 5h'],
      createdAt: NOW - 600_000, endedAt: NOW, snapshotAt: NOW - 600_000,
    }]);
    const s = await statusJson(agy);
    const r = s.reservations.find((x: { id: string }) => x.id === 'rsv_agy');
    expect(r).toMatchObject({ state: 'completed', live: true });
    // The 1-day window is there although nothing declares it by name; `session` and `weekly` are not reported and not listed.
    expect(r.buckets).toEqual([
      { pool: 'bucket:Gemini Models 5h', percentPoints: 0, settled: true },
      { pool: 'bucket:Gemini Models', percentPoints: 2.5 },
      { pool: 'bucket:Gemini Models 1d', percentPoints: 2.5 },
    ]);
    const text = await statusText(agy);
    expect(text).toMatch(/^reservations \(1 counting against quota\):\n {2}rsv_agy {2}antigravity gemini-4-neon-high {2}completed for 0m {2}\(Gemini Models \+2\.5 pp, Gemini Models 1d \+2\.5 pp\)$/m);
  });

  it('lists the declared windows of a record whose quota identity has no readable snapshot', async () => {
    // Reserved on another account's scope: Orca's current windows are not this record's buckets.
    seed([{
      id: 'rsv_other', state: 'running', agent: 'claude', model: 'claude-sonnet-5-5', tier: 'standard', effort: 'medium', scope: 'scope-of-another-account',
      account: 'another-account', pools: ['session', 'weekly', 'monthly'], createdAt: NOW, startedAt: NOW, snapshotAt: NOW,
    }]);
    const r = (await statusJson()).reservations.find((x: { id: string }) => x.id === 'rsv_other');
    expect(r.buckets).toEqual([{ pool: 'session', percentPoints: 1.5 }, { pool: 'weekly', percentPoints: 1.5 }, { pool: 'monthly', percentPoints: 1.5 }]);
  });

  describe('a preferred route that is a structural upgrade', () => {
    // Cursor only, with its Light-cost models banned: nothing in the Light cost tier covers a Light job.
    const lightCost = ['claude-haiku-5-5', 'deepseek-v41-flash-1017', 'gpt-5-mini', 'gpt-5.4-nano', 'gpt-5.6-luna'];
    const configured = (pins: object) => writeFileSync(configPath(), JSON.stringify({ allowAgents: ['cursor'], banModels: lightCost, pins }));
    const setupJson = async () => {
      stdout = [];
      expect(await main(['setup', '--json'], io, deps)).toBe(0);
      return JSON.parse(out());
    };

    it('stays hidden in status and setup while no preference names it', async () => {
      configured({});
      stdout = [];
      expect(await main(['route', '--tier', 'light', '--json', '--dry-run'], io, deps)).toBe(0);
      expect(JSON.parse(out())).toMatchObject({ status: 'ok', upgraded: true, tier: 'standard', route: { agent: 'cursor', model: 'grok-4.7-low' } });
      const s = await statusJson();
      expect(s.tiers.light).toEqual({ status: 'none', alternatives: [], warnings: [] });
      expect(tierLine(await statusText(), 'light')).toBe('  light     no candidates');
      expect((await setupJson()).tiers.light).toEqual({ pick: null, preferred: null, options: [], warnings: [] });
    });

    it.each([
      ['a model', { agent: 'cursor', model: 'grok-4.7' }],
      ['an effort variant of it', { agent: 'cursor', model: 'grok-4.7-low' }],
      ['the agent', { agent: 'cursor' }],
    ])('is shown in status and setup when the tier\'s preference names %s', async (_what, pin) => {
      configured({ light: pin });
      const s = await statusJson();
      expect(s.tiers.light).toMatchObject({ status: 'ok', pick: { agent: 'cursor', model: 'grok-4.7-low' }, warnings: ['no model in the economy cost tier covers the job; using standard'] });
      expect(s.tiers.light.pick.reason).toMatch(/\(standard cost tier\)$/);
      const text = await statusText();
      expect(tierLine(text, 'light')).toMatch(/^ {2}light {5}cursor · grok-4\.7-low \(high\) — .*\(standard cost tier\)$/);
      expect(text).not.toContain('light     no candidates');
      const setup = await setupJson();
      expect(setup.tiers.light).toMatchObject({ pick: { agent: 'cursor', model: 'grok-4.7-low' }, preferred: pin, warnings: ['no model in the economy cost tier covers the job; using standard'] });
      expect(setup.tiers.light.options[0]).toMatchObject({ agent: 'cursor', model: 'grok-4.7', blocked: false });
    });

    it('stays hidden when the upgrade is not the preferred route', async () => {
      // The preference names a model the agent does not list: it is skipped, and the upgrade is an automatic one.
      configured({ light: { agent: 'cursor', model: 'no-such-model' } });
      const s = await statusJson();
      expect(s.tiers.light).toMatchObject({ status: 'none', alternatives: [], warnings: [] });
      expect(s.tiers.light).not.toHaveProperty('pick');
      expect((await setupJson()).tiers.light).toMatchObject({ pick: null, options: [] });
    });
  });

  it('does not call a route held only by preferRiskLimit one above the risk threshold', async () => {
    // Claude only; the preferred Sonnet does not cover a Frontier job and is over the 20% preference limit at 51.75%.
    writeFileSync(configPath(), JSON.stringify({
      allowAgents: ['claude'], banModels: ['claude-opus', 'claude-fable'], pins: { frontier: { agent: 'claude', model: 'claude-sonnet-5-5' } }, preferRiskLimit: 20,
    }));
    const s = await statusJson();
    expect(s.tiers.frontier.options.use.map((u: { model: string; preferred?: boolean; quota: { status: string } }) => [u.model, u.preferred, u.quota.status]))
      .toEqual([['claude-sonnet-5-5', true, 'available']]);
    const line = tierLine(await statusText(), 'frontier')!;
    expect(line).toMatch(/^ {2}frontier {2}nothing is routed automatically; your decision: wait 2d, use 1 route \(held only by preferRiskLimit\), lower the requirements \(\d+ routes?\)$/);
    expect(line).not.toContain('above the risk threshold');
  });

  it('still says above the risk threshold for routes that are', async () => {
    const tight = JSON.parse(orcaFixture);
    tight.result.rateLimits.claude.weekly.usedPercent = 93;
    writeFileSync(configPath(), JSON.stringify({ allowAgents: ['claude'] }));
    const claudeTight: MainDeps = { ...deps, run: fakeRunner(() => ({ code: 0, stdout: JSON.stringify(tight), stderr: '' })) };
    expect(tierLine(await statusText(claudeTight), 'daily')).toMatch(/^ {2}daily {5}nothing below the risk threshold; your decision: wait 2d, use \d+ routes? above the risk threshold/);
  });

  it('names each kind of USE route when only some are above the risk threshold', async () => {
    // Codex at 93% of its weekly quota: its routes are above the threshold. Claude is at 50%, and its only model
    // left is the preferred Haiku, over the 20% preference limit: held, but nowhere near the threshold.
    const data = JSON.parse(orcaFixture);
    data.result.rateLimits.codex.weekly.usedPercent = 93;
    const codexTight: MainDeps = { ...deps, run: fakeRunner(() => ({ code: 0, stdout: JSON.stringify(data), stderr: '' })) };
    writeFileSync(configPath(), JSON.stringify({
      allowAgents: ['claude', 'codex'], banModels: ['claude-sonnet', 'claude-opus', 'claude-fable'],
      pins: { daily: { agent: 'claude', model: 'claude-haiku-5-5' } }, preferRiskLimit: 20,
    }));
    const s = await statusJson(codexTight);
    const use: { agent: string; preferred?: boolean; quota: { status: string } }[] = s.tiers.daily.options.use;
    expect(use[0]).toMatchObject({ agent: 'claude', model: 'claude-haiku-5-5', preferred: true, quota: { status: 'available' } });
    const above = use.filter((u) => u.quota.status === 'high').length;
    expect(above).toBe(use.length - 1);
    expect(above).toBeGreaterThan(0);
    const line = tierLine(await statusText(codexTight), 'daily')!;
    expect(line).toMatch(/^ {2}daily {5}nothing is routed automatically; your decision: wait \d+[hd], use /);
    expect(line).toContain(`, use ${use.length} routes (${above} above the risk threshold, 1 held only by preferRiskLimit)`);
  });
});
