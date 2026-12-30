// Issue #48 through the CLI: the `no-quota` switch, the `agents` output, a route without a reservation, and
// `verify` and `release` for that route. Orca's reading is a synthetic one; nothing here reaches a real account.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, type MainDeps } from '../src/cli.js';
import { configPath } from '../src/paths.js';
import { readTextFile } from '../src/placements/agents/deps.js';
import { fakeDeps, NOW, orcaFixture } from './helpers/fakes.js';

let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const out = () => stdout.join('\n');
const err = () => stderr.join('\n');
const savedHome = process.env.ORCACOMPASS_HOME;

beforeEach(() => {
  process.env.ORCACOMPASS_HOME = mkdtempSync(join(tmpdir(), 'oc-noquota-'));
  const ambientHome = mkdtempSync(join(tmpdir(), 'oc-ambient-home-'));
  mkdirSync(join(ambientHome, '.grok'));
  writeFileSync(join(ambientHome, '.grok', 'models_cache.json'), JSON.stringify({ models: {} }));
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

const NO_QUOTA = 'Antigravity usage is not available. agy reported no quota for this account.';
const MODEL = 'gemini-3.8-flash-high';
const SKIP_OFF = 'Orca has no quota data for this account, which may be billed per use: check with the user before allowing it with orcacompass no-quota on';
const SKIP_ON = 'no quota data: used only when named with --use or as the only --agent';
const CHARGES = 'Antigravity accounts Orca reports no quota for may be billed per use: OrcaCompass runs one only when you name it, with a warning, and never on its own. If the user has not agreed to possible charges, check with them first.';

/** A machine with only Antigravity installed, and Orca reporting it signed in with no quota to read. */
const withNoQuotaAccount = (extra: Record<string, unknown> = {}): MainDeps => {
  const orca = JSON.parse(orcaFixture);
  orca.result.rateLimits.antigravity = {
    provider: 'antigravity', session: null, weekly: null, status: 'unavailable', error: NO_QUOTA, updatedAt: NOW,
    usageMetadata: { source: 'cli', attemptedSources: ['cli'], failureKind: 'usage-unavailable' }, ...extra,
  };
  return {
    ...fakeDeps, readFile: readTextFile, find: (name) => (name === 'agy' ? '/fake/bin/agy' : undefined),
    run: async (_cmd, args) => (args[0] === 'account'
      ? { code: 0, stdout: JSON.stringify(orca), stderr: '' }
      : args[0] === 'models' ? { code: 0, stdout: `${MODEL}\tExample\n`, stderr: '' } : { code: 1, stdout: '', stderr: 'unexpected' }),
  };
};
const config = (extra: object = {}) => writeFileSync(configPath(), JSON.stringify({ tierOverrides: { 'gemini-3.8-flash': 'daily' }, cursorAuto: false, ...extra }));
const routeArgs = ['route', '--tier', 'light', '--agent', 'antigravity', '--effort', 'high', '--json'];

describe('no-quota', () => {
  it.each([false, true])('does not recommend a no-quota provider in setup (opt-in %s)', async (allowNoQuotaAgents) => {
    config({ allowNoQuotaAgents });
    expect(await main(['setup', '--preview', '--json'], io, withNoQuotaAccount())).toBe(0);
    const result = JSON.parse(out());
    expect(result).toMatchObject({ ready: false, availableAgents: [], tiers: { light: { pick: null, options: [] } } });
    expect(result.agents.find((a: { id: string }) => a.id === 'antigravity').reason).toContain('no quota data');
  });

  it('shows off by default and changes nothing by looking', async () => {
    expect(await main(['no-quota'], io, fakeDeps)).toBe(0);
    expect(out()).toBe('no-quota: off (default; turn on: orcacompass no-quota on)');
    expect(() => readFileSync(configPath(), 'utf8')).toThrow();
    stdout = [];
    expect(await main(['no-quota', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out())).toEqual({ configPath: configPath(), allowNoQuotaAgents: false });
  });
  it('on writes the setting and prints the sentence about charges; off removes it again', async () => {
    writeFileSync(configPath(), '{\n  "cursorAuto": false\n}\n');
    expect(await main(['no-quota', 'on'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ cursorAuto: false, allowNoQuotaAgents: true });
    expect(stdout).toEqual([`wrote ${configPath()}`, CHARGES, 'no-quota: on (turn off: orcacompass no-quota off)']);
    stdout = [];
    expect(await main(['no-quota'], io, fakeDeps)).toBe(0);
    expect(out()).toBe('no-quota: on (turn off: orcacompass no-quota off)');
    stdout = [];
    expect(await main(['no-quota', 'off'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toEqual({ cursorAuto: false });
    expect(stdout).toEqual([`wrote ${configPath()}`, 'no-quota: off (default; turn on: orcacompass no-quota on)']);
    stdout = [];
    expect(await main(['no-quota', 'ON', '--json'], io, fakeDeps)).toBe(0);
    expect(JSON.parse(out())).toEqual({ configPath: configPath(), allowNoQuotaAgents: true });
  });
  it('rejects anything else, and a setting that is not a boolean', async () => {
    expect(await main(['no-quota', 'maybe'], io, fakeDeps)).toBe(1);
    expect(err()).toContain('unknown no-quota setting "maybe" (expected on or off)');
    expect(await main(['no-quota', 'on', 'off'], io, fakeDeps)).toBe(1);
    writeFileSync(configPath(), '{"allowNoQuotaAgents":"yes"}');
    expect(await main(['no-quota'], io, fakeDeps)).toBe(2);
    expect(err()).toContain('allowNoQuotaAgents must be a boolean');
  });
  it('is listed in the help', async () => {
    expect(await main(['help'], io, fakeDeps)).toBe(0);
    expect(out()).toMatch(/^ {2}no-quota \[on\|off\] \[--json\]/m);
  });
});

describe('agents with a no-quota account', () => {
  it('off: skipped, with the text that names the switch, and the switch shown', async () => {
    config();
    expect(await main(['agents', '--json'], io, withNoQuotaAccount())).toBe(0);
    const a = JSON.parse(out());
    expect(a.allowNoQuotaAgents).toBe(false);
    expect(a.agents.find((x: { agent: string }) => x.agent === 'antigravity')).toMatchObject({
      orcaUsage: 'unavailable', orcaUsageError: NO_QUOTA, used: false, verdict: `not used: ${SKIP_OFF}`,
    });
    stdout = [];
    expect(await main(['agents'], io, withNoQuotaAccount())).toBe(0);
    expect(out()).toMatch(/^no-quota: off \(default; turn on: orcacompass no-quota on\)$/m);
    expect(out()).toMatch(new RegExp(`^antigravity\\s+yes\\s+\\S+\\s+unavailable\\s+yes\\s+not used: ${SKIP_OFF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  });
  it('on: offered only, and the switch shown', async () => {
    config({ allowNoQuotaAgents: true });
    expect(await main(['agents', '--json'], io, withNoQuotaAccount())).toBe(0);
    const a = JSON.parse(out());
    expect(a.allowNoQuotaAgents).toBe(true);
    expect(a.agents.find((x: { agent: string }) => x.agent === 'antigravity')).toMatchObject({
      orcaUsage: 'unknown', used: true, verdict: `offered only: ${SKIP_ON}`,
    });
    stdout = [];
    expect(await main(['agents'], io, withNoQuotaAccount())).toBe(0);
    expect(out()).toMatch(/^no-quota: on \(turn off: orcacompass no-quota off\)$/m);
    expect(out()).toContain(`offered only: ${SKIP_ON}`);
  });
});

describe('route, verify and release with a no-quota account', () => {
  it('off: no route, whatever names it', async () => {
    config();
    expect(await main(routeArgs, io, withNoQuotaAccount())).toBe(0);
    const d = JSON.parse(out());
    expect(d.status).toBe('none');
    expect(d.skipped).toContainEqual({ agent: 'antigravity', reason: SKIP_OFF });
    expect(JSON.stringify(d)).not.toMatch(/not signed in/);
  });
  it('on: a named route runs with the warning and no reservation; verify and release have none to touch', async () => {
    config({ allowNoQuotaAgents: true });
    const deps = withNoQuotaAccount();
    expect(await main(routeArgs, io, deps)).toBe(0);
    const d = JSON.parse(out());
    expect(d).toMatchObject({ status: 'ok', route: { agent: 'antigravity', model: MODEL }, confidence: 'low' });
    expect(d).not.toHaveProperty('reservation');
    expect(d.warnings).toContain(`antigravity was routed because you named it, without a quota check or reservation: no quota data (${NO_QUOTA}): if the account is billed per use (Google Cloud pay-as-you-go), this worker costs money`);
    expect(() => readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'reservations.json'), 'utf8')).not.toThrow();
    expect(JSON.parse(readFileSync(join(process.env.ORCACOMPASS_HOME!, 'cache', 'reservations.json'), 'utf8')).reservations).toEqual([]);

    // verify polls until its clock moves on: the fake sleep has to advance it.
    let now = NOW + 60_000;
    const started = {
      ...deps, sleep: async (ms: number) => { now += ms; }, clock: () => now,
      run: async (cmd: string, args: string[], opts?: never) => {
        if (args[0] !== 'orchestration') return deps.run!(cmd, args, opts);
        const result = args[1] === 'worker-show'
          ? { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch: { effective: { agent: 'antigravity', model: MODEL } } } } }
          : { projection: { stage: { activity: 'working' }, outcome: 'in_progress', liveness: { verdict: 'live' } }, terminal: { tail: ['=== TASK ===', 'working'] } };
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result }) };
      },
    } as MainDeps;
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_9', '--json'], io, started)).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ status: 'started', reservation: null });
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_9'], io, started)).toBe(0);
    expect(out()).toContain('reservation: none matched this worker (route with orcacompass to reserve quota)');
    stdout = [];
    expect(await main(['release', '--dispatch', 'ctx_9', '--json'], io, started)).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ reservation: null });
    stdout = [];
    expect(await main(['release', '--dispatch', 'ctx_9'], io, started)).toBe(0);
    expect(out()).toBe('reservation: none matched this worker (route with orcacompass to reserve quota)');
  });
  it('on: a route that does not name it only offers it, marked, under options.use', async () => {
    config({ allowNoQuotaAgents: true });
    expect(await main(['route', '--tier', 'light', '--json'], io, withNoQuotaAccount())).toBe(0);
    const d = JSON.parse(out());
    expect(d.status).toBe('decide');
    expect(d.options.use).toMatchObject([{ agent: 'antigravity', model: MODEL, noQuota: true, use: `--use antigravity/${MODEL}` }]);
    expect(d.options.use[0].reason).toContain('ask the user first');
    expect(d).not.toHaveProperty('reservation');
    stdout = [];
    expect(await main(['route', '--tier', 'light'], io, withNoQuotaAccount())).toBe(0);
    expect(out()).toMatch(/^  USE: antigravity gemini-3.8-flash-high with --use antigravity\/gemini-3.8-flash-high \(no quota data .*; ask the user first\)$/m);
    expect(out()).toContain('warning: antigravity is offered, not routed');
  });
});
