import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readTextFile } from '../src/placements/agents/deps.js';
import type { Runner } from '../src/system/run.js';
import { main, type MainDeps } from '../src/cli.js';
import { cacheDir, configPath } from '../src/paths.js';
import { fakeDeps } from './helpers/fakes.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const orcaFixture = fixture('orca-account-list.json');
const cursorFixture = fixture('cursor-list-models.txt');
const codexCache = fixture('codex-models-cache.json');

const runner: Runner = async (_cmd, args) => {
  if (args[0] === 'account') return { code: 0, stdout: orcaFixture, stderr: '' };
  if (args.includes('--list-models')) return { code: 0, stdout: cursorFixture, stderr: '' };
  return { code: 1, stdout: '', stderr: `unexpected command: ${args.join(' ')}` };
};

const deps: MainDeps = {
  run: runner,
  find: (name) => (['grok', 'agy', 'muse'].includes(name) ? undefined : `/fake/bin/${name}`),
  readFile: (p) => {
    if (p.endsWith('models_cache.json')) return codexCache;
    if (p.endsWith('agent-model-catalog.json')) return undefined;
    return readTextFile(p);
  },
  env: { CODEX_HOME: '/fake/codex', CLAUDE_CONFIG_DIR: '/fake/claude', HOME: '/fake/home' },
  readOrcaAgents: async () => ({ known: true, disabled: ['cursor'], source: '/fake/orca/profile-state.db' }),
  fetchImpl: async () => {
    throw new Error('offline');
  },
  now: 1793232000000,
  // Frozen evidence: these tests name the picked models, so a new release in data/ must not move them.
  bundled: fakeDeps.bundled,
  // Update checks off, with the loud fakes: no test here may start a real process or ask npm.
  update: fakeDeps.update,
};

let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const savedHome = process.env.ORCACOMPASS_HOME;
const config = () => JSON.parse(readFileSync(configPath(), 'utf8'));
const AMBIENT_MODEL = 'claude-synthetic-ambient-9';

beforeEach(() => {
  process.env.ORCACOMPASS_HOME = mkdtempSync(join(tmpdir(), 'oc-setup-'));
  // homedir() follows these variables, so this synthetic catalog fails any test that reaches past the fake machine.
  const ambientHome = mkdtempSync(join(tmpdir(), 'oc-ambient-home-'));
  const catalogDir = join(ambientHome, '.claude', 'cache', 'model-catalog');
  mkdirSync(catalogDir, { recursive: true });
  writeFileSync(join(catalogDir, 'synthetic-account-cc.json'), JSON.stringify({ fetchedAt: deps.now, catalog: { config: { models: [{ id: AMBIENT_MODEL }] } } }));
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

/** Runs `setup` with the answers typed one per line; returns the exit code and everything the wizard printed. */
async function wizard(answers: string[], extra: MainDeps = {}): Promise<{ code: number; screen: string }> {
  const input = new PassThrough();
  const output = new PassThrough();
  let screen = '';
  output.on('data', (chunk) => (screen += String(chunk)));
  input.end(answers.map((a) => `${a}\n`).join(''));
  const code = await main(['setup'], io, { ...deps, ...extra, terminal: { input, output } });
  return { code, screen };
}

const INITIAL = '{\n  "cursorAuto": false,\n  "banModels": ["grok-9"]\n}\n';
const CONFIGURED = {
  denyAgents: ['codex'],
  pins: { advanced: { agent: 'claude', model: 'claude-sonnet-5-5' } },
  preferRiskLimit: 120,
  banModels: ['claude-haiku'],
};


describe('fake machine', () => {
  it('keeps a Claude catalog in the ambient home out of discovery', async () => {
    expect(await main(['status', '--json'], io, deps)).toBe(0);
    expect(stdout.join('\n')).not.toContain(AMBIENT_MODEL);
  });
});

describe('setup --json', () => {
  it('prints one document with agents, tiers, families and the current config', async () => {
    writeFileSync(configPath(), JSON.stringify(CONFIGURED));
    expect(await main(['setup', '--json'], io, deps)).toBe(0);
    const j = JSON.parse(stdout.join('\n'));
    expect(Object.keys(j)).toEqual(['configPath', 'configExists', 'orcaAgents', 'config', 'defaultPreferRiskLimit', 'agents', 'tiers', 'families']);
    expect(j).toMatchObject({ configPath: configPath(), configExists: true, defaultPreferRiskLimit: 90 });
    expect(j.orcaAgents).toEqual({ known: true, disabled: ['cursor'], source: '/fake/orca/profile-state.db' });
    expect(j.config).toEqual({ allowAgents: null, ...CONFIGURED });

    expect(j.agents.map((a: { agent: string }) => a.agent)).toEqual(['claude', 'codex', 'cursor', 'grok', 'antigravity', 'opencode', 'muse']);
    for (const a of j.agents) {
      expect(a).toEqual({
        agent: expect.any(String),
        installed: expect.any(Boolean),
        enabledInOrca: expect.stringMatching(/^(yes|no|unknown)$/),
        orcaUsage: expect.stringMatching(/^(ok|unavailable|unknown)$/),
        models: expect.any(Number),
        chosen: expect.any(Boolean),
        preselected: expect.any(Boolean),
        verdict: expect.stringMatching(/^(used|not used: .+)$/),
      });
    }
    const agent = (id: string) => j.agents.find((a: { agent: string }) => a.agent === id);
    expect(agent('claude')).toMatchObject({ chosen: true, preselected: true, verdict: 'used' });
    expect(agent('codex')).toMatchObject({ chosen: false, preselected: false, verdict: 'not used: excluded by config' });
    expect(agent('cursor')).toMatchObject({ enabledInOrca: 'no', chosen: true, preselected: false });
    expect(agent('muse')).toMatchObject({ installed: false, models: 0, preselected: false });

    expect(Object.keys(j.tiers)).toEqual(['light', 'daily', 'advanced', 'frontier']);
    for (const t of Object.values(j.tiers) as Record<string, unknown>[]) {
      expect(Object.keys(t)).toEqual(['pick', 'preferred', 'options', 'warnings']);
      if (t.pick !== null) {
        expect(t.pick).toEqual({ agent: expect.any(String), model: expect.any(String), effort: expect.toBeOneOf([null, expect.any(String)]) });
      }
      for (const o of t.options as unknown[]) {
        expect(o).toEqual({
          agent: expect.any(String), model: expect.any(String), blocked: expect.any(Boolean),
          usagePercent: expect.toBeOneOf([null, expect.any(Number)]), reason: expect.any(String),
        });
      }
      expect(t.warnings).toEqual(expect.any(Array));
    }
    expect(j.tiers.advanced).toMatchObject({
      pick: { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' },
      preferred: { agent: 'claude', model: 'claude-sonnet-5-5' },
      // Sonnet covers Advanced needs at Daily cost; older Opus 5 shares Opus 5.5's cost tier and is hidden.
      options: expect.arrayContaining(['claude-sonnet-5-5', 'claude-opus-5-5'].map((model) =>
        expect.objectContaining({ agent: 'claude', model, blocked: false, usagePercent: 52 }))),
    });
    expect(j.tiers.light.preferred).toBeNull();

    for (const f of j.families) expect(f).toEqual({ family: expect.any(String), models: expect.any(Array), banned: expect.any(Boolean) });
    const families = j.families.map((f: { family: string }) => f.family);
    expect(families).toEqual([...families].sort());
    expect(j.families.find((f: { family: string }) => f.family === 'claude-haiku')).toMatchObject({
      banned: true, models: expect.arrayContaining([{ agent: 'claude', model: 'claude-haiku-5-5' }]),
    });
  });

  it('works without a terminal and reports a missing config', async () => {
    expect(await main(['setup', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(stdout.join('\n'))).toMatchObject({ configExists: false, config: { allowAgents: null, denyAgents: [], pins: {}, banModels: [] } });
  });
});

describe('setup --skip', () => {
  it('creates the config without changing any setting, so setup is not offered again', async () => {
    expect(await main(['setup', '--skip', '--json'], io, deps)).toBe(0);
    const j = JSON.parse(stdout.join('\n'));
    expect(j.agentsUsed).toEqual(expect.arrayContaining(['claude', 'codex']));
    expect(j.agentsUsed).not.toContain('cursor'); // switched off in Orca in the fixture
    expect(config()).toEqual({});
    stdout = [];
    expect(await main(['setup', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(stdout.join('\n')).configExists).toBe(true);
  });

  it('keeps an existing config as it is', async () => {
    writeFileSync(configPath(), INITIAL);
    expect(await main(['setup', '--skip'], io, deps)).toBe(0);
    expect(readFileSync(configPath(), 'utf8')).toBe(INITIAL);
    expect(stdout.join('\n')).toMatch(/Setup skipped; defaults kept in .*\nAgents used now: claude, codex \(they follow the agents enabled in Orca\)\./);
  });
});

describe('setup --complete', () => {
  it('finishes chat setup with defaults and preserves existing settings on repeat', async () => {
    expect(await main(['setup', '--complete', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(stdout.join('\n')).configExists).toBe(true);
    expect(config()).toEqual({});
    writeFileSync(configPath(), INITIAL);
    stdout = [];
    expect(await main(['setup', '--complete'], io, deps)).toBe(0);
    expect(readFileSync(configPath(), 'utf8')).toBe(INITIAL);
    expect(stdout.join('\n')).toContain('Setup complete');
  });

  it('rejects completing and skipping together', async () => {
    expect(await main(['setup', '--complete', '--skip'], io, deps)).toBe(1);
  });
});

describe('setup with a preferred unranked model', () => {
  const REASON = 'Manually preferred model; benchmark data unavailable. Task coverage could not be verified.';
  // Codex also lists a model no benchmark covers.
  const withMystery: MainDeps = {
    ...deps,
    readFile: (p) => {
      if (!p.endsWith('models_cache.json')) return deps.readFile!(p);
      const cache = JSON.parse(codexCache);
      const levels = ['low', 'medium', 'high'].map((effort) => ({ effort, description: effort }));
      cache.models.push({ slug: 'mystery-9', display_name: 'Mystery 9', visibility: 'list', priority: 99, default_reasoning_level: 'medium', supported_reasoning_levels: levels });
      return JSON.stringify(cache);
    },
  };
  const PINNED = { pins: { frontier: { agent: 'codex', model: 'mystery-9' } } };

  it('keeps the informational reason on the pick in setup --json, and only there', async () => {
    writeFileSync(configPath(), JSON.stringify(PINNED));
    expect(await main(['setup', '--json'], io, withMystery)).toBe(0);
    const j = JSON.parse(stdout.join('\n'));
    expect(j.tiers.frontier.pick).toMatchObject({ agent: 'codex', model: 'mystery-9' });
    expect(j.tiers.frontier.options[0]).toMatchObject({ agent: 'codex', model: 'mystery-9', note: REASON });
    expect(j.tiers.frontier.warnings.some((w: string) => w.includes('falls short'))).toBe(false);
    for (const o of j.tiers.frontier.options.slice(1)) expect(o).not.toHaveProperty('note');
    for (const tier of ['light', 'daily', 'advanced']) {
      for (const o of j.tiers[tier].options) expect(o, tier).not.toHaveProperty('note');
    }
  });

  it('shows the informational reason in the wizard next to the favorite and in the example routes', async () => {
    writeFileSync(configPath(), JSON.stringify(PINNED, null, 2));
    const { code, screen } = await wizard(['2', '4', 'back', '5', '6'], withMystery);
    expect(code).toBe(0);
    expect(screen).toContain('Frontier — Codex mystery-9');
    expect(screen.match(new RegExp(REASON, 'g'))!.length).toBeGreaterThanOrEqual(2);
    expect(screen).toContain('codex · mystery-9 · high');
  });
});

async function setup(mode: string, patch?: unknown, extra: MainDeps = {}) {
  stdout = [];
  stderr = [];
  const args = ['setup', mode, '--json', ...(patch === undefined ? [] : ['--stdin'])];
  const code = await main(args, io, { ...deps, ...extra, stdin: async () => typeof patch === 'string' ? patch : JSON.stringify(patch) });
  expect(code, stderr.join(' ')).toBe(0);
  expect(stdout).toHaveLength(1);
  return JSON.parse(stdout[0]);
}

async function keys(sequence: string, previous = false) {
  const setRawMode = vi.fn();
  const input = Object.assign(new PassThrough(), { isRaw: previous, setRawMode });
  const output = new PassThrough();
  let screen = '';
  output.on('data', (chunk) => (screen += String(chunk)));
  input.end(sequence);
  const code = await main(['setup'], io, { ...deps, terminal: { input, output } });
  expect(setRawMode.mock.calls).toEqual([[true], [previous]]);
  expect(input.listenerCount('data')).toBe(0);
  return { code, screen };
}

describe('setup menu', () => {
  it('prints actionable help immediately without a terminal', async () => {
    expect(await main(['setup'], io, deps)).toBe(1);
    expect(stderr.join(' ')).toContain('setup --summary --json');
    expect(stderr.join(' ')).toContain('setup --yes --json');
    expect(stdout).toEqual([]);
  });

  it('saves automatic defaults on a single Enter in both terminal modes', async () => {
    const { code, screen } = await keys('\r');
    expect(code).toBe(0);
    expect(screen).toContain('OrcaCompass is ready. Claude Code, Codex');
    expect(screen).toContain('Run orcacompass setup');
    expect(screen).not.toMatch(/claude-haiku|Preview routing|gpt-6/);
    expect(config()).toEqual({});
    process.env.ORCACOMPASS_HOME = mkdtempSync(join(tmpdir(), 'oc-plain-'));
    expect((await wizard([''])).code).toBe(0);
    expect(config()).toEqual({});
  });

  it('opens current settings directly, supports Back, edits only the threshold and keeps a no-op byte identical', async () => {
    const original = JSON.stringify(CONFIGURED);
    writeFileSync(configPath(), original);
    const { screen } = await wizard(['1', '2', 'back', '2', 'back', '3', 'back', '6']);
    expect(screen).toContain('Customize OrcaCompass');
    expect(screen).not.toContain('Use recommended settings');
    expect(screen).toContain('not enabled in Orca');
    expect(screen).toContain('120%');
    expect(readFileSync(configPath(), 'utf8')).toBe(original);
    expect((await wizard(['4', '-1', '4', '80%', '6'])).code).toBe(0);
    expect(config()).toEqual({ ...CONFIGURED, preferRiskLimit: 80 });
  });

  it('uses arrow keys, Space and Enter to disable an agent in the draft', async () => {
    writeFileSync(configPath(), '{}');
    const down = '\x1b[B';
    expect((await keys('\r' + down + ' \r' + down.repeat(5) + '\r')).code).toBe(0);
    expect(config()).toEqual({ denyAgents: ['codex'] });
  });

  it('keeps staged edits when Escape reaches the root menu', async () => {
    writeFileSync(configPath(), '{}');
    const down = '\x1b[B';
    const { code } = await keys(down.repeat(3) + '\r73\r\x1b' + down.repeat(5) + '\r');
    expect(code).toBe(0);
    expect(config()).toEqual({ preferRiskLimit: 73 });
  });

  it('keeps a current favorite on Enter, including an agent-only or inactive one', async () => {
    const pins = { ...CONFIGURED.pins, daily: { agent: 'codex' }, light: { agent: 'cursor' } };
    writeFileSync(configPath(), JSON.stringify({ pins }));
    expect((await wizard(['2', '1', '', '2', '2', '', '2', '3', '', '6'])).code).toBe(0);
    expect(config()).toEqual({ pins });
    const down = '\x1b[B';
    expect((await keys(down + '\r' + down.repeat(2) + '\r\r' + down.repeat(5) + '\r')).code).toBe(0);
    expect(config()).toEqual({ pins });
  });

  it('refuses a newly contradictory favorite on save and lets the user keep editing', async () => {
    writeFileSync(configPath(), INITIAL);
    const { code, screen } = await wizard(['2', '2', '2', '1', '2', '', '6', '7']);
    expect(code).toBe(1);
    expect(screen).toContain('cannot prefer disabled agent codex');
    expect(screen).toContain('Setup canceled');
    expect(readFileSync(configPath(), 'utf8')).toBe(INITIAL);
  });

  it('can remove a fixed agent list and follow future agents from either interface', async () => {
    for (const method of ['terminal', 'json']) {
      writeFileSync(configPath(), '{"allowAgents":["codex"],"denyAgents":["cursor"],"cursorAuto":false}');
      if (method === 'terminal') expect((await wizard(['1', '8', '6'])).code).toBe(0);
      else await setup('--apply', { agents: { reset: true } });
      expect(config()).toEqual({ cursorAuto: false });
    }
  });

  it.each(['\x03', '\x04', '', '\x1b[A\r'])('discards edits and restores terminal state on interruption or Cancel (%j)', async (end) => {
    writeFileSync(configPath(), INITIAL);
    const { code } = await keys('\x1b[B'.repeat(3) + '\r73\r' + end, true);
    expect(code).toBe(1);
    expect(readFileSync(configPath(), 'utf8')).toBe(INITIAL);
  });

  it('discards edits on text EOF and Cancel, including first run', async () => {
    for (const a of [[], ['3'], ['2', '4', '20'], ['2', '4', '20', '7'], ['2', '4', '20', '\x03']]) {
      expect((await wizard(a)).code).toBe(1);
      expect(existsSync(configPath())).toBe(false);
    }
  });

  it('matches a single JSON patch with dependent favorites, a ban and an advanced edit', async () => {
    writeFileSync(configPath(), INITIAL);
    const { code, screen } = await wizard(['1', '2', '', '2', '3', '2', '4', '120%', '3', '1', 'claude-haiku', '5', '6']);
    expect(code).toBe(0);
    expect(screen).toContain('Claude Code claude-sonnet-5-5');
    expect(screen).toContain('claude · claude-sonnet-5-5 · low (upgraded to standard)');
    const saved = config();
    expect(saved).toEqual({ ...CONFIGURED, cursorAuto: false, banModels: ['grok-9', 'claude-haiku'] });
    writeFileSync(configPath(), INITIAL);
    await setup('--apply', { agents: { disable: ['codex'] }, pins: CONFIGURED.pins, preferRiskLimit: 120, banModels: { add: ['claude-haiku'] } });
    expect(config()).toEqual(saved);
  });

  it('keeps an inactive preference visible until cleared and allows removing unseen bans', async () => {
    writeFileSync(configPath(), JSON.stringify({ ...CONFIGURED, denyAgents: ['claude'], banModels: ['future-model'] }));
    const { screen } = await wizard(['2', '3', '1', '3', '2', '6']);
    expect(screen).toContain('(inactive)');
    expect(screen).toContain('Unblock future-model');
    expect(config()).toEqual({ denyAgents: ['claude'], preferRiskLimit: 120 });
  });
});

describe('compact setup and drafts', () => {
  it('reports missing agents and disabled providers without suggesting readiness', async () => {
    const missing = await setup('--summary', undefined, { find: () => undefined });
    expect(missing).toMatchObject({ ready: false, availableAgents: [] });
    expect(missing.warnings.join(' ')).toContain('orcacompass refresh');
    const disabled = { readOrcaAgents: async () => ({ known: true, disabled: ['claude', 'codex', 'cursor', 'opencode'], source: '/fake/db' }) };
    const { screen } = await wizard(['1', '6'], disabled);
    expect(screen).toContain('not enabled in Orca');
    expect(screen).toContain('No usable route');
    expect(screen).not.toMatch(/is ready|Use recommended settings/);
    expect(await setup('--yes', undefined, disabled)).toMatchObject({ configured: true, ready: false, availableAgents: [] });
  });

  it('distinguishes a temporary quota skip from a favorite needing repair', async () => {
    const p = await setup('--preview', { pins: { daily: { agent: 'claude' } }, preferRiskLimit: 25 });
    expect(p.tiers.daily).toMatchObject({ inactive: false, fallback: ['favorite skipped'] });
    expect(p.warnings.join(' ')).toContain('preferred claude skipped');
    expect(p.warnings.join(' ')).not.toContain('favorite inactive');
  });

  it('keeps an echoed inactive pin while changing another tier, but rejects new conflicts', async () => {
    const pins = { daily: { agent: 'codex' }, advanced: { agent: 'claude', model: 'claude-sonnet-5-5' } };
    writeFileSync(configPath(), JSON.stringify({ pins, denyAgents: ['codex'] }));
    const edit = { pins: { ...pins, light: { agent: 'claude' } } };
    await setup('--apply', edit);
    expect(config().pins).toEqual(edit.pins);
    const bytes = readFileSync(configPath());
    const conflict = { ...edit, banModels: { add: ['claude-sonnet'] } };
    expect(await main(['setup', '--apply', '--stdin', '--json'], io, { ...deps, stdin: async () => JSON.stringify(conflict) })).toBe(1);
    expect(readFileSync(configPath())).toEqual(bytes);
  });

  it('keeps unknown usage distinct from exhausted quota', async () => {
    const find = (name: string) => name === 'codex' ? '/fake/codex' : undefined;
    const unknown = await setup('--preview', undefined, { find, run: async () => ({ code: 1, stdout: '', stderr: 'offline' }) });
    expect(unknown.ready).toBe(true);
    expect(unknown.warnings.join(' ')).toContain('usage of codex is unknown');
    const orca = JSON.parse(orcaFixture);
    orca.result.rateLimits.codex.weekly.usedPercent = 100;
    const exhausted = await setup('--preview', undefined, { find, run: async () => ({ code: 0, stdout: JSON.stringify(orca), stderr: '' }) });
    expect(exhausted).toMatchObject({ ready: false, availableAgents: [], tiers: { daily: { pick: null, options: [] } } });
    expect(exhausted.unavailableTiers).toHaveLength(4);
  });

  it('identifies uncovered tiers on a machine with one light model', async () => {
    const cache = JSON.parse(codexCache);
    cache.models = cache.models.filter((m: { slug: string }) => m.slug === 'gpt-6-luna');
    const s = await setup('--summary', undefined, {
      find: (name) => name === 'codex' ? '/fake/codex' : undefined,
      readFile: (p) => p.endsWith('models_cache.json') ? JSON.stringify(cache) : deps.readFile!(p),
    });
    expect(s.ready).toBe(true);
    expect(s.unavailableTiers).toContain('frontier');
    expect(s.unavailableTiers).not.toContain('light');
    expect(s.warnings.join(' ')).toContain('frontier');
  });

  it('counts a real pending reservation in previews without modifying it', async () => {
    expect(await main(['route', '--tier', 'daily', '--json'], io, deps)).toBe(0);
    const ledger = join(cacheDir(), 'reservations.json');
    const before = readFileSync(ledger);
    expect(JSON.parse(before.toString()).reservations).toHaveLength(1);
    await setup('--summary');
    const p = await setup('--preview');
    expect(p.tiers.daily.options[0].usagePercent).toBeGreaterThan(20);
    await wizard(['2', '5', '7']);
    expect(readFileSync(ledger)).toEqual(before);
  });

  it('returns compact discovery, accepts defaults and preserves an existing config verbatim', async () => {
    const s = await setup('--summary');
    expect(s).toMatchObject({ configured: false, ready: true, recommendation: { routing: 'automatic', agents: 'all_available' } });
    expect(s.availableAgents.map((a: { id: string }) => a.id)).toEqual(['claude', 'codex']);
    expect(JSON.stringify(s)).not.toMatch(/families|options|claude-haiku|gpt-6/);
    expect((await setup('--yes')).configured).toBe(true);
    expect(config()).toEqual({});
    writeFileSync(configPath(), INITIAL);
    expect((await setup('--yes')).overrides.banModels).toEqual(['grok-9']);
    expect(readFileSync(configPath(), 'utf8')).toBe(INITIAL);
  });

  it('uses one snapshot per call without creating config or writing a fresh, populated or corrupt ledger', async () => {
    const ledger = join(cacheDir(), 'reservations.json');
    const run = vi.fn(runner);
    await setup('--summary', undefined, { run });
    expect(existsSync(ledger)).toBe(false);
    expect(run.mock.calls.filter(([, a]) => a[0] === 'account')).toHaveLength(1);
    for (const contents of ['{"version":2,"reservations":[],"snapshots":{}}', 'corrupt']) {
      writeFileSync(ledger, contents);
      await setup('--summary');
      const p = await setup('--preview', { agents: { disable: ['codex'] } });
      expect(Object.keys(p.tiers)).toHaveLength(4);
      expect(JSON.stringify(p.tiers)).not.toContain('reservation.id');
      expect(readFileSync(ledger, 'utf8')).toBe(contents);
      expect(existsSync(ledger + '.corrupt')).toBe(false);
      expect(existsSync(configPath())).toBe(false);
    }
  });

  it('refreshes examples, families and favorite options after exclusions', async () => {
    const patch = { agents: { disable: ['codex'] }, banModels: { add: ['claude-haiku'] } };
    const p = await setup('--preview', patch);
    expect(p.tiers.light.pick.model).toBe('claude-sonnet-5-5');
    expect(p.tiers.light.fallback).toContain('upgraded to standard');
    for (const t of Object.values(p.tiers) as { pick: unknown; options: unknown[] }[]) {
      expect(JSON.stringify([t.pick, t.options])).not.toMatch(/codex|claude-haiku/);
    }
    expect(JSON.stringify(p.families)).not.toMatch(/"agent":"codex"/);
    expect(existsSync(configPath())).toBe(false);
  });

  it('applies only, enable, clear, ban edits and an agent-only pin idempotently, preserving unrelated data', async () => {
    writeFileSync(configPath(), JSON.stringify({ ...CONFIGURED, custom: { future: true } }));
    const patch = { agents: { only: ['codex'] }, pins: { advanced: null, daily: { agent: 'codex' } }, banModels: { add: ['future-model'], remove: ['claude-haiku'] } };
    const result = await setup('--apply', patch);
    expect(result.overrides).toEqual({ allowAgents: ['codex'], pins: { daily: { agent: 'codex' } }, preferRiskLimit: 120, banModels: ['future-model'] });
    expect(result.warnings.join(' ')).toContain('matches no model');
    expect(config().custom).toEqual({ future: true });
    const bytes = readFileSync(configPath());
    await setup('--apply', patch);
    expect(readFileSync(configPath())).toEqual(bytes);
    await setup('--apply', { agents: { enable: ['claude'], disable: ['codex'] } });
    expect(config().allowAgents).toEqual(['claude']);
    expect((await setup('--preview')).tiers.daily.inactive).toBe(true);
  });

  it.each([
    '{', 'null', '[]', '{"__proto__":{}}', '{"agents":{"only":[]}}', '{"agents":{"only":["claude"],"enable":["codex"]}}',
    '{"agents":{"enable":["cursor"],"disable":["cursor"]}}', '{"agents":{"disable":["nope"]}}', '{"agents":{"allow":["codex"]}}',
    '{"banModels":{"add":["codex"]}}', '{"banModels":{"add":["X"],"remove":["x"]}}', '{"banModels":{"add":[""]}}',
    '{"pins":{"light":{"agent":"claude","extra":1}}}', '{"pins":{"daily":{"agent":"codex","model":"not-a-model"}}}',
    '{"pins":{"bad":null}}', '{"pins":{"daily":{"agent":"codex"}},"agents":{"disable":["codex"]}}',
    '{"pins":{"daily":{"agent":"claude","model":"claude-haiku-5-5"}},"banModels":{"add":["claude-haiku"]}}',
    '{"preferRiskLimit":-1}', '{"preferRiskLimit":"50"}', '{"unexpected":true}',
    '{"agents":{"reset":false}}', '{"agents":{"reset":true,"only":["codex"]}}',
  ])('rejects %s without touching the original', async (patch) => {
    writeFileSync(configPath(), INITIAL);
    expect(await main(['setup', '--apply', '--stdin', '--json'], io, { ...deps, stdin: async () => patch })).toBe(1);
    expect(stderr.join(' ')).toMatch(/error:/);
    expect(stdout).toEqual([]);
    expect(readFileSync(configPath(), 'utf8')).toBe(INITIAL);
  });

  it.each([['--apply'], ['--stdin'], ['--preview', '--yes'], ['--complete', '--summary'], ['--yes', '--stdin']])('rejects invalid flags %s', async (...args) => {
    expect(await main(['setup', ...args, '--json'], io, deps)).toBe(1);
    expect(existsSync(configPath())).toBe(false);
  });
});
