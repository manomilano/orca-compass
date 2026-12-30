import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as site from '../docs/.vitepress/theme/components/landing/workflow/levels.js';
import { main, type MainDeps } from '../src/cli.js';
import { AXES } from '../src/evidence/snapshot.js';
import { parseDemand } from '../src/routing/effort.js';
import { NEEDS, parseNeeds } from '../src/routing/needs.js';
import type { Runner } from '../src/system/run.js';
import { DEMANDS } from '../src/types.js';
import { fakeDeps, NOW, runner } from './helpers/fakes.js';

// The Skill is the product's interface to coordinator agents: an agent runs exactly what it says and
// reads exactly the fields it names. These tests fail when the Skill and the CLI drift apart.
const skill = readFileSync(new URL('../skills/orcacompass/SKILL.md', import.meta.url), 'utf8').replaceAll('\r', '');

/** Inline code spans and fenced `sh` lines, with wrapped lines joined. */
function codeSpans(markdown: string): string[] {
  const fenced = [...markdown.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.split('\n'));
  const inline = [...markdown.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  return [...fenced, ...inline].map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
const spans = codeSpans(skill);
const commands = [...new Set(spans.filter((s) => s.startsWith('orcacompass ')))];

// A value for every placeholder the Skill uses; a new placeholder must be added here.
const PLACEHOLDERS: Record<string, string[]> = {
  '<id>...': ['codex'], '<id>': ['codex'], '<tier>': ['daily'], '<agent>': ['codex'], '<model>': ['gpt-6.1-terra'],
  '[model]': [], '<percent>': ['80'], '<model-or-family>...': ['gpt-6.1-terra'], '<entry>...': ['gpt-6.1-terra'],
  '<dispatchId>': ['ctx_1'], '<reservation.id>': ['rsv_000000000000'],
};
// Named in prose without being a complete call from an agent: these exit 1 with this explanation.
const NOT_RUN_AS_WRITTEN: Record<string, RegExp> = {
  // This suite runs from a checkout. The command must refuse it before any install.
  'orcacompass auto-update enable --accept-risk': /Git checkout|Outside a global npm package folder/,
  'orcacompass unban': /^use "unban /,
  'orcacompass setup': /asks its questions in a terminal/,
  // The Skill gives this to the user for their own terminal; the agent never runs it.
  'orcacompass update': /asks questions in a terminal/,
};

/** Splits a command line into arguments, honoring double quotes, and fills in the placeholders. */
function argv(command: string): string[] {
  const words = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
  return words.slice(1).flatMap((word) => {
    if (word in PLACEHOLDERS) return PLACEHOLDERS[word]!;
    expect(word, `unknown placeholder in \`${command}\``).not.toMatch(/^[<[]/);
    return [word];
  });
}

/** Level to its text in the first table under a heading, as the landing page shows it: without inline code marks. */
function levelTable(heading: string): Record<string, string> {
  const start = skill.indexOf(`\n${heading}\n`);
  expect(start, `SKILL.md no longer has the heading "${heading}"`).toBeGreaterThanOrEqual(0);
  const section = skill.slice(start + heading.length + 2).split(/\n#{2,3} /)[0]!;
  const rows = [...section.matchAll(/^\| `([a-z]+)` \| ([^|\n]+) \|/gm)];
  return Object.fromEntries(rows.map((row) => [row[1]!, row[2]!.trim().replaceAll('`', '')]));
}

// `verify` asks Orca about a worker; this one accepted its model.
const orca: Runner = async (cmd, args, opts) => {
  if (args[0] !== 'orchestration') return runner(cmd, args, opts);
  if (args[1] === 'worker-show') {
    const launch = { agent: 'claude', model: 'claude-sonnet-5-5' };
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { dispatch: { taskId: 'task_1' }, worker: { startOptions: { launch: { effective: launch } } } } }) };
  }
  const projection = { stage: { activity: 'working', detail: 'tool_use' }, outcome: 'in_progress', liveness: { verdict: 'live' } };
  return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { projection, terminal: { tail: ['=== TASK ===', 'Reading files'] } } }) };
};
let elapsed = 0;
const deps: MainDeps = { ...fakeDeps, run: orca, sleep: async (ms) => { elapsed += ms; }, clock: () => NOW + elapsed };

let stdout: string[];
let stderr: string[];
const io = { out: (s: string) => stdout.push(s), err: (s: string) => stderr.push(s) };
const savedHome = process.env.ORCACOMPASS_HOME;

async function runJson(args: string[]): Promise<Record<string, unknown>> {
  stdout = [];
  expect(await main(args, io, deps), stderr.join('\n')).toBe(0);
  return JSON.parse(stdout.join('\n'));
}

beforeEach(() => {
  process.env.ORCACOMPASS_HOME = mkdtempSync(join(tmpdir(), 'oc-skill-'));
  const home = mkdtempSync(join(tmpdir(), 'oc-skill-home-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  stdout = [];
  stderr = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (savedHome === undefined) delete process.env.ORCACOMPASS_HOME;
  else process.env.ORCACOMPASS_HOME = savedHome;
});

describe('SKILL.md', () => {
  it('stamps every route template with the package version and explains the legacy retry', () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const routes = commands.filter(command => command.startsWith('orcacompass route '));
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      const args = argv(route);
      expect(args).toContain('--skill');
      expect(args[args.indexOf('--skill') + 1]).toBe(version);
    }
    expect(skill).toMatch(/exits 1\s+with `Unknown option '--skill'` and empty stdout, retry once without\s+`--skill` and its value/);
  });

  it('explains the retry with the earlier demand names for a CLI that rejects mid and top', () => {
    const text = skill.replace(/\s+/g, ' ');
    // Releases up to 0.2.8 answer: unknown demand "mid" (expected low, moderate, high, exceptional).
    expect(text).toContain('exits 1 with `unknown demand` listing `moderate` and `exceptional` and empty stdout');
    expect(text).toContain('retry once with `moderate` for `mid` or `exceptional` for `top`');
    expect(text).toContain('Tell the user once to run `orcacompass update`');
    expect(text).toContain('Use those names for the rest of this conversation');
    // One message for an older CLI, whichever of the two refusals it gave.
    expect(text.match(/Tell the user once/g)).toHaveLength(1);
    // This CLI must take the names the Skill falls back to, for the rest of that conversation.
    expect(parseDemand('moderate')).toBe('mid');
    expect(parseDemand('exceptional')).toBe('top');
  });

  it('has the level definitions and the example rating that the landing page copies', () => {
    expect(site.NEED_LEVELS).toEqual(NEEDS);
    expect(site.DEMANDS).toEqual(DEMANDS);
    expect(site.AXES.map((axis) => axis.id)).toEqual(AXES);
    for (const axis of site.AXES) expect(levelTable(`### ${axis.name}: ${axis.measures}`), axis.id).toEqual(axis.definitions);
    expect(levelTable('## Rate the effort demand separately')).toEqual(site.DEMAND_SIGNALS);

    const examples = commands.filter((command) => command.startsWith('orcacompass route --need '));
    expect(examples).toHaveLength(1);
    const example = argv(examples[0]!);
    expect(parseNeeds(example[example.indexOf('--need') + 1]!)).toEqual(site.DEFAULT_NEEDS);
    expect(example[example.indexOf('--demand') + 1]).toBe(site.DEFAULT_DEMAND);
  });

  it('has the front matter agents load it by', () => {
    const front = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
    expect(/^name: (.+)$/m.exec(front)?.[1]).toBe('orcacompass');
    const description = /^description: (.+)$/m.exec(front)?.[1] ?? '';
    expect(description.length).toBeGreaterThan(40);
    expect(description.length).toBeLessThanOrEqual(1024);
  });

  it('limits legacy retry, notice relays, terminal consent and repairs to the user’s intent', () => {
    const text = skill.replace(/\s+/g,' ');
    expect(text).toContain('rest of this conversation');
    expect(text).toContain('at most once per conversation');
    expect(text).toContain('the user answers');
    expect(text).toContain('never type the answer');
    expect(text).toContain('npm install -g orcacompass@latest');
    expect(text).toContain('project the user works in by choice');
  });
  it('names enough commands for this check to mean something', () => {
    expect(commands.length).toBeGreaterThan(15);
    for (const start of ['route', 'verify', 'setup', 'agents', 'prefer', 'ban', 'status', 'refresh']) {
      expect(commands.some((c) => c.startsWith(`orcacompass ${start}`)), start).toBe(true);
    }
  });

  it.each(commands)('`%s` is a command the CLI accepts', async (command) => {
    const code = await main(argv(command), io, { ...deps, stdin: async () => '{"agents":{"disable":["grok"]},"pins":{"daily":{"agent":"codex"}}}' });
    const explained = NOT_RUN_AS_WRITTEN[command];
    if (explained) {
      expect(stderr.join('\n')).toMatch(explained);
      expect(code).toBe(1);
      return;
    }
    // Warnings are fine; a usage error prints the help text.
    expect(stderr.join('\n')).not.toContain('usage: orcacompass');
    expect(code).toBe(0);
  });

  it('names only flags the CLI or Orca has', async () => {
    await main(['--help'], io, deps);
    const cliFlags = new Set(stdout.join('\n').match(/--[a-z][a-z-]*/g));
    // Flags of `orca orchestration worker-start`, which the Skill tells the coordinator to keep or avoid.
    const orcaFlags = new Set(['--spec', '--worktree', '--model', '--task', '--retry-of']);
    const named = new Set(spans.flatMap((s) => s.match(/--[a-z][a-z-]*/g) ?? []));
    expect(named.size).toBeGreaterThan(10);
    for (const flag of named) expect(cliFlags.has(flag) || orcaFlags.has(flag), `${flag} is not a flag of orcacompass --help`).toBe(true);
  });

  // The Skill tells the agent to read these fields; each must be named in the Skill and present in the output.
  const named = (field: string) => expect(spans.some((s) => new RegExp(`\\b${field}\\b`).test(s)), `SKILL.md no longer names ${field}`).toBe(true);

  it('reads fields the route output has', async () => {
    const d = await runJson(['route', '--need', 'coding=mid,agentic=low,reasoning=low', '--demand', 'mid', '--tier-reason', 'Multi-file change with tests.', '--json']);
    expect(d.status).toBe('ok');
    for (const field of ['status', 'reasons', 'warnings', 'confidence', 'downgraded', 'upgraded', 'launchArgs', 'launch', 'route', 'effort', 'alternatives', 'quality', 'evidenceSource', 'catalogSource']) {
      named(field);
      expect(d, field).toHaveProperty(field);
    }
    expect(Array.isArray(d.launchArgs)).toBe(true);
    expect(d.effort).toHaveProperty('applied');
    for (const field of ['tier', 'blended', 'source']) expect((d.quality as { cost: object }).cost, field).toHaveProperty(field);
    for (const field of ['quota', 'reservation']) {
      named(field);
      expect(d, field).toHaveProperty(field);
    }
    // What the Skill reads when the decision comes back to the coordinator.
    for (const field of ['options', 'reported', 'reserved', 'prospective', 'shortfall']) named(field);
    expect((d.quota as { buckets: object[] }).buckets[0]).toMatchObject({ reported: expect.any(Number), reserved: expect.any(Number), effective: expect.any(Number), buffer: expect.any(Number), prospective: expect.any(Number) });
  });

  it('uses a compact offer, one approval and read-only examples during setup', async () => {
    const section = skill.split('## First-time setup')[1].split('## Which providers')[0];
    expect(section).not.toContain('orcacompass route');
    for (const mode of ['--summary --json', '--yes --json', '--preview --stdin --json', '--apply --stdin --json']) {
      expect(section.split('orcacompass setup ' + mode)).toHaveLength(2);
    }
    const summary = await runJson(['setup', '--summary', '--json']);
    for (const field of ['configured', 'availableAgents', 'ready', 'unavailableTiers', 'warnings']) {
      named(field);
      expect(summary).toHaveProperty(field);
    }
  });

  it('reads fields the setup output has', async () => {
    const s = await runJson(['setup', '--json']);
    for (const field of ['configExists', 'agents', 'tiers', 'families', 'config', 'configPath', 'defaultPreferRiskLimit']) {
      named(field);
      expect(s, field).toHaveProperty(field);
    }
    const agent = (s.agents as Record<string, unknown>[])[0]!;
    for (const field of ['enabledInOrca', 'orcaUsage', 'models', 'preselected']) {
      named(field);
      expect(agent, field).toHaveProperty(field);
    }
    const tier = (s.tiers as Record<string, Record<string, unknown>>).daily!;
    for (const field of ['pick', 'preferred', 'options']) {
      named(field);
      expect(tier, field).toHaveProperty(field);
    }
    expect((tier.options as object[])[0]).toHaveProperty('usagePercent');
  });

  it('reads fields the update notice has', async () => {
    // Update checks are off in the fake machine; this one knows of a newer release and checks nothing.
    const cache = join(process.env.ORCACOMPASS_HOME!, 'cache');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'update.json'), JSON.stringify({ lastAttemptAt: NOW, lastCheckAt: NOW, latest: '999.0.0' }));
    const on = { ...deps.update, env: {} };
    stdout = [];
    expect(await main(['status', '--json'], io, { ...deps, update: on })).toBe(0);
    const u = JSON.parse(stdout.join('\n')).update;
    // The Skill keys on `message`, present only when a newer release is known and updates are on.
    for (const field of ['update', 'message', 'current', 'latest', 'command', 'global', 'project']) named(field);
    expect(u).toMatchObject({
      available: true, message: expect.any(String), current: expect.any(String), latest: '999.0.0', command: { global: expect.any(String), project: expect.any(String) },
    });
    stdout = [];
    expect(await main(['status', '--json'], io, deps)).toBe(0);
    expect(JSON.parse(stdout.join('\n')).update).not.toHaveProperty('message');
    stdout = [];
    expect(await main(['route', '--tier', 'daily', '--json'], io, { ...deps, update: on })).toBe(0);
    expect(JSON.parse(stdout.join('\n')).update).toMatchObject({ current: u.current, latest: '999.0.0', command: u.command });
  });

  it('reads fields and verdicts the verify output has', async () => {
    const v = await runJson(['verify', '--dispatch', 'ctx_1', '--json']);
    expect(v.status).toBe('started');
    for (const field of ['next', 'cleanup']) {
      named(field);
      expect(v, field).toHaveProperty(field);
    }
    for (const verdict of ['started', 'reported', 'rejected', 'stalled', 'failed', 'unknown']) named(verdict);
  });

  it('tells the user about a refused model and unblocks it with the command verify names', async () => {
    const refusal = "There's an issue with the selected model (claude-sonnet-5-5). It may not exist or you may not have access to it.";
    const refusing: Runner = async (cmd, args, opts) => {
      if (args[0] !== 'orchestration' || args[1] === 'worker-show') return orca(cmd, args, opts);
      const projection = { stage: { activity: 'done', detail: 'input_accepted' }, outcome: 'in_progress', liveness: { verdict: 'live' } };
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { projection, terminal: { tail: ['=== TASK ===', `● ${refusal}`] } } }) };
    };
    stdout = [];
    expect(await main(['verify', '--dispatch', 'ctx_1', '--json'], io, { ...deps, run: refusing })).toBe(0);
    const v = JSON.parse(stdout.join('\n'));
    expect(v).toMatchObject({ status: 'rejected', agent: 'claude', model: 'claude-sonnet-5-5', message: refusal });
    // What the Skill tells the user: the refused model, why, and for how long it is skipped (one hour by default).
    for (const field of ['message', 'skippedForHours', 'next']) {
      named(field);
      expect(v, field).toHaveProperty(field);
    }
    expect(v.skippedForHours).toBe(1);
    const text = skill.replace(/\s+/g, ' ');
    expect(text).toContain('(`rejectionTtlHours` in the config, default 1)');
    expect(text).toContain('which agent and model was refused, why (`message`), what replaced it, that it is skipped for `skippedForHours` hours');
    expect(text).toContain('they can ask you in chat to unblock or retry it sooner');
    expect(text).toContain('Run it only when the user asks');
    expect(text).not.toMatch(/default a week|168/);

    // The Skill's unblock command, filled in with the verdict, is the one `verify` names, and the CLI takes it.
    const template = 'orcacompass rejected --clear --agent <agent> --model <model>';
    expect(commands).toContain(template);
    const unblock = template.replace('<agent>', v.agent).replace('<model>', v.model);
    expect(v.next.at(-1)).toBe(`only when the user asks to unblock or retry it: ${unblock}, then route again`);
    stdout = [];
    expect(await main(unblock.split(' ').slice(1), io, deps)).toBe(0);
    expect(stdout.join('\n')).toBe('forgot 1 refused model: claude claude-sonnet-5-5');
    expect((await runJson(['rejected', '--json'])).rejections).toEqual([]);
    // Forgetting them all stays one plain command.
    expect(commands).toContain('orcacompass rejected --clear');
  });
});
