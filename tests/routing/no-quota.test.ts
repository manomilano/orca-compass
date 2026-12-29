// Issue #48: an Antigravity account Orca reports no quota for. Off (the default) it behaves as in 0.3.2 and is
// skipped as before, with a text that names the opt-in. On (`allowNoQuotaAgents`) it runs when a request names it,
// and is otherwise only offered, never taken automatically.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { routeAndReserve, syncReservations } from '../../src/routing/allocate.js';
import { readOrcaUsage, withNoQuotaOptIn } from '../../src/routing/orca-usage.js';
import { quotaless } from '../../src/routing/quota.js';
import { readLedger } from '../../src/routing/reservations.js';
import { agentSkipReason, NO_QUOTA_OFF_SKIP, NO_QUOTA_SKIP, planRoute, route } from '../../src/routing/router.js';
import type { AgentUsage, Config, Environment, LaunchModel, RouteRequest } from '../../src/types.js';
import { machineEnv, NOW, onlyModels, placed, resetOf, withPool, withUsageUpdatedAt } from '../helpers/env.js';

const MIN = 60_000;
const NO_QUOTA = 'Antigravity usage is not available. agy reported no quota for this account.';
const NOTE = `no quota data (${NO_QUOTA}): if the account is billed per use (Google Cloud pay-as-you-go), this worker costs money`;
const OFFERED = (model: string) => `antigravity is offered, not routed: it has no quota data and may be billed per use. Ask the user before taking it with --use antigravity/${model} or --agent antigravity`;
const OFF: Config = DEFAULT_CONFIG;
const ON: Config = { ...DEFAULT_CONFIG, allowNoQuotaAgents: true };
const base = machineEnv();
const metaOf = (id: string) => base.discoveries.flatMap((d) => d.models).find((m) => m.modelId === id)!.meta;
const agyPools = ['bucket:Claude and GPT models 5h', 'bucket:Claude and GPT models', 'session', 'weekly'];
const agy = (id: string): LaunchModel => ({
  agent: 'antigravity', modelId: id, meta: metaOf(id), efforts: ['low', 'medium', 'high'], effortSource: 'orca',
  launch: { kind: 'flag', model: id }, poolNames: agyPools,
});
const oc = (id: string, launchId: string): LaunchModel => ({
  agent: 'opencode', modelId: id, meta: metaOf(id), efforts: [], effortSource: 'orca',
  launch: { kind: 'flag', model: launchId }, poolNames: [], billing: 'pay per use through openrouter',
});
const withAgy = (usage: AgentUsage, opts: { opencode?: boolean; models?: string[] } = {}): Environment => placed({
  ...base,
  discoveries: [
    ...base.discoveries,
    { agent: 'antigravity', installed: true, models: (opts.models ?? ['claude-sonnet-5-5', 'claude-opus-5-5']).map(agy) },
    ...(opts.opencode ? [{ agent: 'opencode', installed: true, models: [oc('claude-sonnet-5-5', 'openrouter/anthropic/claude-sonnet-5.5')] }] : []),
  ],
  usage: { ...base.usage, antigravity: usage },
});
// What the reader makes of Orca's answer, and what the environment holds for it with the opt-in on.
const reading: AgentUsage = { agent: 'antigravity', status: 'unavailable', pools: {}, account: 'acct', error: NO_QUOTA, noQuota: true };
const optedIn: AgentUsage = { ...reading, status: 'unknown' };
const subscriptionsAt = (env: Environment, usedPercent: number): Environment => {
  let e = env;
  for (const [agent, pools] of [['claude', ['session', 'weekly', 'fableWeekly']], ['codex', ['weekly']], ['cursor', ['monthly', 'bucket:Other Models']]] as const) {
    for (const p of pools) e = withPool(e, agent, p, { usedPercent });
  }
  return e;
};
const daily: RouteRequest = { tier: 'daily' };
const useAgy: RouteRequest = { tier: 'daily', use: { agent: 'antigravity', model: 'claude-sonnet-5-5' } };
const onlyAgy: RouteRequest = { tier: 'daily', agents: ['antigravity'] };
const preferAgy = (config: Config): Config => ({ ...config, pins: { daily: { agent: 'antigravity', model: 'claude-sonnet-5-5' } } });
const alone = (env: Environment): Environment => ({ ...env, discoveries: env.discoveries.filter((d) => d.agent === 'antigravity') });

const read = async (agent: string, entry: Record<string, unknown>) => {
  const stdout = JSON.stringify({ ok: true, result: { rateLimits: { [agent]: { provider: agent, session: null, weekly: null, ...entry } } } });
  return (await readOrcaUsage(async () => ({ code: 0, stdout, stderr: '' }) as never))[agent];
};
const meta = (failureKind: string) => ({ usageMetadata: { source: 'cli', attemptedSources: ['cli'], failureKind, authProvenance: 'host:email:someone' } });

describe('reader', () => {
  it('marks a signed-in Antigravity account without quota and leaves it unavailable', async () => {
    const u = await read('antigravity', { status: 'unavailable', error: NO_QUOTA, ...meta('usage-unavailable') });
    expect(u).toMatchObject({ status: 'unavailable', pools: {}, noQuota: true, error: NO_QUOTA });
    expect(u.account).toBeDefined();
  });
  it('marks nothing else', async () => {
    for (const kind of ['missing-credentials', 'cli-unavailable', 'keychain-unavailable']) {
      const u = await read('antigravity', { status: 'unavailable', error: 'x', ...meta(kind) });
      expect(u.status).toBe('unavailable');
      expect(u.noQuota).toBeUndefined();
    }
    expect((await read('antigravity', { status: 'unavailable', error: 'x' })).noQuota).toBeUndefined();
    const failed = await read('antigravity', { status: 'error', error: 'timed out', ...meta('usage-unavailable') });
    expect(failed).toMatchObject({ status: 'unknown' });
    expect(failed.noQuota).toBeUndefined();
    const claude = await read('claude', { status: 'unavailable', error: 'Usage appears when a Claude session runs.', ...meta('usage-unavailable') });
    expect(claude).toMatchObject({ status: 'unavailable' });
    expect(claude.noQuota).toBeUndefined();
  });
  it('the opt-in turns only a marked reading into unknown usage', () => {
    const signedOut: AgentUsage = { agent: 'antigravity', status: 'unavailable', pools: {}, error: 'Sign in' };
    const usage = { antigravity: reading, grok: signedOut } as Record<string, AgentUsage>;
    expect(withNoQuotaOptIn(usage, OFF)).toBe(usage);
    expect(withNoQuotaOptIn(usage, ON)).toEqual({ antigravity: optedIn, grok: signedOut });
  });
});

describe('off (the default): as in 0.3.2, only the text differs', () => {
  const env = withAgy(reading);
  const signedOut = withAgy({ ...reading, noQuota: undefined, error: 'Sign in with `agy`, then refresh usage.' });
  const agyOf = (e: Environment) => e.discoveries.find((d) => d.agent === 'antigravity')!;

  it('names the cause and the command that turns it on', () => {
    expect(agentSkipReason(agyOf(env), env, OFF)).toBe(NO_QUOTA_OFF_SKIP);
    expect(NO_QUOTA_OFF_SKIP).toBe('Orca has no quota data for this account, which may be billed per use: check with the user before allowing it with orcacompass no-quota on');
    expect(NO_QUOTA_OFF_SKIP).not.toMatch(/not signed in/);
  });
  it('is skipped on every path, --use and --agent included, and never offered', () => {
    for (const req of [useAgy, onlyAgy]) {
      const d = route(req, env, OFF);
      expect(d.status).toBe('none');
      expect(d.reasons.join('\n')).toContain(NO_QUOTA_OFF_SKIP);
    }
    for (const used of [50, 93, 100]) {
      const d = route(daily, subscriptionsAt(env, used), OFF);
      expect(d.options?.use.some((u) => u.agent === 'antigravity') ?? false).toBe(false);
      expect(d.route?.agent).not.toBe('antigravity');
      expect(d.skipped).toContainEqual({ agent: 'antigravity', reason: NO_QUOTA_OFF_SKIP });
    }
    expect(route(daily, subscriptionsAt(env, 100), preferAgy(OFF)).options?.use.some((u) => u.agent === 'antigravity') ?? false).toBe(false);
    expect(route(daily, alone(env), OFF).status).toBe('none');
  });
  it('routes exactly like a signed-out Antigravity on every path', () => {
    const shape = (e: Environment, req: RouteRequest, config: Config) => {
      const d = route(req, e, config);
      return { ...d, reasons: [], skipped: d.skipped.map((s) => ({ ...s, reason: s.agent === 'antigravity' ? '' : s.reason })), warnings: [] };
    };
    for (const req of [daily, useAgy, onlyAgy, { tier: 'daily', agents: ['claude', 'antigravity'] } as RouteRequest]) {
      for (const used of [0, 93, 100]) expect(shape(subscriptionsAt(env, used), req, preferAgy(OFF))).toEqual(shape(subscriptionsAt(signedOut, used), req, preferAgy(OFF)));
    }
  });
  it('treats a stored snapshot as 0.3.2 does: an unavailable reading deletes it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-quota-'));
    try {
      const snapshot: AgentUsage = { agent: 'antigravity', status: 'ok', updatedAt: NOW, account: 'acct', scope: 's', pools: { 'bucket:Claude and GPT models': { name: 'bucket:Claude and GPT models', kind: 'long', usedPercent: 40, windowMinutes: 10080, resetsAt: resetOf(10080), group: 'Claude and GPT models' } } };
      syncReservations({ antigravity: snapshot }, NOW, OFF, dir);
      expect(readLedger(dir).snapshots.antigravity).toBeDefined();
      const merged = syncReservations(withNoQuotaOptIn({ antigravity: reading }, OFF), NOW + 5 * MIN, OFF, dir).usage.antigravity;
      expect(merged).toMatchObject({ status: 'unavailable', pools: {} });
      expect(readLedger(dir).snapshots).toEqual({});
      expect(quotaless(merged, OFF)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('a regular subscription Orca reports as ok routes as today', () => {
    const subscriber: AgentUsage = { agent: 'antigravity', status: 'ok', updatedAt: NOW, account: 'acct', scope: 's', pools: { 'bucket:Claude and GPT models': { name: 'bucket:Claude and GPT models', kind: 'long', usedPercent: 10, windowMinutes: 10080, resetsAt: resetOf(10080), group: 'Claude and GPT models' } } };
    for (const config of [OFF, ON]) {
      const e = subscriptionsAt(withAgy(subscriber), 100);
      const plan = planRoute(daily, e, config);
      expect(plan.decision).toMatchObject({ status: 'ok', route: { agent: 'antigravity' } });
      expect(plan.decision.warnings.join('\n')).not.toMatch(/billed|no quota data/);
      expect(plan.reserve).toBeDefined();
      expect(route(useAgy, e, config)).toMatchObject({ status: 'ok', route: { agent: 'antigravity' } });
    }
  });
});

describe('on: a request that names it runs, with a warning and no reservation', () => {
  const env = withAgy(optedIn);
  const WARNING = `antigravity was routed because you named it, without a quota check or reservation: ${NOTE}`;
  it.each([['--use', useAgy], ['--agent antigravity', onlyAgy]] as const)('%s', (_label, req) => {
    const plan = planRoute(req, env, ON);
    expect(plan.decision).toMatchObject({ status: 'ok', route: { agent: 'antigravity', model: 'claude-sonnet-5-5' }, confidence: 'low' });
    expect(plan.decision.warnings).toEqual([WARNING]);
    expect(plan.reserve).toBeUndefined();
  });
  it('reserves nothing in the ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-quota-'));
    try {
      const d = routeAndReserve(useAgy, env, ON, dir);
      expect(d.status).toBe('ok');
      expect(d.reservation).toBeUndefined();
      expect(readLedger(dir).reservations).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('runs whether the subscriptions are exhausted or healthy', () => {
    for (const used of [50, 100]) expect(route(onlyAgy, subscriptionsAt(env, used), ON).route?.agent).toBe('antigravity');
  });
  it('--agent beside another agent only offers it', () => {
    const d = route({ tier: 'daily', agents: ['claude', 'antigravity'] }, subscriptionsAt(env, 100), ON);
    expect(d.status).toBe('decide');
    expect(d.options!.use.map((u) => u.agent)).toEqual(['antigravity']);
  });
});

describe('on: it is never taken on its own', () => {
  it('healthy subscriptions: left out, with its own reason', () => {
    const d = route(daily, withAgy(optedIn), ON);
    expect(d).toMatchObject({ status: 'ok', route: { agent: 'cursor' } });
    expect(d.skipped).toContainEqual({ agent: 'antigravity', reason: NO_QUOTA_SKIP });
    expect(d.alternatives.some((a) => a.agent === 'antigravity')).toBe(false);
    expect(d.warnings).toEqual([]);
  });
  it('subscriptions at 93%: offered after the subscription routes', () => {
    const d = route(daily, subscriptionsAt(withAgy(optedIn), 93), ON);
    expect(d.status).toBe('decide');
    expect(d.route).toBeUndefined();
    expect(d.options!.use.map((u) => [u.agent, u.noQuota ?? false])).toEqual([
      ['claude', false], ['claude', false], ['claude', false], ['codex', false], ['codex', false], ['antigravity', true],
    ]);
  });
  it('case 1: every subscription at 100%, one resets in 10 minutes: WAIT and the offer, nothing routed', () => {
    const soon = withPool(subscriptionsAt(withAgy(optedIn), 100), 'codex', 'weekly', { resetsAt: NOW + 10 * MIN });
    const d = route(daily, soon, ON);
    expect(d.status).toBe('decide');
    expect(d.route).toBeUndefined();
    expect(d.launchArgs).toBeUndefined();
    expect(d.options!.wait).toMatchObject({ until: NOW + 10 * MIN });
    expect(d.options!.use).toMatchObject([{ agent: 'antigravity', model: 'claude-sonnet-5-5', noQuota: true, use: '--use antigravity/claude-sonnet-5-5', reason: `${NOTE}; ask the user first` }]);
    expect(d.warnings).toEqual([OFFERED('claude-sonnet-5-5')]);
    const lines = d.reasons.map((r) => r.slice(0, 5));
    expect(lines.indexOf('WAIT:')).toBeLessThan(lines.indexOf('USE: '));
    expect(d.reasons).toContain(`USE: antigravity claude-sonnet-5-5 with --use antigravity/claude-sonnet-5-5 (${NOTE}; ask the user first)`);
  });
  it('case 2: the subscriptions have quota but no model of theirs covers the job: offered, not routed', () => {
    const needs = { coding: 'mid', agentic: 'high', reasoning: 'high' } as const;
    let env = withAgy(optedIn, { models: ['claude-fable-5-1'] });
    env = onlyModels(onlyModels(onlyModels(env, 'claude', ['claude-haiku-5-5', 'claude-sonnet-5-5']), 'cursor', ['claude-sonnet-5-5']), 'codex', ['gpt-6-luna']);
    const d = route({ needs }, env, ON);
    expect(d.status).toBe('decide');
    expect(d.route).toBeUndefined();
    expect(d.options!.use).toMatchObject([{ agent: 'antigravity', model: 'claude-fable-5-1', noQuota: true }]);
    expect(d.options!.lower.length).toBeGreaterThan(0);
    const kinds = d.reasons.map((r) => r.slice(0, 5));
    expect(kinds.indexOf('USE: ')).toBeLessThan(kinds.indexOf('LOWER'));
  });
  it('case 3: a stored preference does not start it; it is offered first when a decision comes back', () => {
    const config = preferAgy(ON);
    const healthy = route(daily, withAgy(optedIn), config);
    expect(healthy).toMatchObject({ status: 'ok', route: { agent: 'cursor' } });
    expect(healthy.warnings).toEqual([`preferred antigravity claude-sonnet-5-5 skipped: ${NOTE}, so a preference does not start it; name it with --use`]);
    const full = route(daily, subscriptionsAt(withAgy(optedIn), 100), config);
    expect(full.status).toBe('decide');
    expect(full.options!.use[0]).toMatchObject({ agent: 'antigravity', model: 'claude-sonnet-5-5', noQuota: true, preferred: true });
    expect(route(useAgy, withAgy(optedIn), config)).toMatchObject({ status: 'ok', route: { agent: 'antigravity' } });
  });
  it('nothing else installed: decide with the offer instead of none', () => {
    const d = route(daily, alone(withAgy(optedIn)), ON);
    expect(d.status).toBe('decide');
    expect(d.options).toMatchObject({ wait: null, use: [{ agent: 'antigravity', noQuota: true }], lower: [] });
    expect(d.reasons).not.toContain('no usable agent');
  });
  it('nothing else usable and its models fall short: the lower-requirement routes are offered, marked', () => {
    const needs = { coding: 'mid', agentic: 'high', reasoning: 'high' } as const;
    const d = route({ needs }, alone(withAgy(optedIn, { models: ['claude-sonnet-5-5'] })), ON);
    expect(d.status).toBe('decide');
    expect(d.options!.use).toEqual([]);
    expect(d.options!.lower).toMatchObject([{ agent: 'antigravity', model: 'claude-sonnet-5-5', noQuota: true }]);
    expect(d.options!.lower[0].reason).toContain('ask the user first');
    expect(route({ needs, agents: ['antigravity'] }, withAgy(optedIn, { models: ['claude-sonnet-5-5'] }), ON).options!.lower).toMatchObject([{ agent: 'antigravity', noQuota: true }]);
    expect(d.warnings).toEqual(['antigravity is offered, not routed: no quota data, may be billed per use. Ask the user before taking one of these routes']);
  });
  it('excluded by the request or by config: not offered', () => {
    const full = subscriptionsAt(withAgy(optedIn), 100);
    expect(route({ tier: 'daily', excludeAgents: ['antigravity'] }, full, ON).options!.use).toEqual([]);
    expect(route({ tier: 'daily', agents: ['claude'] }, full, ON).options!.use).toEqual([]);
    expect(route(daily, full, { ...ON, denyAgents: ['antigravity'] }).options!.use).toEqual([]);
  });
});

describe('on: stored snapshots do not take it back into automatic routing', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'no-quota-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const window = (usedPercent: number) => ({ name: 'bucket:Claude and GPT models', kind: 'long' as const, usedPercent, windowMinutes: 10080, resetsAt: resetOf(10080), group: 'Claude and GPT models' });
  const subscriber = (usedPercent: number, account = 'acct'): AgentUsage =>
    ({ agent: 'antigravity', status: 'ok', updatedAt: NOW, account, scope: `scope-${account}`, pools: { 'bucket:Claude and GPT models': window(usedPercent) } });
  const at = (minutes: number, read: AgentUsage = reading) => {
    const now = NOW + minutes * MIN;
    const usage = syncReservations(withNoQuotaOptIn({ antigravity: read }, ON), now, ON, dir).usage.antigravity;
    // The other agents were read just now, so only Antigravity's snapshot ages.
    return { usage, now, env: { ...withUsageUpdatedAt(subscriptionsAt(withAgy(usage), 100), now, ['claude', 'codex', 'cursor']), now } };
  };

  it('an account that just moved to pay-as-you-go keeps its fresh snapshot, and is still only offered', () => {
    syncReservations({ antigravity: subscriber(40) }, NOW, ON, dir);
    const { usage, env } = at(5);
    expect(usage).toMatchObject({ status: 'ok', retained: true, standIn: true, noQuota: true });
    expect(quotaless(usage, ON)).toBe(true);
    const d = route(daily, env, ON);
    expect(d.status).toBe('decide');
    expect(d.route).toBeUndefined();
    expect(d.options!.use).toMatchObject([{ agent: 'antigravity', noQuota: true }]);
  });
  it('the same account named explicitly: runs on the snapshot with the warning and no reservation', () => {
    syncReservations({ antigravity: subscriber(40) }, NOW, ON, dir);
    const { env } = at(5);
    const plan = planRoute(onlyAgy, env, ON);
    expect(plan.decision).toMatchObject({ status: 'ok', route: { agent: 'antigravity' } });
    expect(plan.decision.warnings.join('\n')).toContain('without a quota check or reservation');
    expect(plan.reserve).toBeUndefined();
  });
  it('a known exhausted quota of the same account that is still valid keeps blocking it', () => {
    syncReservations({ antigravity: subscriber(100) }, NOW, ON, dir);
    const { env } = at(5);
    const d = route(daily, env, ON);
    expect(d.status).toBe('decide');
    expect(d.options!.use).toEqual([]);
    expect(route(useAgy, env, ON).status).toBe('decide');
    expect(route(useAgy, env, ON).route).toBeUndefined();
    expect(route(onlyAgy, env, ON).route).toBeUndefined();
  });
  it('a high but not exhausted snapshot: still offered, marked', () => {
    syncReservations({ antigravity: subscriber(93) }, NOW, ON, dir);
    const { env } = at(5);
    const d = route(daily, env, ON);
    expect(d.status).toBe('decide');
    expect(d.options!.use).toMatchObject([{ agent: 'antigravity', noQuota: true }]);
    expect(d.options!.use[0].reason).toContain('ask the user first');
  });
  it('the snapshot aged out: offered only, and named it runs with a low confidence', () => {
    syncReservations({ antigravity: subscriber(40) }, NOW, ON, dir);
    const { env } = at(121);
    expect(route(daily, env, ON).options!.use).toMatchObject([{ agent: 'antigravity', noQuota: true }]);
    const named = planRoute(onlyAgy, env, ON);
    expect(named.decision).toMatchObject({ status: 'ok', route: { agent: 'antigravity' }, confidence: 'low' });
    expect(named.reserve).toBeUndefined();
  });
  it('another account: the old snapshot is dropped at once and the agent is offered only', () => {
    syncReservations({ antigravity: subscriber(40, 'old-account') }, NOW, ON, dir);
    const { usage, env } = at(1);
    expect(usage).toMatchObject({ status: 'unknown', pools: {}, noQuota: true });
    expect(readLedger(dir).snapshots).toEqual({});
    expect(route(daily, env, ON).status).toBe('decide');
  });
  it('back to ok with windows: an ordinary subscription again, with the feature still on', () => {
    at(1);
    const { usage, env } = at(2, { ...subscriber(10), updatedAt: NOW + 2 * MIN });
    expect(usage.noQuota).toBeUndefined();
    expect(quotaless(usage, ON)).toBe(false);
    const plan = planRoute(daily, env, ON);
    expect(plan.decision).toMatchObject({ status: 'ok', route: { agent: 'antigravity' } });
    expect(plan.decision.warnings.join('\n')).not.toMatch(/billed|no quota data/);
    expect(plan.reserve).toBeDefined();
  });
});

describe('what stays as it is, on or off', () => {
  it.each([['off', OFF, reading], ['on', ON, optedIn]] as const)('OpenCode beside it (%s) is unchanged', (_label, config, usage) => {
    const d = route(daily, subscriptionsAt(withAgy(usage, { opencode: true }), 100), config);
    expect(d).toMatchObject({ status: 'ok', route: { agent: 'opencode' } });
    expect(d.warnings.some((w) => w.startsWith('opencode is a last-resort agent (lastResortAgents), used instead of waiting'))).toBe(true);
  });
  it('on: at 93% OpenCode comes before the offer', () => {
    const d = route(daily, subscriptionsAt(withAgy(optedIn, { opencode: true }), 93), ON);
    expect(d.status).toBe('decide');
    expect(d.options!.use.slice(-2).map((u) => [u.agent, u.lastResort ?? false, u.noQuota ?? false])).toEqual([['opencode', true, false], ['antigravity', false, true]]);
  });
  it.each([['off', OFF], ['on', ON]] as const)('unknown usage without the marker is still a low-confidence automatic route (%s)', (_label, config) => {
    const plain: AgentUsage = { agent: 'antigravity', status: 'unknown', pools: {}, account: 'acct', error: 'Orca reports no usage for antigravity' };
    const e = subscriptionsAt(withAgy(plain), 100);
    expect(route(daily, e, config)).toMatchObject({ status: 'ok', route: { agent: 'antigravity' }, confidence: 'low' });
    expect(planRoute(daily, e, config).reserve).toBeDefined();
  });
  it.each([['off', OFF], ['on', ON]] as const)('a signed-out Antigravity is skipped everywhere, --use included (%s)', (_label, config) => {
    const out: AgentUsage = { agent: 'antigravity', status: 'unavailable', pools: {}, account: 'acct', error: 'Antigravity usage is not available. Sign in with `agy`, then refresh usage.' };
    const env = withAgy(withNoQuotaOptIn({ antigravity: out }, config).antigravity);
    expect(agentSkipReason(env.discoveries.find((d) => d.agent === 'antigravity')!, env, config)).toMatch(/^not signed in or unavailable/);
    for (const req of [useAgy, onlyAgy]) expect(route(req, env, config).status).toBe('none');
    expect(route(daily, subscriptionsAt(env, 100), config).options!.use).toEqual([]);
  });
});
