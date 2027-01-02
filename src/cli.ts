#!/usr/bin/env node
import { allocateRoute, bindDispatch, clearReservations, endWorker, markRunning, type LifecycleChange } from './routing/allocate.js';
import {
  clearHistory, HISTORY_FILE, markHistoryDisabled, markHistoryEnabled, readAndPruneHistory, recordDecision, recordReleaseLifecycle, recordVerifyLifecycle,
  type HistoryLaunchState, type HistoryLockTiming, type HistoryOutcome, type HistoryRecord,
} from './routing/history.js';
import { bucketText, buildQuotaView, bufferFor, countsOn, displayPool, drawsOn, isLive, pointsText, poolKey, quotaless, scopeOf, type Reservation } from './routing/quota.js';
import { LedgerError, type ReleaseOutcome } from './routing/reservations.js';
import { cacheDir } from './paths.js';
import { createInterface } from 'node:readline';
import { journalPath, repairAdvice } from './update-journal.js';
import { autoEffects, diskVersion, callerConfigArgs, childEnvironment, consent, consented, revokePackageReceipts, installation, layoutReason, networkPolicy, updateWarning, type AutoEffects } from './auto-install.js';
import { installGroup, releaseInstall } from './system/install-lock.js';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { AXES, parseSnapshot, type Axis, type SnapshotSource } from './evidence/snapshot.js';
import { DEFAULT_TOP_BANDS } from './evidence/refresh.js';
import { BUNDLED_URL, bundledEvidenceTime } from './evidence/source.js';
import { readTextFile } from './placements/agents/deps.js';
import { modelFamily } from './placements/tiers.js';
import type { AxisProfile, Profile } from './placements/profiles.js';
import { parseNeeds } from './routing/needs.js';
import { fileURLToPath } from 'node:url';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import {
  applyAgentChoice, ConfigError, isChosen, loadConfig, parsePercent, setAllowNoQuotaAgents, setBans, setHistoryEnabled, setPin, setPreferRiskLimit, setUpdateMode, updateConfigFile, writeAgentChoice, type AgentAction,
} from './config.js';
import { parseDemand, parseEffort } from './routing/effort.js';
import { activeRejections, splitRejections, unblockCommand, type RejectionFilter } from './routing/rejection.js';
import { agentNotFamily, agentSkipReason, banMatches, enabledInOrca, formatLaunch, isPreferredRoute, launchIds, NO_QUOTA_SKIP, rejectedText, route } from './routing/router.js';
import {
  AGENT_IDS, COST_TIERS, costTierOf, DEMANDS, TIERS, type AgentId, type AgentUsage, type CostTier, type Demand, type Alternative, type Config, type Decision, type Effort, type Environment,
  type OrcaAgents, type PlacementTable, type Preference, type RouteRequest, type Tier,
} from './types.js';
import { gather, gatherEnvironment, loadPlacements, type Gathered, type GatherDeps } from './routing/environment.js';
import type { Staleness } from './placements/table.js';
import { runCommand, type Detach, type Runner } from './system/run.js';
import type { LockOptions } from './system/filelock.js';
import { configPath } from './paths.js';
import { readRejections, recordRejection, writeRejections } from './routing/rejections.js';
import { install, update, uninstall, type InstallDeps } from './install.js';
import {
  availableUpdate, BACKGROUND_COMMAND, BACKGROUND_DEADLINE_MS, backgroundCheck, checkNow, claimNotice, effectiveMode, noticeLine, noticeMessage, observedVersion, pendingNotice,
  readUpdateState, scheduleCheck, startInlineCheck, transact, UPDATE_COMMANDS, updateEffects, type AutoResult, type InlineCheck, type UpdateNotice,
} from './update.js';
import { UPDATE_MODES, type UpdateMode } from './types.js';
import { VERSION } from './version.js';
import { setupInfo, setupPreview, setupSnapshot } from './setup.js';
import { saveSetup, setupDraft } from './setup-draft.js';
import { setupWizard, type Terminal } from './setup-terminal.js';
import { verifyWorker, type Verdict } from './verify.js';

export type MainDeps = GatherDeps & {
  /** The interactive terminal for `setup`; absent when stdin or stdout is not a TTY. */
  terminal?: Terminal;
  stdin?: () => Promise<string>;
  /** `verify` polls Orca with these; tests replace them. */
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
  /** `install` runs its installers with these; tests replace them. */
  install?: InstallDeps;
  /** The update check runs with these; tests replace them. */
  update?: UpdateDeps;
  /** Lock timing for decision history writes and reads; tests replace it. */
  history?: HistoryLockTiming;
};

export interface UpdateDeps {
  automatic?: AutoEffects;
  /** The environment the off switches are read from. */
  env?: NodeJS.ProcessEnv;
  /** Starts the background check. */
  spawn?: Detach;
  /** Runs npm for the lookup. */
  run?: Runner;
  /** The clock of the update state; defaults to `now`, then the system clock. */
  clock?: () => number;
  /** Whether a process holding an update lock is alive; defaults to asking the system. */
  alive?: (pid: number) => boolean;
  /** The running version; tests set it. */
  version?: string;
}

export interface IO {
  out: (s: string) => void;
  err: (s: string) => void;
}

const USAGE = `usage: orcacompass <command> [options]

commands:
  install [-g|--global | -l|--local] [-y|--yes] [-a|--agent <name>]... [--skill-only]
                                       install or update the CLI, then its matching Skill
  update [same options as install]     get the latest release and matching Skill
  update --check [--json]              look up the latest release now; installs nothing
  update-mode [notify|off] [--json]    whether to look for new releases and tell you about them
  no-quota [on|off] [--json]           whether an Antigravity account Orca reports no quota for may run when you name it (it may be billed per use)
  auto-update [enable|disable] [--accept-risk] [--json]  inspect or configure unattended CLI updates
  uninstall [same options as install]  remove the selected Skill; --global also removes the shared CLI
  route --need coding=<l>,agentic=<l>,reasoning=<l> | --tier <light|daily|advanced|frontier> [--agent <id>]...
        [--exclude-agent <id>]... [--demand <low|mid|high|top>]
        [--effort <effort>] [--use <agent>/<model>] [--dry-run] [--tier-reason <reason>] [--skill <version>] [--json]
                                       pick a route and reserve its quota; --use takes one route as it is,
                                       --dry-run reserves nothing
  verify --dispatch <id> [--reservation <id>] [--wait <seconds>] [--json]
                                       did a new worker's agent accept its model
  release --reservation <id> | --dispatch <id> | --all
          [--outcome completed|cancelled|failed-before-launch] [--json]
                                       a worker finished: end its quota reservation
  rejected [--json]                    models agents refused at launch (skipped for a while)
  rejected --clear [--agent <id>] [--model <id>] [--json]
                                       forget them all, or only that agent's, that model's
  history [--limit <n>] [--since <iso-date>] [--agent <id>] [--json]
                                       recorded routing decisions (on by default: 7 days, 50 records; disable with history disable)
  history enable | disable [--json]    turn decision recording on or off
  history clear [--before <iso-date>] [--json]
                                       remove recorded decisions
  status [--json]
  ranking [--axis <coding|agentic|reasoning>] [--json]
                                       model profiles, strongest first
  tiers [--axis <axis>] [--json]       bands and models on each axis
  agents [--json]                     which agents are used, and why not
  agents disable|enable|only <id>... [--json]
  agents reset [--json]                use every agent again
  prefer [--json]                      preferred route per tier
  prefer <tier> <agent> [model] [--json]
  prefer clear <tier>|--all [--json]
  prefer --risk-limit <percent> [--json]
  ban [<model-or-family>...] [--json]  never route these models
  unban <model-or-family>... [--json]
  refresh [--json]                     refetch metadata and rebuild the placement table
  setup                                accept recommendations or edit settings in a terminal
  setup --summary --json               compact choices and availability
  setup --yes --json                   accept defaults or keep existing settings
  setup --preview [--stdin] --json     preview settings or a patch without reserving
  setup --apply --stdin --json         validate and save one JSON patch
  setup --json                         full discovery, settings and options
  setup --complete [--json]            finish chat setup, including unchanged defaults
  setup --skip [--json]                keep the defaults and stop offering setup
  --version                            print the installed version`;

class UsageError extends Error {}

/** The config each command last read, by its IO, so the update check after it need not read it again. */
const configsRead = new WeakMap<IO, Config>();
/** An in-process notify lookup running in parallel with an async command, settled or aborted when it ends. */
const inlineChecks = new WeakMap<IO, InlineCheck>();

function readConfig(io: IO): Config {
  const config = loadConfig(undefined, (m) => io.err(`warning: ${m}`));
  configsRead.set(io, config);
  return config;
}

/** Commands after which no update check starts: the installer's own, help, the version, and the check itself. */
const NO_CHECK_AFTER = new Set(['install', 'update', 'uninstall', 'help', '--help', '-h', 'version', '--version', '-v', BACKGROUND_COMMAND]);
const COMMANDS = new Set([
  'route', 'verify', 'release', 'rejected', 'history', 'status', 'ranking', 'tiers', 'agents', 'prefer', 'ban', 'unban', 'refresh', 'setup', 'update-mode', 'no-quota',
]);

/** Runs one command and returns the exit code: 0 answered, 1 usage error, 2 config error. */
export async function main(argv: string[], io: IO, deps: MainDeps = {}): Promise<number> {
  configsRead.delete(io);
  inlineChecks.delete(io);
  try {
    const code = await runMain(argv, io, deps);
    const command = argv[0];
    if (command !== undefined && COMMANDS.has(command) && !NO_CHECK_AFTER.has(command)) afterCommand(io, deps);
    return code;
  } finally {
    const inline = inlineChecks.get(io);
    inlineChecks.delete(io);
    try { inline?.finish(false); } catch { /* never reaches the command */ }
  }
}

async function runMain(argv: string[], io: IO, deps: MainDeps): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === 'help' || command === '--help' || command === '-h') {
      io.out(USAGE);
      return 0;
    }
    if (command === 'version' || command === '--version' || command === '-v') {
      io.out(VERSION);
      return 0;
    }
    if (command === 'route') return await routeCommand(rest, io, deps);
    if (command === 'verify') return await verifyCommand(rest, io, deps);
    if (command === 'release') return await releaseCommand(rest, io, deps);
    if (command === 'rejected') return await rejectedCommand(rest, io, deps);
    if (command === 'history') return await historyCommand(rest, io, deps);
    if (command === 'status') return await statusCommand(rest, io, deps);
    if (command === 'ranking') return await rankingCommand(rest, io, deps);
    if (command === 'tiers') return await tiersCommand(rest, io, deps);
    if (command === 'agents') return await agentsCommand(rest, io, deps);
    if (command === 'prefer') return await preferCommand(rest, io, deps);
    if (command === 'ban') return await banCommand(rest, io, deps);
    if (command === 'unban') return await unbanCommand(rest, io, deps);
    if (command === 'refresh') return await refreshCommand(rest, io, deps);
    if (command === 'setup') return await setupCommand(rest, io, deps);
    if (command === 'auto-update') return await autoUpdateCommand(rest, io, deps);
    if (command === 'update-mode') return await updateModeCommand(rest, io, deps);
    if (command === 'no-quota') return await noQuotaCommand(rest, io);
    if (command === BACKGROUND_COMMAND) return await backgroundCommand(rest, deps);
    if (command === 'install' || command === 'update' || command === 'uninstall') return await installCommand(command, rest, io, deps);
    throw new UsageError(command ? `unknown command: ${command}` : 'missing command');
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`${e.message}\n\n${USAGE}`);
      return 1;
    }
    if (e instanceof ConfigError) {
      io.err(`config error: ${e.message}`);
      return 2;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

function parse<T extends NonNullable<ParseArgsConfig['options']>>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

// --- route ----------------------------------------------------------------------------------

async function routeCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, {
    tier: { type: 'string' },
    need: { type: 'string' },
    'tier-reason': { type: 'string' },
    skill: { type: 'string' },
    'no-downgrade': { type: 'boolean' },
    agent: { type: 'string', multiple: true },
    'exclude-agent': { type: 'string', multiple: true },
    effort: { type: 'string' },
    demand: { type: 'string' },
    use: { type: 'string' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
  });
  if (v.tier === undefined && v.need === undefined) throw new UsageError('--need is required (or --tier as a shorthand)');
  if (v.tier !== undefined && v.need !== undefined) throw new UsageError('use either --need or --tier, not both');
  let request: RouteRequest;
  if (v.need !== undefined) {
    try { request = { needs: parseNeeds(v.need) }; }
    catch (e) { throw new UsageError((e as Error).message); }
  } else {
    const tier = v.tier!.toLowerCase() as Tier;
    if (!TIERS.includes(tier)) throw new UsageError(`unknown tier "${v.tier}" (expected ${TIERS.join(', ')})`);
    request = { tier };
  }
  const tierReason = v['tier-reason']?.trim();
  if (tierReason === '') throw new UsageError('--tier-reason must contain a short explanation');
  let effort: Effort | undefined;
  if (v.effort !== undefined) {
    effort = parseEffort(v.effort);
    if (!effort) throw new UsageError(`unknown effort "${v.effort}"`);
  }
  let demand: Demand | undefined;
  if (v.demand !== undefined) {
    demand = parseDemand(v.demand);
    if (!demand) throw new UsageError(`unknown demand "${v.demand}" (expected ${DEMANDS.join(', ')})`);
  }
  // An unknown id is not an error: the route goes on and a warning suggests the id that was probably meant.
  const unknownAgents: string[] = [];
  const agentIds = (raw: string[] | undefined, flag: string, effect: string): AgentId[] | undefined => raw?.map((r) => {
    const id = r.toLowerCase() as AgentId;
    if (!AGENT_IDS.includes(id)) {
      const guess = suggestAgent(id);
      unknownAgents.push(`unknown agent "${r}" in ${flag}: ${effect} (${guess ? `did you mean ${guess}?` : `known: ${AGENT_IDS.join(', ')}`})`);
    }
    return id;
  });
  const agents = agentIds(v.agent, '--agent', 'not routed');
  const excludeAgents = agentIds(v['exclude-agent'], '--exclude-agent', 'nothing excluded for it');
  let use: RouteRequest['use'];
  if (v.use !== undefined) {
    const slash = v.use.indexOf('/');
    if (slash <= 0 || slash === v.use.length - 1) throw new UsageError(`--use takes <agent>/<model> (got "${v.use}")`);
    use = { agent: v.use.slice(0, slash).toLowerCase(), model: v.use.slice(slash + 1) };
  }
  const req: RouteRequest = {
    ...request,
    ...(tierReason ? { tierReason } : {}),
    ...(agents ? { agents } : {}),
    ...(excludeAgents ? { excludeAgents } : {}),
    ...(effort ? { effort } : {}),
    ...(demand ? { demand } : {}),
    ...(use ? { use } : {}),
  };

  const config = readConfig(io);
  startInlineUpdate(io, config, deps);
  const dir = deps.cacheDir ?? cacheDir();
  const gathered = await gather(config, deps);
  const { env } = gathered;
  const dryRun = v['dry-run'] === true;
  // Deciding and reserving are one atomic step: the route is revalidated on the ledger under its lock. A route
  // whose quota cannot be reserved is not printed at all (fail closed); --dry-run is the explicit unreserved path.
  let d: Decision;
  let selection: ReturnType<typeof allocateRoute>['selection'];
  try {
    const allocated = allocateRoute(req, env, config, dir, { dryRun, ...(gathered.workers ? { workers: gathered.workers } : {}) });
    d = allocated.decision;
    selection = allocated.selection;
  } catch (e) {
    if (e instanceof LedgerError) {
      throw new Error(`quota could not be reserved (${e.message}): nothing was routed. Fix ${dir}, or route with --dry-run for an unreserved decision`);
    }
    throw e;
  }
  d.warnings.push(...unknownAgents);
  if (v['no-downgrade']) d.warnings.push('--no-downgrade is no longer needed: requirements are never lowered automatically');
  if (dryRun && gathered.ledgerError) d.warnings.push(`the reservation ledger could not be written: ${gathered.ledgerError}`);
  if (gathered.ledgerRecovered && !d.warnings.includes(gathered.ledgerRecovered)) d.warnings.push(gathered.ledgerRecovered);
  const behind = evidenceBehindWarning(env.evidenceGeneratedAt, deps);
  if (behind) d.warnings.push(behind);
  if (config.history.enabled && !dryRun) {
    const recorded = recordDecision(req, d, selection, env.now, config.history, dir, deps.history);
    if (recorded.warning) d.warnings.push(recorded.warning);
  }
  // Claimed before the output that carries it. A dry run only looks and uses nothing up, and so does a route
  // that launches nothing (`decide`, `none`): the Skill passes a notice on after it has launched a worker.
  const notice = updateNotice(config, deps, !dryRun && d.status === 'ok', v.skill);
  if (v.json) {
    const sources = {
      evidenceSource: env.evidenceSource, catalogSource: env.evidenceSource, scoreSource: env.evidenceSource,
      placementsBuiltAt: env.placementsBuiltAt,
    };
    io.out(JSON.stringify({ ...d, launch: formatLaunch(d) ?? null, ...sources, ...(notice ? { update: notice } : {}) }, null, 2));
  }
  else {
    io.out(decisionText(d, env.now).join('\n'));
    noticeText(notice, io);
  }
  return 0;
}

/** Executable names people use for an agent, e.g. Cursor's CLI is `cursor-agent`. */
const AGENT_ALIASES: Record<string, AgentId> = { 'cursor-agent': 'cursor', agy: 'antigravity', 'claude-code': 'claude' };

/** The agent id an unknown id most likely meant: an executable alias, or a known id within two edits. */
function suggestAgent(id: string): AgentId | undefined {
  if (AGENT_ALIASES[id]) return AGENT_ALIASES[id];
  const distance = (a: string, b: string): number => {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = row;
    }
    return prev[b.length];
  };
  let best: { id: AgentId; d: number } | undefined;
  for (const known of AGENT_IDS) {
    const d = distance(id, known);
    if (d <= 2 && (!best || d < best.d)) best = { id: known, d };
  }
  return best?.id;
}

function decisionText(d: Decision, now: number): string[] {
  let head: string;
  if (d.status === 'ok' && d.route) {
    const { agent, model, effort } = d.route;
    head = `${d.requestedTier} → ${agent} · ${model}${effort ? ` · ${effort}` : ''} (${d.confidence} confidence)`;
  } else if (d.status === 'decide') {
    const until = d.options?.wait?.until;
    head = `${d.requestedTier} → your decision: WAIT${until !== undefined ? ` (${duration(until - now)})` : ''}, USE or LOWER`;
  } else {
    head = `${d.requestedTier} → no route`;
  }
  const launch = formatLaunch(d);
  // The window's name as Orca reports it, not the bucket's canonical key.
  const poolOf = (bucket: string): string => d.quota?.buckets.find((b) => b.id === bucket)?.pool ?? bucket.split(':').slice(2).join(':');
  const reserved = d.reservation
    ? [`  reserved ${d.reservation.id}: ${d.reservation.buckets.map((b) => `${displayPool(poolOf(b.bucket))} +${pointsText(b.percentPoints)}`).join(', ') || 'no usage window'}; after worker-start run: orcacompass verify --dispatch <id> --reservation ${d.reservation.id}`]
    : [];
  return [head, ...d.reasons.map((r) => `  ${r.startsWith('skipped:') ? skippedText(d.skipped) : r}`), ...d.warnings.map((w) => `  warning: ${w}`), ...reserved, ...(launch ? [launch] : [])];
}

/** Keep operational skips visible while bounding profile diagnostics in text only. */
function skippedText(skipped: Decision['skipped']): string {
  const full: string[] = [];
  const needs = new Map<string, string[]>();
  for (const s of skipped) {
    const name = `${s.agent}${s.model ? ` ${s.model}` : ''}`;
    if (/^(below need on |unranked:)/.test(s.reason)) {
      const reasons = needs.get(name) ?? [];
      reasons.push(s.reason);
      needs.set(name, reasons);
    } else full.push(`${name} (${s.reason})`);
  }
  for (const [name, reasons] of [...needs].slice(0, 6)) {
    const below = reasons.every((r) => r.startsWith('below need on '));
    const reason = below ? `below need on ${reasons.map((r) => r.replace(/^below need on (\w+) \((.*)\)$/, '$1 $2')).join(', ')}` : reasons.join(', ');
    full.push(`${name} (${reason})`);
  }
  if (needs.size > 6) full.push(`… ${needs.size - 6} more (route --json lists them)`);
  return `skipped: ${full.join(', ')}`;
}

// --- verify and rejected --------------------------------------------------------------------

async function verifyCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, { dispatch: { type: 'string' }, reservation: { type: 'string' }, wait: { type: 'string' }, json: { type: 'boolean' } });
  if (!v.dispatch) throw new UsageError('--dispatch <id> is required (the dispatchId worker-start printed)');
  const wait = v.wait === undefined ? 60 : Number(v.wait);
  if (!Number.isFinite(wait) || wait < 0 || wait > 60) throw new UsageError(`--wait must be between 0 and 60 seconds (got "${v.wait}")`);
  const config = readConfig(io);
  startInlineUpdate(io, config, deps);
  const clock = deps.clock ?? Date.now;
  const verdict = await verifyWorker(v.dispatch, {
    run: deps.run ?? runCommand,
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    clock,
  }, { waitMs: wait * 1000 });
  let skipHours: number | undefined;
  if (verdict.status === 'rejected' && verdict.agent && verdict.model && verdict.message) {
    recordRejection({ agent: verdict.agent, model: verdict.model, message: verdict.message, at: clock() }, config.rejectionTtlHours);
    skipHours = config.rejectionTtlHours;
  }
  // The worker's reservation follows the verdict: confirmed running, ended, or released because nothing launched.
  const dir = deps.cacheDir ?? cacheDir();
  const reservation = settleReservation(verdict, v.reservation, clock(), dir);
  if (reservation.record && !reservation.error) {
    const launch: HistoryLaunchState =
      verdict.status === 'started' || verdict.status === 'reported' ? 'confirmed'
      : verdict.status === 'rejected' ? 'refused'
      : 'unknown';
    const terminalOutcome: HistoryOutcome | undefined =
      reservation.record.state === 'failed_before_launch' ? 'failed-before-launch'
      : reservation.record.state === 'completed' ? 'completed'
      : reservation.record.state === 'cancelled_after_consumption' ? 'cancelled'
      : undefined;
    const historyUpdate = recordVerifyLifecycle(
      {
        reservationId: reservation.record.id,
        dispatchId: verdict.dispatchId,
        launch,
        ...(terminalOutcome !== undefined ? { outcome: terminalOutcome, endedAt: reservation.record.endedAt ?? clock() } : {}),
      },
      clock(), config.history, dir, deps.history,
    );
    if (historyUpdate.warning) io.err(`warning: ${historyUpdate.warning}`);
  }
  const next = verifyNext(verdict, skipHours);
  if (v.json) {
    io.out(JSON.stringify({
      ...verdict, ...(skipHours !== undefined ? { skippedForHours: skipHours } : {}),
      reservation: reservation.record ? { id: reservation.record.id, state: reservation.record.state } : null,
      ...(reservation.error ? { reservationError: reservation.error } : {}),
      next,
    }, null, 2));
  } else io.out([...verifyText(verdict, next), ...reservationLines(reservation)].join('\n'));
  return 0;
}

interface Settled { record?: Reservation; from?: Reservation['state']; error?: string }

/**
 * Moves the worker's reservation on. A refused model consumed nothing, so its reservation is released at
 * once. A worker that started is marked running under the same record. One that ended keeps its
 * reservation until a fresh usage snapshot covers it.
 */
function settleReservation(d: Verdict, reservationId: string | undefined, now: number, dir: string): Settled {
  const q = { reservationId, dispatchId: d.dispatchId, agent: d.agent, model: d.model, models: d.launchIds };
  try {
    let change: LifecycleChange;
    if (d.status === 'rejected') change = endWorker(q, 'failed-before-launch', now, dir, 'the agent refused the model at launch');
    else if (d.status === 'reported') change = endWorker(q, 'completed', now, dir);
    else if (d.status === 'failed') change = endWorker(q, 'cancelled', now, dir, 'the worker ended without worker_done');
    else if (!d.agent && !reservationId) return {};
    else if (d.status === 'started' || d.status === 'stalled') change = markRunning(q, now, dir);
    // `unknown`: the launch is not confirmed. Bind the Dispatch and leave the reservation pending, so Orca's
    // worker list moves it on at the next sync, or `pendingMinutes` abandons it.
    else change = bindDispatch(q, dir);
    if (change.conflict) return { error: conflictText(change.conflict, d.dispatchId) };
    return { record: change.reservation, from: change.from };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

const conflictText = (c: NonNullable<LifecycleChange['conflict']>, given: string): string =>
  `reservation ${c.reservationId} is bound to dispatch ${c.boundTo}, not ${given}; nothing changed`;

function reservationLines(s: Settled): string[] {
  if (s.error) return [`reservation: could not be updated: ${s.error}`];
  if (!s.record) return ['reservation: none matched this worker (route with orcacompass to reserve quota)'];
  const state = s.record.state.replace(/_/g, ' ');
  const held = s.record.state === 'completed' || s.record.state === 'cancelled_after_consumption' ? ', held until a fresh usage snapshot covers it' : '';
  return [`reservation ${s.record.id}: ${s.from && s.from !== s.record.state ? `${s.from.replace(/_/g, ' ')} → ` : ''}${state}${held}`];
}

const OUTCOMES: readonly ReleaseOutcome[] = ['completed', 'cancelled', 'failed-before-launch'];

async function releaseCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, { reservation: { type: 'string' }, dispatch: { type: 'string' }, all: { type: 'boolean' }, outcome: { type: 'string' }, json: { type: 'boolean' } });
  const dir = deps.cacheDir ?? cacheDir();
  if (v.all) {
    if (v.reservation || v.dispatch || v.outcome) throw new UsageError('use "release --all" on its own');
    const cleared = clearReservations(dir);
    io.out(v.json ? JSON.stringify({ cleared }, null, 2) : `forgot ${cleared} live reservation${cleared === 1 ? '' : 's'}`);
    return 0;
  }
  if (!v.reservation && !v.dispatch) throw new UsageError('--reservation <id> or --dispatch <id> is required (or --all)');
  const outcome = (v.outcome ?? 'completed') as ReleaseOutcome;
  if (!OUTCOMES.includes(outcome)) throw new UsageError(`unknown outcome "${v.outcome}" (expected ${OUTCOMES.join(', ')})`);
  const now = (deps.clock ?? (() => deps.now ?? Date.now()))();
  const change = endWorker({ reservationId: v.reservation, dispatchId: v.dispatch }, outcome, now, dir);
  // A reservation belongs to one worker: never end it for another Dispatch.
  if (change.conflict) throw new Error(conflictText(change.conflict, v.dispatch!));
  let retention: Config['history'] | undefined;
  try {
    retention = loadConfig().history;
  } catch (e) {
    if (existsSync(join(dir, HISTORY_FILE))) {
      io.err(`warning: the decision history was not updated because the config could not be loaded: ${(e as Error).message}`);
    }
  }
  if (retention !== undefined) {
    const matchedLedger = change.reservation !== undefined;
    const historyTarget = matchedLedger
      ? { reservationId: change.reservation!.id, dispatchId: change.reservation!.dispatchId ?? v.dispatch }
      : { reservationId: v.reservation, dispatchId: v.dispatch };
    const historyOutcome: HistoryOutcome =
      change.reservation?.state === 'failed_before_launch' ? 'failed-before-launch'
      : change.reservation?.state === 'cancelled_after_consumption' ? 'cancelled'
      : change.reservation?.state === 'completed' ? 'completed'
      : outcome;
    const historyUpdate = recordReleaseLifecycle(
      { ...historyTarget, outcome: historyOutcome, endedAt: change.reservation?.endedAt ?? now, matchedLedger },
      now, retention, dir, deps.history,
    );
    if (historyUpdate.warning) io.err(`warning: ${historyUpdate.warning}`);
  }
  const settled: Settled = { record: change.reservation, from: change.from };
  if (v.json) io.out(JSON.stringify({ reservation: change.reservation ?? null }, null, 2));
  else io.out(reservationLines(settled).join('\n'));
  return 0;
}

/** What the coordinator does next, in order. */
function verifyNext(d: Verdict, skipHours: number | undefined): string[] {
  const retry = `start the replacement on the same Task: orca orchestration worker-start --task ${d.taskId ?? '<task_id>'} --retry-of ${d.dispatchId} --worktree <same placement> <new launchArgs> --json`;
  const cleanup = d.cleanup.map((argv) => argv.join(' ')).join(', then ');
  const exclude = `--exclude-agent ${d.agent ?? '<agent>'}`;
  switch (d.status) {
    case 'started':
    case 'reported':
      return ['nothing: wait for worker_done as usual'];
    case 'rejected': {
      // Nothing is skipped when the refusal was not saved (Orca named no agent for the worker) or is not kept
      // (`rejectionTtlHours` 0): the same flags would route the same model again.
      if (!skipHours || !d.agent || !d.model) {
        const why = skipHours === 0 ? 'rejectionTtlHours is 0' : 'the refusal could not be saved';
        return [
          `clean up: ${cleanup}`,
          `route again with ${exclude} for this job: ${why}, so ${d.model ?? 'the model'} is not skipped`,
          retry,
          "tell the user which model was refused, why (the agent's message) and what replaced it",
        ];
      }
      return [
        `clean up: ${cleanup}`,
        `route again with the same flags; ${d.agent} ${d.model} is skipped for ${skipHours}h`,
        retry,
        `tell the user that ${d.agent} refused ${d.model}, why (the agent's message), what replaced it, and that it is skipped for ${skipHours}h unless they ask to unblock or retry it sooner`,
        `only when the user asks to unblock or retry it: ${unblockCommand({ agent: d.agent, model: d.model })}, then route again`,
      ];
    }
    case 'failed':
      return [
        `clean up: ${cleanup}`,
        `if the tail shows the agent failing to start, route again with ${exclude} for this job`,
        retry,
        'tell the user which agent failed to start, why, and how they can fix it',
      ];
    case 'stalled':
      return [
        'read the tail: the agent ended its turn without worker_done',
        `if it reports an error (model, account, limits): orca orchestration worker-stop --dispatch ${d.dispatchId} --json, then route again with ${exclude} and start the replacement with --retry-of ${d.dispatchId}`,
        'if it asks a question, answer it in its terminal or chat; otherwise keep waiting',
      ];
    default:
      if (d.unsent) {
        return [
          'do not reroute: the model was not refused and the agent has not started the task',
          `read the worker's output (orca orchestration worker-read --dispatch ${d.dispatchId}): the task may still be unsent in its input box, or not delivered yet`,
          'keep waiting; run verify again once the agent is working',
        ];
      }
      return [`keep waiting as usual; run verify again later or read the worker's output (orca orchestration worker-read --dispatch ${d.dispatchId})`];
  }
}

function verifyText(d: Verdict, next: string[]): string[] {
  const who = d.agent && d.model ? `${d.agent} · ${d.model}` : d.dispatchId;
  const lines = [`${d.status}: ${who} — ${d.detail}`];
  if (d.message) lines.push(`  agent said: ${d.message}`);
  for (const l of d.tail ?? []) lines.push(`  | ${l}`);
  lines.push('next:', ...next.map((n, i) => `  ${i + 1}. ${n}`));
  return lines;
}

async function rejectedCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, { clear: { type: 'boolean' }, agent: { type: 'string' }, model: { type: 'string' }, json: { type: 'boolean' } });
  // `--clear` alone forgets every refusal; with --agent, --model or both it forgets only the ones they name.
  const targeted = v.agent !== undefined || v.model !== undefined;
  if (targeted && !v.clear) throw new UsageError('--agent and --model only go with "rejected --clear"');
  if (v.model !== undefined && v.model.trim() === '') throw new UsageError('--model takes a model id, as "orcacompass rejected" lists it');
  const filter: RejectionFilter = { ...(v.agent !== undefined ? { agent: agentId(v.agent) } : {}), ...(v.model !== undefined ? { model: v.model.trim() } : {}) };
  const config = readConfig(io);
  const now = deps.now ?? Date.now();
  const all = readRejections();
  const { cleared, kept } = v.clear ? splitRejections(all, filter) : { cleared: [], kept: all };
  const active = activeRejections(kept, now, config.rejectionTtlHours);
  // A targeted clear that names no saved refusal changes nothing.
  if (v.clear && (!targeted || cleared.length > 0)) writeRejections(active);
  if (v.json) {
    io.out(JSON.stringify({ rejectionTtlHours: config.rejectionTtlHours, cleared: cleared.length, rejections: active }, null, 2));
    return 0;
  }
  const names = (list: readonly { agent: string; model: string }[]): string => list.map((r) => `${r.agent} ${r.model}`).join(', ');
  if (v.clear && targeted && cleared.length === 0) {
    io.out(`no saved refusal of ${[filter.agent, filter.model].filter((s) => s !== undefined).join(' ')}${active.length > 0 ? ` (still skipped: ${names(active)})` : ''}`);
  } else if (v.clear) io.out(`forgot ${cleared.length} refused model${cleared.length === 1 ? '' : 's'}${targeted ? `: ${names(cleared)}` : ''}`);
  else if (active.length === 0) io.out('no refused models');
  else {
    io.out([
      `refused at launch, skipped for ${config.rejectionTtlHours}h after:`,
      ...active.map((r) => `  ${r.agent} ${r.model}: ${rejectedText(r, now)}`),
    ].join('\n'));
  }
  return 0;
}

// --- history --------------------------------------------------------------------------------

function parseIsoDate(raw: string, flag: string): number {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2}))?$/.exec(trimmed);
  if (!match) {
    throw new UsageError(`${flag} must be an ISO date (e.g. 2026-10-28 or 2026-10-28T12:00:00Z), got "${raw}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new UsageError(`${flag} is not a valid calendar date: "${raw}"`);
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const min = Number(match[5]);
    const sec = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || min > 59 || sec > 59) throw new UsageError(`${flag} is not a valid ISO timestamp: "${raw}"`);
    const tz = match[8]!;
    if (tz !== 'Z') {
      const [tzH, tzM] = tz.slice(1).split(':').map(Number);
      if (tzH > 23 || tzM > 59) throw new UsageError(`${flag} has an invalid timezone offset: "${raw}"`);
    }
  }
  const ms = Date.parse(match[4] === undefined ? `${trimmed}T00:00:00.000Z` : trimmed);
  if (!Number.isFinite(ms)) {
    throw new UsageError(`${flag} must be an ISO date (e.g. 2026-10-28 or 2026-10-28T12:00:00Z), got "${raw}"`);
  }
  return ms;
}

function parseLimit(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new UsageError(`--limit must be a positive integer (got "${raw}")`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`--limit must be a positive integer (got "${raw}")`);
  return n;
}

const isoSecond = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function historyRequestCell(r: HistoryRecord): string {
  const base = r.request.tier ?? `c=${r.request.needs!.coding},a=${r.request.needs!.agentic},r=${r.request.needs!.reasoning}`;
  const parts = [
    ...(r.request.demand ? [r.request.demand] : []),
    ...(r.request.effort ? [`effort=${r.request.effort}`] : []),
  ];
  return parts.length > 0 ? `${base} (${parts.join(', ')})` : base;
}

function historyRouteCell(r: HistoryRecord): string {
  if (r.result.status !== 'ok' || !r.result.agent || !r.result.model) return '-';
  return `${r.result.agent} · ${r.result.model}${r.result.effort ? ` · ${r.result.effort}` : ''}`;
}

function historyStateLine(enabled: boolean, enabledAt: number | null, retention: { maxRecords: number; maxDays: number }): string {
  const keep = `keeping up to ${retention.maxRecords} record${retention.maxRecords === 1 ? '' : 's'}, ${retention.maxDays} day${retention.maxDays === 1 ? '' : 's'}`;
  if (!enabled) return `history: off (turn on: orcacompass history enable; ${keep})`;
  const since = enabledAt !== null ? ` since ${isoSecond(enabledAt)}` : '';
  return `history: on${since} (${keep}; turn off: orcacompass history disable)`;
}

async function historyCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const { values, positionals } = parsePositionals(args, {
    json: { type: 'boolean' },
    limit: { type: 'string' },
    since: { type: 'string' },
    agent: { type: 'string' },
    before: { type: 'string' },
  });
  const json = values.json === true;
  const action = positionals[0]?.toLowerCase();
  const dir = deps.cacheDir ?? cacheDir();
  const now = (deps.clock ?? (() => deps.now ?? Date.now()))();

  if (action === 'enable' || action === 'disable') {
    if (positionals.length > 1 || values.limit !== undefined || values.since !== undefined || values.agent !== undefined || values.before !== undefined) {
      throw new UsageError(`use "history ${action}" on its own, or with --json`);
    }
    const wasEnabled = readConfig(io).history.enabled;
    const turningOn = action === 'enable';
    updateConfigFile((raw) => setHistoryEnabled(raw, turningOn));
    const config = readConfig(io);
    const retention = { maxRecords: config.history.maxRecords, maxDays: config.history.maxDays };
    let enabledAt: number | null = null;
    if (turningOn) {
      const marked = markHistoryEnabled(now, retention, dir, deps.history, !wasEnabled);
      enabledAt = marked.enabledAt;
      if (marked.warning) io.err(`warning: ${marked.warning}`);
    } else {
      const marked = markHistoryDisabled(now, retention, dir, deps.history);
      if (marked.warning) io.err(`warning: ${marked.warning}`);
    }
    if (json) {
      io.out(JSON.stringify({ configPath: configPath(), enabled: config.history.enabled, enabledAt, retention }, null, 2));
    } else if (turningOn) {
      io.out([`wrote ${configPath()}`, historyStateLine(true, enabledAt, retention)].join('\n'));
    } else {
      io.out([`wrote ${configPath()}`, 'history: off (previously recorded decisions were kept; turn on: orcacompass history enable)'].join('\n'));
    }
    return 0;
  }

  if (action === 'clear') {
    if (positionals.length > 1 || values.limit !== undefined || values.since !== undefined || values.agent !== undefined) {
      throw new UsageError('use "history clear [--before <iso-date>]" with optional --json');
    }
    const beforeMs = typeof values.before === 'string' ? parseIsoDate(values.before, '--before') : undefined;
    const config = readConfig(io);
    const result = clearHistory(beforeMs, now, config.history, dir, deps.history);
    if (result.warning) io.err(`warning: ${result.warning}`);
    if (json) {
      io.out(JSON.stringify({
        removed: result.removed, remaining: result.remaining,
        ...(beforeMs !== undefined ? { before: beforeMs } : {}),
      }, null, 2));
    } else if (beforeMs !== undefined) {
      if (result.removedByRetention > 0) {
        io.out(`removed ${result.removed} recorded decision${result.removed === 1 ? '' : 's'} (${result.removedByBefore} before ${new Date(beforeMs).toISOString()}, ${result.removedByRetention} by retention; ${result.remaining} remaining)`);
      } else {
        io.out(`removed ${result.removed} recorded decision${result.removed === 1 ? '' : 's'} before ${new Date(beforeMs).toISOString()} (${result.remaining} remaining)`);
      }
    } else {
      io.out(`removed ${result.removed} recorded decision${result.removed === 1 ? '' : 's'}`);
    }
    return 0;
  }

  if (action !== undefined) {
    throw new UsageError(`unknown history action "${positionals[0]}" (expected enable, disable, clear)`);
  }
  if (values.before !== undefined) throw new UsageError('--before only goes with "history clear"');
  const limit = typeof values.limit === 'string' ? parseLimit(values.limit) : undefined;
  const sinceMs = typeof values.since === 'string' ? parseIsoDate(values.since, '--since') : undefined;
  const filterAgent = typeof values.agent === 'string' ? agentId(values.agent) : undefined;

  const config = readConfig(io);
  const retention = { maxRecords: config.history.maxRecords, maxDays: config.history.maxDays };
  const { store, warning } = readAndPruneHistory(now, retention, dir, deps.history);
  if (warning && !json) io.err(`warning: ${warning}`);
  const enabledAt = config.history.enabled ? store.enabledAt : null;

  // Newest decisions first.
  const newest = [...store.records].reverse();
  const matched = newest.filter((r) => {
    if (sinceMs !== undefined && r.at < sinceMs) return false;
    if (filterAgent !== undefined && r.result.agent !== filterAgent) return false;
    return true;
  });
  const truncated = limit !== undefined && matched.length > limit;
  const records = truncated ? matched.slice(0, limit) : matched;

  if (json) {
    io.out(JSON.stringify({
      enabled: config.history.enabled,
      enabledAt,
      retention,
      total: matched.length,
      truncated,
      ...(warning ? { warning } : {}),
      records,
    }, null, 2));
    return 0;
  }

  const lines = [historyStateLine(config.history.enabled, enabledAt, retention)];
  if (records.length === 0) {
    lines.push(store.records.length > 0 && (sinceMs !== undefined || filterAgent !== undefined) ? 'no matching decisions' : 'no recorded decisions');
    io.out(lines.join('\n'));
    return 0;
  }
  const rows = [
    ['time', 'request', 'status', 'route', 'how', 'launch', 'outcome'],
    ...records.map((r) => [
      isoSecond(r.at),
      historyRequestCell(r),
      r.result.status,
      historyRouteCell(r),
      r.result.selection ?? '-',
      r.launch ?? '-',
      r.outcome ?? '-',
    ]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  lines.push('');
  for (const row of rows) lines.push(row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join('  '));
  if (truncated) lines.push(`\nshowing ${records.length} of ${matched.length} decisions (use --limit to see more)`);
  io.out(lines.join('\n'));
  return 0;
}

// --- status ---------------------------------------------------------------------------------

interface TierView {
  status: Decision['status'];
  /** `note`: why task coverage of the pick could not be verified (benchmark data unavailable); absent when it was checked. */
  pick?: { agent: string; model: string; effort: Effort | null; confidence?: string; reason: string; note?: string };
  alternatives: Alternative[];
  warnings: string[];
  options?: Decision['options'];
}

/** One window a reservation record is shown on in `status`. */
interface ReservationBucket {
  /** The window's name as Orca reports it, or the declared key when Orca's windows are not known. */
  pool: string;
  /** The points the record holds on it right now: none once it is no longer live or the window is settled. */
  percentPoints: number;
  settled?: true;
}

/**
 * The windows a reservation record holds capacity on. With a readable snapshot of the quota identity it was
 * reserved on, these are the windows Orca actually reports that its declared ones draw on: every window of a
 * declared Antigravity group (a 1-day one included), and none of the declared names Orca does not report
 * (`session` and `weekly` beside quota groups, Claude's `monthly` on a plan without one). A window settled
 * under its own name holds nothing. Without such a snapshot (usage unknown, another account or plan) only the
 * declaration is known, so the declared windows are listed, with the buffer of the plan it was reserved on.
 */
function reservationBuckets(r: Reservation, usage: AgentUsage | undefined, config: Config): ReservationBucket[] {
  const live = isLive(r);
  if (usage !== undefined && usage.status === 'ok' && scopeOf(usage) === r.scope) {
    const seen = new Set<string>();
    const out: ReservationBucket[] = [];
    for (const window of Object.values(usage.pools)) {
      const key = poolKey(window.name);
      if (seen.has(key) || !r.pools.some((p) => drawsOn(p, window))) continue;
      seen.add(key);
      const counts = countsOn(r, window);
      out.push({
        pool: window.name,
        percentPoints: live && counts ? bufferFor(config.reservations, { agent: r.agent, plan: usage.plan, pool: window.name, tier: r.tier, effort: r.effort }) : 0,
        ...(counts ? {} : { settled: true as const }),
      });
    }
    return out;
  }
  const settled = new Set((r.settled ?? []).map(poolKey));
  return r.pools.map((pool) => ({
    pool,
    percentPoints: !live || settled.has(poolKey(pool)) ? 0 : bufferFor(config.reservations, { agent: r.agent, plan: r.plan, pool, tier: r.tier, effort: r.effort }),
    ...(settled.has(poolKey(pool)) ? { settled: true as const } : {}),
  }));
}

function buildStatus(gathered: Gathered, config: Config) {
  const { env, table } = gathered;
  const skipped = new Map<string, string>();
  const banned = new Map<string, { agent: string; model: string }>();
  const tiers = {} as Record<Tier, TierView>;
  for (const tier of TIERS) {
    const d = route({ tier }, env, config);
    for (const s of d.skipped) {
      if (s.model) {
        if (s.reason === 'banned by you') banned.set(`${s.agent} ${s.model}`, { agent: s.agent, model: s.model });
      } else {
        skipped.set(s.agent, s.reason);
      }
    }
    // Cheaper covering picks belong here; structural upgrades still belong to another tier, unless the tier's
    // own preference names the route: that is the user's pick for this tier, whatever it costs.
    const own = !d.upgraded || isPreferredRoute(d, config.pins[tier], env);
    const view: TierView = { status: own ? d.status : 'none', alternatives: own ? d.alternatives : [], warnings: own ? d.warnings : [] };
    if (own && d.route) {
      const prefix = `${d.route.agent} ${d.route.model}: `;
      const reason = d.reasons[0] ?? '';
      // The cost tier is named when it is not the one at the step of this tier.
      const costLabel = d.tier && d.tier !== costTierOf(tier) ? ` (${d.tier} cost tier)` : '';
      view.pick = {
        ...d.route, confidence: d.confidence, reason: (reason.startsWith(prefix) ? reason.slice(prefix.length) : reason) + costLabel,
        ...(d.coverageNote ? { note: d.coverageNote } : {}),
      };
    }
    if (own && d.options) view.options = d.options;
    tiers[tier] = view;
  }

  const quota = buildQuotaView(env.usage, env.reservations ?? [], config, env.now);
  const agents = env.discoveries.map((disc) => {
    const u = env.usage[disc.agent];
    const usage = u && {
      status: u.status,
      ...(u.updatedAt !== undefined ? { updatedAt: u.updatedAt } : {}),
      ...(u.error ? { error: u.error } : {}),
      ...(u.plan ? { plan: u.plan } : {}),
      ...(u.retained ? { retained: true } : {}),
      // Reported usage, what is reserved on top of it, and the effective result, kept apart for every quota bucket.
      pools: quota.buckets.filter((b) => b.agent === disc.agent).map((b) => ({ name: b.pool, usedPercent: b.reported, ...b })),
    };
    const reason = skipped.get(disc.agent);
    return {
      agent: disc.agent,
      installed: disc.installed,
      enabledInOrca: enabledInOrca(env.orcaAgents, disc.agent),
      models: disc.models.length,
      usage: usage ?? null,
      ...(disc.note ? { note: disc.note } : {}),
      ...(reason ? { skipped: reason } : {}),
    };
  });

  // Never routed automatically; an explicit preference still routes one for its tier (`preferredFor`).
  const unclassified: { agent: string; model: string; preferredFor?: Tier[] }[] = [];
  for (const disc of env.discoveries) {
    for (const m of disc.models) {
      if (m.profile.class !== null) continue;
      const preferredFor = TIERS.filter((t) => config.pins[t]?.agent === disc.agent && config.pins[t]?.model !== undefined && launchIds(m).includes(config.pins[t]!.model!));
      unclassified.push({ agent: disc.agent, model: m.modelId, ...(preferredFor.length > 0 ? { preferredFor } : {}) });
    }
  }

  return {
    now: env.now,
    riskThresholds: config.riskThresholds,
    // Every reservation record, with the percentage points it holds on each window right now (see `reservationBuckets`).
    reservations: gathered.reservations.map((r) => ({
      ...r,
      live: isLive(r),
      buckets: reservationBuckets(r, Object.hasOwn(env.usage, r.agent) ? env.usage[r.agent] : undefined, config),
    })),
    ...(gathered.ledgerError ? { ledgerError: gathered.ledgerError } : {}),
    ...(gathered.ledgerRecovered ? { ledgerRecovered: gathered.ledgerRecovered } : {}),
    evidence: table.sources.evidence,
    placements: placementsView(gathered, env.now),
    orcaAgents: env.orcaAgents ?? null,
    agents,
    banned: [...banned.values()],
    rejected: env.rejections ?? [],
    tiers,
    unclassified,
  };
}

type Status = ReturnType<typeof buildStatus>;

function statusText(s: Status, sources: SnapshotSource[]): string[] {
  const { evidence, now } = s;
  const attribution = sources.length ? sources.map((s) => `${s.label}, ${s.license}, data of ${(s.dataDate ?? evidence.generatedAt).slice(0, 10)}`).join('; ')
    : `LLMBenchmark.ai, CC BY 4.0, data of ${evidence.generatedAt.slice(0, 10)}`;
  const lines = [
    `evidence: ${evidence.source}, ${evidence.models} models (${attribution}), fetched ${duration(now - evidence.fetchedAt)} ago`,
    ...placementsLines(s.placements, now),
    orcaAgentsLine(s.orcaAgents ?? undefined),
    'agents:',
  ];
  const width = Math.max(...s.agents.map((a) => a.agent.length));
  for (const a of s.agents) {
    const name = a.agent.padEnd(width);
    if (!a.installed) {
      lines.push(`  ${name}  not installed${a.note ? ` (${a.note})` : ''}`);
      continue;
    }
    const u = a.usage;
    const updated = u?.updatedAt !== undefined ? `, updated ${duration(now - u.updatedAt)} ago` : '';
    // Windows kept from an earlier reading (Orca's refresh failed, or Orca could not be read) are not `ok`.
    const usage = !u ? 'no usage data'
      : u.status === 'ok' && u.retained ? `usage retained${u.error ? ` (${u.error})` : ''}${updated}`
      : u.status === 'ok' ? `usage ok${updated}`
      : `usage ${u.status}${u.error ? `: ${u.error}` : ''}`;
    lines.push(`  ${name}  ${a.models} models, ${usage}${a.skipped ? ` — skipped: ${a.skipped}` : ''}`);
    if (a.note) lines.push(`  ${' '.repeat(width)}  ${a.note}`);
    for (const p of u?.pools ?? []) {
      const reset = p.resetsAt === null ? 'no reset time reported' : `resets in ${duration(p.resetsAt - now)}`;
      lines.push(`    ${bucketText(p)}; ${reset}`);
    }
  }
  const live = s.reservations.filter((r) => r.live);
  if (live.length) {
    lines.push(`reservations (${live.length} counting against quota):`);
    for (const r of live) {
      // A window a fresh reading already covers no longer counts: it is left out.
      const held = r.buckets.filter((b) => !b.settled).map((b) => `${displayPool(b.pool)} +${pointsText(b.percentPoints)}`).join(', ');
      lines.push(`  ${r.id}  ${r.agent} ${r.model}  ${r.state.replace(/_/g, ' ')} for ${duration(now - (r.endedAt ?? r.startedAt ?? r.createdAt))}  (${held || 'none of its windows is reported now'})`);
    }
  }
  if (s.ledgerError) lines.push(`  warning: the reservation ledger could not be written: ${s.ledgerError}`);
  if (s.ledgerRecovered) lines.push(`  warning: ${s.ledgerRecovered}`);
  lines.push('tiers:');
  for (const tier of TIERS) {
    const t = s.tiers[tier];
    const label = tier.padEnd(8);
    if (t.pick) {
      const { agent, model, effort, confidence, reason } = t.pick;
      lines.push(`  ${label}  ${agent} · ${model}${effort ? ` · ${effort}` : ''} (${confidence}) — ${reason}`);
      if (t.pick.note) lines.push(`  ${' '.repeat(8)}    note: ${t.pick.note}`);
    } else if (t.status === 'decide' && t.options) {
      const until = t.options.wait?.until;
      const use = useText(t.options.use);
      const parts = [
        ...(t.options.wait ? [`wait${until !== undefined ? ` ${duration(until - now)}` : ''}`] : []),
        ...(use ? [use] : []),
        ...(t.options.lower.length ? [`lower the requirements (${t.options.lower.length} route${t.options.lower.length === 1 ? '' : 's'})`] : []),
      ];
      // A route held only by the preference limit, or a last resort, is not above the risk threshold.
      const why = t.options.use.every(aboveRiskThreshold) ? 'nothing below the risk threshold' : 'nothing is routed automatically';
      lines.push(`  ${label}  ${why}; your decision: ${parts.join(', ')}`);
    } else {
      lines.push(`  ${label}  no candidates`);
    }
    for (const w of t.warnings) lines.push(`  ${' '.repeat(8)}    warning: ${w}`);
    for (const alt of t.alternatives.slice(0, 3)) {
      lines.push(`  ${' '.repeat(8)}    alt: ${alt.agent} · ${alt.model}${alt.effort ? ` · ${alt.effort}` : ''}${alt.blocked ? ' (exhausted)' : ''} — ${alt.reason}`);
    }
  }
  if (s.banned.length > 0) lines.push(`banned by you: ${s.banned.map((b) => `${b.agent} ${b.model}`).join(', ')}`);
  for (const r of s.rejected) lines.push(`skipped ${r.agent} ${r.model}, ${rejectedText(r, now)} (${unblockCommand(r)} forgets it)`);
  if (s.unclassified.length > 0) {
    lines.push(`unclassified (not routed automatically): ${s.unclassified.length}`);
    const byAgent = new Map<string, string[]>();
    // Preferred ones first, so the 15 shown per agent always include them.
    for (const u of [...s.unclassified].sort((a, b) => Number(!a.preferredFor) - Number(!b.preferredFor))) {
      const label = u.preferredFor ? `${u.model} (preferred for ${u.preferredFor.join(', ')})` : u.model;
      byAgent.set(u.agent, [...(byAgent.get(u.agent) ?? []), label]);
    }
    // OpenCode can list hundreds of OpenRouter models; status --json has them all.
    for (const [agent, models] of byAgent) {
      const more = models.length > 15 ? `, … ${models.length - 15} more` : '';
      lines.push(`  ${agent}: ${models.slice(0, 15).join(', ')}${more}`);
    }
  }
  return lines;
}

type UseOption = NonNullable<Decision['options']>['use'][number];

/** Whether a USE option is one because its quota is in the high-risk range or fully reserved. */
const aboveRiskThreshold = (u: UseOption): boolean => !u.noQuota && (u.quota?.status === 'high' || u.quota?.status === 'reserved');

/**
 * The USE part of a tier's decision line, saying why each route is the Orchestrator's call: above the risk
 * threshold, the preferred route held only by `preferRiskLimit` (below that threshold), or a last-resort agent.
 */
function useText(use: UseOption[]): string | undefined {
  if (use.length === 0) return undefined;
  const routes = `${use.length} route${use.length === 1 ? '' : 's'}`;
  const above = use.filter(aboveRiskThreshold).length;
  if (above === use.length) return `use ${routes} above the risk threshold`;
  const rest = use.filter((u) => !aboveRiskThreshold(u));
  const noQuota = rest.filter((u) => u.noQuota).length;
  const preferred = rest.filter((u) => u.preferred && !u.noQuota).length;
  const lastResort = rest.filter((u) => !u.preferred && !u.noQuota && u.lastResort).length;
  const kinds: [count: number, what: string][] = [
    [above, 'above the risk threshold'],
    [preferred, 'held only by preferRiskLimit'],
    [lastResort, 'last resort'],
    [noQuota, 'no quota data, ask first'],
    [rest.length - preferred - lastResort - noQuota, 'not routed automatically'],
  ];
  const named = kinds.filter(([count]) => count > 0).map(([count, what]) => (use.length === 1 ? what : `${count} ${what}`));
  return `use ${routes} (${named.join(', ')})`;
}

async function statusCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, { json: { type: 'boolean' } });
  const config = readConfig(io);
  startInlineUpdate(io, config, deps);
  const gathered = await gather(config, deps);
  const s = buildStatus(gathered, config);
  const behind = evidenceBehindWarning(s.evidence.generatedAt, deps);
  const updateView = updateStatus(config, deps);
  if (v.json) {
    io.out(JSON.stringify({ ...s, evidenceWarning: behind ?? null, update: updateView }, null, 2));
    return 0;
  }
  const lines = statusText(s, snapshotSources(gathered.table, deps));
  if (behind) lines.splice(1, 0, `  warning: ${behind}`);
  lines.push(updateStatusLine(updateView, s.now));
  io.out(lines.join('\n'));
  return 0;
}

/**
 * Set when the evidence in use is older than the snapshot shipped with this release. The loader never picks such
 * evidence while the bundled snapshot is readable, so this flags a placement table built before the installed data
 * changed without a version change, or a damaged install.
 */
function evidenceBehindWarning(generatedAt: string, deps: MainDeps): string | undefined {
  // A test that supplies its own bundled snapshot has no manifest unless it passes one.
  if (deps.bundled !== undefined && deps.bundledManifest === undefined) return undefined;
  const bundledAt = bundledEvidenceTime(deps.bundledManifest);
  const usedAt = Date.parse(generatedAt);
  if (bundledAt === undefined || !(usedAt < bundledAt)) return undefined;
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  return `evidence of ${day(usedAt)} is older than the snapshot bundled with this release (${day(bundledAt)}); run orcacompass refresh`;
}

// --- agents ---------------------------------------------------------------------------------

const ACTIONS: AgentAction[] = ['disable', 'enable', 'only', 'reset'];

function orcaAgentsLine(o: OrcaAgents | undefined): string {
  if (!o) return 'orca agent switches: not read; every installed agent counts as enabled';
  if (!o.known) return `orca agent switches: unknown (${o.reason}); every installed agent counts as enabled`;
  return `orca agent switches: read from ${o.source} (experimental); disabled: ${o.disabled.join(', ') || 'none'}`;
}

async function agentsCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { json: { type: 'boolean' } }, strict: true, allowPositionals: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const json = parsed.values.json === true;
  const [action, ...rawIds] = parsed.positionals;
  if (action === undefined) return listAgents(json, io, deps);
  if (!ACTIONS.includes(action as AgentAction)) throw new UsageError(`unknown agents action "${action}" (expected ${ACTIONS.join(', ')})`);
  if (action === 'reset' && rawIds.length > 0) throw new UsageError('agents reset takes no agent ids');
  if (action !== 'reset' && rawIds.length === 0) throw new UsageError(`agents ${action} needs at least one agent id (${AGENT_IDS.join(', ')})`);
  const ids = rawIds.map((id) => id.toLowerCase());
  const bad = rawIds.find((_, i) => !AGENT_IDS.includes(ids[i]));
  if (bad !== undefined) throw new UsageError(`unknown agent "${bad}" (known: ${AGENT_IDS.join(', ')})`);

  const next = applyAgentChoice(readConfig(io), action as AgentAction, ids);
  writeAgentChoice(next);
  const chosen = AGENT_IDS.filter((a) => isChosen(a, next));
  const notChosen = AGENT_IDS.filter((a) => !isChosen(a, next));
  if (json) {
    io.out(JSON.stringify({ configPath: configPath(), allowAgents: next.allowAgents ?? null, denyAgents: next.denyAgents, chosen, notChosen }, null, 2));
  } else {
    io.out([`wrote ${configPath()}`, `chosen: ${chosen.join(', ') || 'none'}`, `not chosen: ${notChosen.join(', ') || 'none'}`].join('\n'));
  }
  return 0;
}

async function listAgents(json: boolean, io: IO, deps: MainDeps): Promise<number> {
  const config = readConfig(io);
  const env = await gatherEnvironment(config, deps);
  const agents = env.discoveries.map((d) => {
    const usage = env.usage[d.agent];
    const reason = agentSkipReason(d, env, config);
    return {
      agent: d.agent,
      installed: d.installed,
      enabledInOrca: enabledInOrca(env.orcaAgents, d.agent),
      orcaUsage: usage?.status ?? 'unknown',
      ...(usage && usage.status !== 'ok' && usage.error ? { orcaUsageError: usage.error } : {}),
      chosen: isChosen(d.agent, config),
      used: reason === undefined,
      verdict: reason !== undefined ? `not used: ${reason}` : quotaless(usage, config) ? `offered only: ${NO_QUOTA_SKIP}`
        : config.lastResortAgents.includes(d.agent) ? 'used as last resort' : 'used',
    };
  });
  if (json) {
    const choice = { configPath: configPath(), allowAgents: config.allowAgents ?? null, denyAgents: config.denyAgents };
    io.out(JSON.stringify({ orcaAgents: env.orcaAgents ?? null, ...choice, allowNoQuotaAgents: config.allowNoQuotaAgents, agents }, null, 2));
    return 0;
  }
  const yes = (b: boolean) => (b ? 'yes' : 'no');
  const rows = [
    ['agent', 'installed', 'enabled in Orca', 'Orca usage', 'chosen', 'verdict'],
    ...agents.map((a) => [a.agent, yes(a.installed), a.enabledInOrca, a.orcaUsage, yes(a.chosen), a.verdict]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const lines = [orcaAgentsLine(env.orcaAgents), `config: ${configPath()}`, noQuotaLine(config.allowNoQuotaAgents), ''];
  for (const r of rows) lines.push(r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join('  '));
  io.out(lines.join('\n'));
  return 0;
}

// --- prefer ---------------------------------------------------------------------------------

const prefLabel = (p: Preference | undefined): string => (!p ? 'none' : p.model ? `${p.agent} ${p.model}` : `${p.agent} (its best model)`);

function parsePositionals(args: string[], options: NonNullable<ParseArgsConfig['options']>) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: true });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

function agentId(raw: string): AgentId {
  const id = raw.toLowerCase();
  if (!AGENT_IDS.includes(id)) throw new UsageError(`unknown agent "${raw}" (known: ${AGENT_IDS.join(', ')})`);
  return id;
}

function tierOf(raw: string): Tier {
  const tier = raw.toLowerCase() as Tier;
  if (!TIERS.includes(tier)) throw new UsageError(`unknown tier "${raw}" (expected ${TIERS.join(', ')})`);
  return tier;
}

async function preferCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const { values, positionals } = parsePositionals(args, { json: { type: 'boolean' }, all: { type: 'boolean' }, 'risk-limit': { type: 'string' } });
  const json = values.json === true;
  const show = (config: Config) => {
    if (json) {
      io.out(JSON.stringify({ configPath: configPath(), preferRiskLimit: config.preferRiskLimit, pins: config.pins }, null, 2));
      return;
    }
    const lines = [`preferred routes (used while their usage, with reserved workers and one more, stays below ${config.preferRiskLimit}%):`];
    for (const tier of TIERS) lines.push(`  ${tier.padEnd(8)}  ${prefLabel(config.pins[tier])}`);
    io.out(lines.join('\n'));
  };

  const rawLimit = values['risk-limit'];
  if (typeof rawLimit === 'string') {
    if (positionals.length > 0 || values.all) throw new UsageError('use "prefer --risk-limit <percent>" on its own');
    const limit = parsePercent(rawLimit);
    if (limit === undefined) throw new UsageError(`--risk-limit must be a non-negative percent (got "${rawLimit}")`);
    readConfig(io);
    updateConfigFile((raw) => setPreferRiskLimit(raw, limit));
    if (!json) io.out(`wrote ${configPath()}`);
    show(readConfig(io));
    return 0;
  }
  if (positionals.length === 0) {
    if (values.all) throw new UsageError('--all only goes with "prefer clear"');
    show(readConfig(io));
    return 0;
  }
  if (positionals[0] === 'clear') {
    const rest = positionals.slice(1);
    if (values.all ? rest.length > 0 : rest.length !== 1) throw new UsageError('use "prefer clear <tier>" or "prefer clear --all"');
    const tier = values.all ? undefined : tierOf(rest[0]);
    readConfig(io);
    updateConfigFile((raw) => {
      for (const t of tier ? [tier] : TIERS) setPin(raw, t, undefined);
    });
    if (!json) io.out(`wrote ${configPath()}`);
    show(readConfig(io));
    return 0;
  }

  if (values.all) throw new UsageError('--all only goes with "prefer clear"');
  if (positionals.length < 2 || positionals.length > 3) throw new UsageError('use "prefer <tier> <agent> [model]"');
  const tier = tierOf(positionals[0]);
  const agent = agentId(positionals[1]);
  const model = positionals[2];

  const config = readConfig(io);
  const env = await gatherEnvironment(config, deps);
  const disc = env.discoveries.find((d) => d.agent === agent);
  if (!disc?.installed || disc.models.length === 0) {
    const state = disc?.installed ? 'lists no models' : 'is not installed';
    io.err(`warning: ${agent} ${state} right now; saved${model ? ' without checking the model' : ''}`);
  } else if (model && !disc.models.some((m) => launchIds(m).includes(model))) {
    const known = disc.models.map((m) => m.modelId);
    throw new UsageError(`unknown model "${model}" for ${agent} (known: ${known.slice(0, 12).join(', ')}${known.length > 12 ? ', …' : ''})`);
  }
  const pin: Preference = { agent, ...(model ? { model } : {}) };
  updateConfigFile((raw) => setPin(raw, tier, pin));
  if (json) show(readConfig(io));
  else io.out([`wrote ${configPath()}`, `${tier} → ${prefLabel(pin)}`].join('\n'));
  return 0;
}

// --- ban ------------------------------------------------------------------------------------

async function banCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const { values, positionals } = parsePositionals(args, { json: { type: 'boolean' } });
  const config = readConfig(io);
  const env = await gatherEnvironment(config, deps);
  const entries = [...new Set(positionals.map((e) => e.trim().toLowerCase()))];
  const next = [...config.banModels];
  if (entries.length > 0) {
    const matches = banMatches(entries, env);
    // An agent id is refused unless it is also a model family (grok); check them all before saying anything.
    const agent = agentNotFamily(entries, matches);
    if (agent) throw new UsageError(`"${agent}" is an agent; to stop using it run: orcacompass agents disable ${agent}`);
    for (const entry of entries) {
      if (AGENT_IDS.includes(entry)) {
        io.err(`note: "${entry}" bans the ${entry} model family; to stop using the ${agentName(entry)} agent run: orcacompass agents disable ${entry}`);
      }
      if (matches[entry].length === 0) io.err(`warning: "${entry}" matches no model discovered right now; saved anyway`);
      if (!next.includes(entry)) next.push(entry);
    }
    writeBans(next);
  }
  showBans(next, env, values.json === true, entries.length > 0, io);
  return 0;
}

async function unbanCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const { values, positionals } = parsePositionals(args, { json: { type: 'boolean' } });
  if (positionals.length === 0) throw new UsageError('use "unban <model-or-family>..."');
  const entries = positionals.map((e) => e.trim().toLowerCase());
  const config = readConfig(io);
  for (const entry of entries) if (!config.banModels.includes(entry)) io.err(`warning: "${entry}" was not banned`);
  const next = config.banModels.filter((b) => !entries.includes(b));
  writeBans(next);
  showBans(next, await gatherEnvironment(config, deps), values.json === true, true, io);
  return 0;
}

const agentName = (id: AgentId): string => (id === 'grok' ? 'Grok Build' : id);

function writeBans(banModels: string[]): void {
  updateConfigFile((raw) => setBans(raw, banModels));
}

function showBans(banModels: string[], env: Environment, json: boolean, wrote: boolean, io: IO): void {
  const matches = banMatches(banModels, env);
  if (json) {
    io.out(JSON.stringify({ configPath: configPath(), banModels, matches }, null, 2));
    return;
  }
  const lines = wrote ? [`wrote ${configPath()}`] : [];
  if (banModels.length === 0) lines.push('banned by you: none');
  else {
    lines.push('banned by you:');
    for (const entry of banModels) {
      const found = matches[entry].map((m) => `${m.agent} ${m.model}`);
      lines.push(`  ${entry}  ${found.length ? found.join(', ') : '(matches nothing discovered right now)'}`);
    }
  }
  io.out(lines.join('\n'));
}

// --- refresh --------------------------------------------------------------------------------

async function refreshCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, { json: { type: 'boolean' } });
  const config = readConfig(io);
  startInlineUpdate(io, config, deps);
  const { table, saveError } = await loadPlacements(config, { ...deps, refresh: true });
  const c = table.sources.evidence;
  const at = (t: number) => new Date(t).toISOString();
  if (c.source !== 'network') io.err(`could not reach the OrcaCompass repository; still using the ${c.source} from ${at(c.fetchedAt)}`);
  if (saveError !== undefined) io.err(`placements: could not be saved: ${saveError}`);
  const models = table.agents.reduce((n, a) => n + a.models.length, 0);
  const placements = { builtAt: table.builtAt, models, agents: table.agents.length };
  if (v.json) {
    io.out(JSON.stringify({ evidence: c, placements }, null, 2));
  } else {
    io.out([
      `evidence: ${c.source}, ${c.models} models (snapshot of ${c.generatedAt})`,
      `placements: ${models} models across ${table.agents.length} agents (built now)`,
    ].join('\n'));
  }
  return 0;
}

// --- tiers ----------------------------------------------------------------------------------

/** Plain words for why the table was rebuilt on this call. */
const REBUILT_WORDS: Record<Staleness | 'refresh', string> = {
  missing: 'no table yet',
  invalid: 'table unreadable',
  version: 'older version',
  expired: 'table expired',
  config: 'config changed',
  'agent-appeared': 'new agent on PATH',
  refresh: 'refresh asked',
  evidence: 'evidence changed',
};

function placementsView(g: Pick<Gathered, 'table' | 'rebuilt' | 'saveError'>, now: number) {
  const { table } = g;
  return {
    builtAt: table.builtAt,
    age: Math.max(0, now - table.builtAt),
    version: table.version,
    rebuilt: g.rebuilt ?? null,
    saveError: g.saveError ?? null,
  };
}

function placementsLines(p: ReturnType<typeof placementsView>, now: number): string[] {
  const built = p.rebuilt ? `built now: ${REBUILT_WORDS[p.rebuilt]}` : `built ${duration(now - p.builtAt)} ago`;
  const lines = [`placements: ${built} (orcacompass ${p.version})`];
  if (p.saveError) lines.push(`placements: could not be saved: ${p.saveError}`);
  return lines;
}

function axisOption(raw: string | undefined): Axis | undefined {
  if (raw !== undefined && !AXES.includes(raw as Axis)) throw new UsageError(`unknown axis "${raw}" (expected ${AXES.join(', ')})`);
  return raw as Axis | undefined;
}

function axisText(axis: Axis, p: AxisProfile): string {
  return p.score === null || p.band === null ? `${axis} unranked (no evidence or estimate)` : `${axis} ${p.score.toFixed(1)} ${p.band[0].toUpperCase()} ${p.label}(${p.benchmarks})`;
}

/** Match provenance to the placement generation without another network request. */
function snapshotSources(table: PlacementTable, deps: MainDeps): SnapshotSource[] {
  const read = deps.readFile ?? readTextFile;
  const cached = parseSnapshot(read(join(deps.cacheDir ?? cacheDir(), 'evidence-snapshot.json')));
  if (cached?.generatedAt === table.sources.evidence.generatedAt) return cached.sources;
  const bundled = parseSnapshot(readFileSync(deps.bundled ?? BUNDLED_URL, 'utf8'));
  return bundled?.generatedAt === table.sources.evidence.generatedAt ? bundled.sources : [];
}

function rankingModels(table: PlacementTable, axis?: Axis) {
  const models = new Map<string, { id: string; class: Profile['class']; cost: Profile['cost']; hint: Profile['hint']; axes: Profile['axes']; agents: AgentId[]; family?: string }>();
  for (const agent of table.agents) for (const m of agent.models) {
    const existing = models.get(m.modelId);
    if (existing) {
      if (!existing.agents.includes(agent.agent)) existing.agents.push(agent.agent);
    } else models.set(m.modelId, { id: m.modelId, ...m.profile, agents: [agent.agent], family: modelFamily(m.modelId, m.meta) });
  }
  const score = (m: { axes: Profile['axes'] }) => axis ? m.axes[axis].score ?? -Infinity : AXES.reduce((n, a) => n + (m.axes[a].score ?? 0), 0);
  return [...models.values()].sort((a, b) =>
    (axis ? 0 : COST_TIERS.indexOf(b.cost?.tier as CostTier) - COST_TIERS.indexOf(a.cost?.tier as CostTier) || TIERS.indexOf(b.class!) - TIERS.indexOf(a.class!)) || score(b) - score(a) || a.id.localeCompare(b.id));
}

async function rankingCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, { axis: { type: 'string' }, json: { type: 'boolean' } });
  const axis = axisOption(v.axis);
  const config = readConfig(io);
  const { table } = await loadPlacements(config, deps);
  const models = rankingModels(table, axis);
  if (v.json) {
    io.out(JSON.stringify({ generatedAt: table.sources.evidence.generatedAt, sources: snapshotSources(table, deps), bands: table.bands, topBands: table.topBands ?? DEFAULT_TOP_BANDS,
      models: models.map(({ family, ...model }) => model) }, null, 2));
  } else {
    const axes = axis ? [axis] : AXES;
    io.out(models.map((m) => `${m.id}  ${costText(m.cost)}  evidence ${m.class ?? 'unranked'}  ${axes.map((a) => axisText(a, m.axes[a])).join('  ')}  agents: ${m.agents.join(', ')}${m.hint && m.cost?.source === m.hint.source ? `  hint: ${m.hint.source}${m.family ? ` ${m.family}` : ''} (${m.hint.tier})${m.hint.detail ? ` ${m.hint.detail}` : ''}` : ''}`).join('\n'));
  }
  return 0;
}

function costText(cost: Profile['cost']): string {
  return cost ? `${cost.tier} ${cost.blended === null ? 'no price' : `$${cost.blended.toFixed(2)}/M`} ${cost.source}` : 'unranked no price';
}

function tiersText(table: PlacementTable, view: ReturnType<typeof placementsView>, now: number, axis?: Axis): string[] {
  const lines = placementsLines(view, now);
  const rows = table.agents.flatMap((a) => a.models.map((m) => ({ agent: a.agent, model: m.modelId, profile: m.profile })));
  rows.sort((a, b) => a.agent.localeCompare(b.agent) || a.model.localeCompare(b.model));
  if (!axis) {
    const [standard, premium, xpremium] = table.builtWith.costBands;
    lines.push(`cost: economy < $${standard} ≤ standard < $${premium} ≤ premium < $${xpremium} ≤ xpremium (per million tokens, 3:1 blended)`);
    for (const tier of COST_TIERS) {
      lines.push(`${tier}:`);
      for (const r of rows.filter((r) => r.profile.cost?.tier === tier)) lines.push(`  ${r.agent} ${r.model}  ${costText(r.profile.cost)}  evidence ${r.profile.class ?? 'unranked'}  ${AXES.map((a) => axisText(a, r.profile.axes[a])).join('  ')}`);
    }
    const unranked = rows.filter((r) => r.profile.cost === null);
    lines.push(`unclassified: ${unranked.length}`);
    for (const r of unranked) lines.push(`  ${r.agent} ${r.model}  unranked (no cost tier)`);
    return lines;
  }
  for (const a of [axis]) {
    const [daily, advanced, frontier] = table.bands[a];
    lines.push(`${a}: light < ${daily} ≤ daily < ${advanced} ≤ advanced < ${frontier} ≤ frontier; the top need takes ${(table.topBands ?? DEFAULT_TOP_BANDS)[a]} or more`);
    for (const tier of TIERS) {
      lines.push(`${tier}:`);
      for (const r of rows.filter((r) => r.profile.axes[a].band === tier)) lines.push(`  ${r.agent} ${r.model}  ${axisText(a, r.profile.axes[a])}`);
    }
    const unranked = rows.filter((r) => r.profile.axes[a].band === null);
    lines.push(`unclassified: ${unranked.length}`);
    for (const r of unranked) lines.push(`  ${r.agent} ${r.model}  ${a} unranked`);
  }
  return lines;
}

async function tiersCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, { axis: { type: 'string' }, json: { type: 'boolean' } });
  const axis = axisOption(v.axis);
  const config = readConfig(io);
  const now = deps.now ?? Date.now();
  const loaded = await loadPlacements(config, { ...deps, now });
  const view = placementsView(loaded, now);
  io.out(v.json ? JSON.stringify({ ...loaded.table, age: view.age }, null, 2) : tiersText(loaded.table, view, now, axis).join('\n'));
  return 0;
}

// --- install --------------------------------------------------------------------------------

async function installCommand(command: 'install' | 'update' | 'uninstall', args: string[], io: IO, deps: MainDeps): Promise<number> {
  const v = parse(args, {
    global: { type: 'boolean', short: 'g' },
    local: { type: 'boolean', short: 'l' },
    yes: { type: 'boolean', short: 'y' },
    agent: { type: 'string', short: 'a', multiple: true },
    'skill-only': { type: 'boolean' },
    ...(command === 'update' ? { check: { type: 'boolean' }, json: { type: 'boolean' } } as const : {}),
  });
  if ('check' in v && v.check) {
    if (v.global || v.local || v.yes || v.agent || v['skill-only']) throw new UsageError('use "update --check" on its own, or with --json');
    return updateCheckCommand(v.json === true, io, deps);
  }
  if ('json' in v && v.json) throw new UsageError('--json goes with "update --check"');
  if (v.global && v.local) throw new UsageError('choose either --global or --local');
  // The installer asks which agents and where; without a terminal nobody can answer.
  if (!deps.terminal && !v.yes) {
    io.err(`orcacompass ${command} asks questions in a terminal, and this is not one. Run it in a terminal, or add --yes (with --global or --local and --agent <name> to choose).`);
    return 1;
  }
  const dir = updateDir(deps);
  const fx = deps.update?.automatic ?? autoEffects;
  return ({ install, update, uninstall })[command](
    { global: v.global, yes: v.yes, agents: v.agent, skillOnly: v['skill-only'] },
    { ...deps.install, log: io.out, withPackageLock: async work => {
      const held = installGroup(dir, fx.root, fx.consentHome, 'manual', process.env.ORCACOMPASS_INSTALL_HANDOVER, io.err)!;
      try { return await work(); } finally { releaseInstall(held); }
    }, afterGlobalRemoval: async () => {
      let resetMode = false;
      try { resetMode = disableAutomatic(dir, fx).resetMode; }
      catch (e) { io.err(`Warning: could not update preferences after uninstall: ${(e as Error).message}`); }
      try { await revokePackageReceipts(fx, deps.install?.run ?? runCommand); }
      catch (e) { io.err(`Warning: could not revoke other consent receipts: ${(e as Error).message}`); }
      return resetMode;
    } },
  );
}

// --- setup ----------------------------------------------------------------------------------

async function readSetupInput(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('Pipe a JSON patch to stdin or redirect a file.');
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

async function setupCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const flag = { type: 'boolean' } as const;
  const v = parse(args, { json: flag, skip: flag, complete: flag, summary: flag, yes: flag, preview: flag, apply: flag, stdin: flag });
  if ([v.skip, v.complete, v.summary, v.yes, v.preview, v.apply].filter(Boolean).length > 1) {
    throw new UsageError('choose one setup mode: --summary, --yes, --preview, --apply, --complete or --skip');
  }
  if (v.stdin && !v.preview && !v.apply) throw new UsageError('use --stdin with --preview or --apply');
  if (v.apply && !v.stdin) throw new UsageError('use setup --apply --stdin --json with a JSON patch');
  const compact = v.summary || v.yes || v.preview || v.apply;
  if (compact && !v.json) throw new UsageError('add --json to this setup command');
  if (v.skip) return skipSetup(v.json, io, deps);
  if (!v.json && !v.complete && !deps.terminal) {
    io.err([
      'orcacompass setup asks its questions in a terminal, and this is not one.',
      'Run orcacompass setup --summary --json to inspect settings or orcacompass setup --yes --json to accept defaults.',
      'For full discovery use orcacompass setup --json. Individual commands: orcacompass agents, orcacompass prefer, orcacompass ban.',
    ].join('\n'));
    return 1;
  }
  let patch: unknown = {};
  if (v.stdin) {
    const input = await (deps.stdin ?? readSetupInput)();
    try {
      patch = JSON.parse(input.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('Expected one valid JSON patch on stdin. Pipe a JSON object to setup.');
    }
  }
  if (v.complete && !existsSync(configPath())) updateConfigFile(() => {});
  const config = readConfig(io);
  const { env, ledgerError } = await gather(config, deps, { readOnly: true });
  if (compact) {
    const draft = setupDraft(config, patch, env);
    if (v.yes || v.apply) saveSetup(config, draft, env);
    const result = v.preview ? setupPreview(env, draft, ledgerError) : setupSnapshot(env, draft, ledgerError).summary;
    const notice = (v.yes || v.apply) && updateNotice(config, deps, true);
    io.out(JSON.stringify({ ...result, ...(notice ? { update: notice } : {}) }));
    return 0;
  }
  if (v.json) {
    const notice = updateNotice(config, deps, true);
    io.out(JSON.stringify({ ...setupInfo(env, config), ...(notice ? { update: notice } : {}) }, null, 2));
    return 0;
  }
  if (v.complete) {
    const notice = updateNotice(config, deps, true);
    io.out(`Setup complete. Config: ${configPath()}`);
    noticeText(notice, io);
    return 0;
  }
  const code = await setupWizard(deps.terminal!, env, config, ledgerError);
  // A cancelled setup shows no notice and leaves it for the next command.
  if (code === 0) noticeText(updateNotice(config, deps, true), io);
  return code;
}

/** The user declined setup: create an empty config file, if there is none, so setup is not offered again. */
async function skipSetup(json: boolean | undefined, io: IO, deps: MainDeps): Promise<number> {
  if (!existsSync(configPath())) updateConfigFile(() => {});
  const config = readConfig(io);
  const { env } = await gather(config, deps, { readOnly: true });
  const used = env.discoveries.filter((d) => !agentSkipReason(d, env, config)).map((d) => d.agent);
  const orca = env.orcaAgents?.known ? 'they follow the agents enabled in Orca' : "Orca's agent switches could not be read";
  const notice = updateNotice(config, deps, true);
  if (json) {
    io.out(JSON.stringify({ configPath: configPath(), agentsUsed: used, orcaAgents: env.orcaAgents ?? null, ...(notice ? { update: notice } : {}) }, null, 2));
  } else {
    io.out(`Setup skipped; defaults kept in ${configPath()}.
Agents used now: ${used.join(', ') || 'none'} (${orca}).`);
    noticeText(notice, io);
  }
  return 0;
}

// --- formatting -----------------------------------------------------------------------------

function duration(ms: number): string {
  if (ms <= 0) return '0m';
  const days = Math.floor(ms / 86_400_000);
  if (days >= 1) return `${days}d`;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return `${hours}h`;
  return `${Math.floor(ms / 60_000)}m`;
}

// --- update check ---------------------------------------------------------------------------

/** This file, compiled: what the background check runs with Node. */
const CLI_PATH = fileURLToPath(import.meta.url);

const updateEnv = (deps: MainDeps): NodeJS.ProcessEnv => deps.update?.env ?? process.env;
const updateClock = (deps: MainDeps): (() => number) => deps.update?.clock ?? (() => deps.now ?? Date.now());
/** Resolved once, here: the background process gets this exact folder and never resolves it again. */
const updateDir = (deps: MainDeps): string => resolve(deps.cacheDir ?? cacheDir());
const currentVersion = (deps: MainDeps): string => deps.update?.version ?? VERSION;
const updateLock = (deps: MainDeps): Partial<LockOptions> => (deps.update?.alive ? { alive: deps.update.alive } : {});

/**
 * Starts a due `notify` lookup in parallel with a command that already spends time talking to Orca or
 * fetching metadata, so checks complete even in agent shells that kill detached children on exit.
 */
function startInlineUpdate(io: IO, config: Config, deps: MainDeps): void {
  try {
    const mode = effectiveMode(config.update, updateEnv(deps)).mode;
    const check = startInlineCheck(mode, config.update.checkIntervalHours, {
      dir: updateDir(deps),
      now: updateClock(deps),
      run: deps.update?.run ?? updateEffects.run,
      lock: updateLock(deps),
    });
    if (check) inlineChecks.set(io, check);
  } catch {
    // Nothing about the update check may reach the command.
  }
}

/**
 * Runs after a command's output: records an in-process lookup that already finished, or starts the
 * background check when one is due. Never fails the command or changes its exit code; a config that cannot
 * be read means no check.
 */
function afterCommand(io: IO, deps: MainDeps): void {
  const inline = inlineChecks.get(io);
  inlineChecks.delete(io);
  try {
    if (inline && inline.finish(true) !== 'aborted') return;
    const settings = (configsRead.get(io) ?? loadConfig()).update;
    const mode = effectiveMode(settings, updateEnv(deps)).mode;
    const fx = deps.update?.automatic ?? autoEffects;
    const granted = mode === 'auto' && consented(updateDir(deps), fx);
    const auto = granted && !networkPolicy(updateEnv(deps), fx.registry);
    scheduleCheck(mode, settings.checkIntervalHours, {
      dir: updateDir(deps),
      runningVersion: granted ? diskVersion(fx) : undefined,
      // An automatic update that was interrupted (a crash, a shutdown) is finished by the next background check.
      recovery: auto && existsSync(journalPath(fx)),
      now: updateClock(deps),
      spawn: (cmd, args, opts) => {
        const spawn = deps.update?.spawn ?? updateEffects.spawn;
        if (!auto) return spawn(cmd, args, opts);
        const env = childEnvironment(process.env);
        // The worker changes cwd. A relative profile location still identifies the caller's profile.
        for (const key of ['ORCACOMPASS_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) {
          if (env[key] && !isAbsolute(env[key])) env[key] = resolve(env[key]);
        }
        return spawn(cmd, args, { ...opts, env, inheritEnv: false });
      },
      command: [process.execPath, CLI_PATH, BACKGROUND_COMMAND, ...(auto ? ['--automatic', ...callerConfigArgs(updateEnv(deps))] : [])],
    });
  } catch {
    // Nothing about the update check may reach the command.
  }
}

/**
 * The notice for this command's output. With `claim`, it is recorded as shown in the same step, and a notice
 * that cannot be recorded is not returned; without, nothing is written (a dry run). Never throws.
 */
function updateNotice(config: Config, deps: MainDeps, claim: boolean, stamp?: string): UpdateNotice | undefined {
  try {
    const { mode } = effectiveMode(config.update, updateEnv(deps));
    if (mode === 'off') return undefined;
    const dir = updateDir(deps);
    const clock = updateClock(deps);
    const fx = deps.update?.automatic ?? autoEffects;
    const reason = mode === 'auto' ? networkPolicy(updateEnv(deps), fx.registry) ?? layoutReason(fx.root) : undefined;
    const current = currentVersion(deps);
    const observe = mode === 'auto' && consented(dir, fx);
    const installed = observe ? diskVersion(fx) : undefined;
    const repair = (event: AutoResult) => repairAdvice(fx, event);
    return claim ? claimNotice(dir, current, clock, reason, stamp, installed, repair)
      : pendingNotice(observedVersion(readUpdateState(dir), installed), current, clock(), reason, stamp, repair);
  } catch {
    return undefined;
  }
}

/** Text output gets the notice on stderr, after the command's own output. */
function noticeText(notice: UpdateNotice | undefined, io: IO): void {
  if (notice) io.err(noticeLine(notice));
}

/** A stored error in status text: its first line, short. */
const errorLine = (message: string): string => {
  const line = message.split(/\r?\n/, 1)[0]!.trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
};

function updateStatus(config: Config, deps: MainDeps) {
  const mode = effectiveMode(config.update, updateEnv(deps));
  const current = currentVersion(deps);
  const fx = deps.update?.automatic ?? autoEffects;
  const on = mode.mode === 'auto' && consented(updateDir(deps), fx);
  const state = observedVersion(readUpdateState(updateDir(deps)), on ? diskVersion(fx) : undefined);
  const latest = availableUpdate(state, current);
  const a = state.automatic;
  const checked = a?.root === fx.root;
  const reason = networkPolicy(updateEnv(deps), fx.registry) ?? layoutReason(fx.root) ?? (checked ? a?.eligibilityReason : undefined);
  const availableReason = mode.mode === 'auto' ? reason ?? (a?.candidate === latest ? a?.reason : undefined) : undefined;
  const last = a?.lastResult;
  const rollback = mode.mode !== 'off' && last?.stage === 'rollback';
  const advice = rollback ? repairAdvice(fx, last) : undefined;
  const event = mode.mode === 'off' ? undefined : pendingNotice(state, current, updateClock(deps)(), availableReason, undefined,
    e => rollback && e.operation === last.operation ? advice : repairAdvice(fx, e));
  const consentReason = mode.mode === 'auto' && !on ? 'Consent is required for this installation. Run orcacompass auto-update enable.' : null;
  const automatic = {
    on,
    eligible: reason ? false : checked ? a?.eligible ?? null : null,
    eligibilityReason: reason ?? (checked ? null : 'Eligibility has not been checked'),
    highestInstalled: a?.highest ?? null, pausedAt: a?.pausedAt ?? null,
    candidate: a?.candidate ?? null, phase: a?.phase ?? 'idle', reason: consentReason ?? a?.reason ?? null,
    ...(a?.recoveryError && { recoveryError: a.recoveryError }),
    lastResult: rollback ? { ...last, repair: advice ?? 'npm install -g orcacompass@latest' } : last ?? null, nextAttemptAt: a?.failures?.[a.candidate ?? 'lookup']?.next || null,
  };
  return {
    automatic,
    mode: mode.mode,
    source: mode.source,
    ...(mode.variable ? { variable: mode.variable } : {}),
    checkIntervalHours: config.update.checkIntervalHours,
    current,
    latest: state.latest ?? null,
    available: latest !== undefined,
    // Advice only when updates are on: with them off, the facts stay and the orchestrator says nothing.
    ...(availableReason && latest && mode.mode !== 'off' ? { reason: availableReason } : {}),
    ...(event ? { kind: event.kind, message: event.message, command: event.command } :
      latest && !a?.pausedAt && mode.mode !== 'off' ? { kind: 'available', message: noticeMessage(current, latest) + (availableReason ? ' ' + availableReason : ''), command: UPDATE_COMMANDS } : { kind: undefined, message: undefined, command: undefined }),
    lastCheckAt: state.lastCheckAt ?? null,
    lastAttemptAt: state.lastAttemptAt ?? null,
    lastError: state.lastError ? { at: state.lastError.at, message: state.lastError.message } : null,
    notified: state.notified ?? [],
  };
}

function modeText(m: { mode: UpdateMode; source: string; variable?: string }): string {
  return `${m.mode} (${m.variable ? `${m.variable} is set` : m.source === 'default' ? 'default' : 'config'})`;
}

function updateStatusLine(u: ReturnType<typeof updateStatus>, now: number): string {
  const checked = u.lastCheckAt !== null ? `checked ${duration(now - u.lastCheckAt)} ago` : 'not checked yet';
  const failed = u.lastError && (u.lastCheckAt === null || u.lastError.at > u.lastCheckAt) ? `; last check failed: ${errorLine(u.lastError.message)}` : '';
  const found = u.available && u.command ? `${u.latest} is available, run ${u.command.global} (or ${u.command.project} in a project)`
    : u.available ? `${u.latest} is available`
    : u.latest ? `up to date (latest ${u.latest})` : 'no release known';
  const automatic = u.mode === 'auto' ? `; ${u.automatic.reason ?? u.automatic.eligibilityReason ?? u.automatic.phase}` : '';
  const event = u.kind === 'failed' && u.command && !u.available ? `; ${u.message} Run ${UPDATE_COMMANDS.global} (or ${UPDATE_COMMANDS.project} in a project)` :
    u.kind === 'failed' || u.kind === 'installed' ? `; ${u.message}` : '';
  return `update: ${modeText(u)}; ${u.current} installed, ${found}; ${checked}${failed}${automatic}${event}`;
}

/**
 * `update --check`: asks npm now, whatever the interval, and records the answer like any check. A lookup
 * already running is waited for, up to the lookup's own limit. Installs nothing.
 */
async function updateCheckCommand(json: boolean, io: IO, deps: MainDeps): Promise<number> {
  const current = currentVersion(deps);
  const result = await checkNow(updateDir(deps), deps.update?.run ?? updateEffects.run, updateClock(deps), updateLock(deps));
  if (result === 'busy') {
    io.err('error: another update check is still running; try again in a minute');
    return 1;
  }
  if ('state' in result) {
    // Not another check: the state file itself. Waiting a minute would not help, so say what was refused.
    io.err(`error: cannot record the check, so npm was not asked: ${result.error}`);
    return 1;
  }
  if (!result.ok) {
    io.err(`error: cannot look up the latest release: ${result.error}`);
    return 1;
  }
  const latest = result.latest ? availableUpdate({ latest: result.latest }, current) : undefined;
  if (json) {
    io.out(JSON.stringify({
      current, latest: result.latest, available: latest !== undefined, checkedAt: result.at,
      ...(latest ? { message: noticeMessage(current, latest), command: UPDATE_COMMANDS } : {}),
    }, null, 2));
  } else if (latest) {
    io.out([noticeMessage(current, latest), `To update, run: ${UPDATE_COMMANDS.global} (Skill installed for your user)`, `or, from the project root: ${UPDATE_COMMANDS.project} (Skill installed in a project)`].join('\n'));
  } else {
    io.out(result.latest ? `OrcaCompass ${current} is up to date (latest release: ${result.latest}).` : `OrcaCompass ${current}: npm's latest tag points at no stable release.`);
  }
  return 0;
}

const MODE_WORDS: Record<UpdateMode, string> = {
  notify: 'look for a new release about once a day and tell you through your orchestrator (default)',
  auto: 'install eligible releases after explicit consent with orcacompass auto-update enable',
  off: 'never look for new releases and never tell you',
};

function discardFailedNotices(dir: string): void {
  const prior = readUpdateState(dir).automatic;
  if (prior?.pausedAt || prior?.pending?.some(e => e.kind === 'failed')) {
    transact(dir, s => ({ next: { ...s, automatic: { ...s.automatic, pausedAt: undefined, pauseNotice: undefined,
      reason: s.automatic?.pausedAt ? undefined : s.automatic?.reason, pending: s.automatic?.pending?.filter(e => e.kind !== 'failed') } }, result: true }), 2_000);
  }
}

function disableAutomatic(dir: string, fx: AutoEffects): { mode: UpdateMode; resetMode: boolean } {
  consent(dir, false, fx);
  discardFailedNotices(dir);
  const mode = loadConfig().update.mode;
  if (mode !== 'auto') return { mode, resetMode: false };
  updateConfigFile(raw => {
    const section = raw.update as {mode?: unknown} | undefined;
    if (section?.mode === 'auto') setUpdateMode(raw, 'notify');
  });
  return { mode: loadConfig().update.mode, resetMode: true };
}

async function autoUpdateCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const { values, positionals } = parsePositionals(args, { json: { type: 'boolean' }, 'accept-risk': { type: 'boolean' }, yes: { type: 'boolean' } });
  const action = positionals[0];
  if (positionals.length > 1 || (action && action !== 'enable' && action !== 'disable') || ((values['accept-risk'] || values.yes) && action !== 'enable'))
    throw new UsageError('use auto-update [enable|disable]');
  const dir = updateDir(deps), fx = deps.update?.automatic ?? autoEffects;
  if (action === 'disable') {
    const { mode } = disableAutomatic(dir, fx);
    io.out(values.json ? JSON.stringify({ on: false, mode }) : 'Automatic updates are off.');
    return 0;
  }
  let settings = readConfig(io).update;
  const minReleaseAgeHours = settings.minReleaseAgeHours;
  const warning = updateWarning(minReleaseAgeHours);
  if (action === 'enable') io.err(warning);
  const policy = networkPolicy(updateEnv(deps), fx.registry);
  const app = policy ? { eligible: false as const, reason: policy } : await installation(dir, fx, callerConfigArgs(updateEnv(deps)));
  if (action === 'enable') {
    if (!app.eligible) throw new Error(app.reason);
    if (deps.terminal) {
      const rl = createInterface(deps.terminal);
      try {
        deps.terminal.output.write('Enable automatic updates? [y/N] ');
        const answer = await rl[Symbol.asyncIterator]().next();
        if (answer.done || !/^(y|yes)$/i.test(answer.value.trim())) throw new Error('Automatic updates were not enabled');
      } finally { rl.close(); }
    } else if (!values['accept-risk']) throw new Error('Without a terminal, enabling automatic updates requires --accept-risk');
    // An explicit enable also acknowledges the current version after a deliberate downgrade.
    // Do not grant consent if that acknowledgment could not be saved.
    const reset = transact(dir, s => ({ next: { ...s, automatic: { ...s.automatic, highest: diskVersion(fx),
      pausedAt: undefined, pauseNotice: undefined, reason: undefined } }, result: true }), 2_000);
    if (!reset.ok) throw new Error('Could not save automatic update state');
    consent(dir, true, fx);
    try { updateConfigFile(raw => setUpdateMode(raw, 'auto')); }
    catch (e) { consent(dir, false, fx); throw e; }
    settings = readConfig(io).update;
  }
  transact(dir, s => ({ next: { ...s, automatic: { ...s.automatic, root: fx.root, eligible: app.eligible,
    eligibilityReason: app.eligible ? undefined : app.reason } }, result: true }));
  const mode = effectiveMode(settings, updateEnv(deps));
  const on = mode.mode === 'auto' && consented(dir, fx);
  const reason = app.eligible ? null : app.reason;
  io.out(values.json ? JSON.stringify({ on, mode: mode.mode, variable: mode.variable, configured: settings.mode, eligible: app.eligible, reason, minReleaseAgeHours, warning }) :
    `Automatic updates are ${on ? 'on' : 'off'}. ${app.eligible ? 'This installation is eligible.' : reason}${mode.variable ? ' (' + mode.variable + ' is set)' : ''}`);
  return 0;
}

/** `no-quota [on|off]`: the opt-in for an agent Orca reports no quota for. Without an argument it shows the state. */
async function noQuotaCommand(args: string[], io: IO): Promise<number> {
  const { values, positionals } = parsePositionals(args, { json: { type: 'boolean' } });
  const json = values.json === true;
  if (positionals.length > 1) throw new UsageError('use "no-quota [on|off]"');
  const wanted = positionals[0]?.toLowerCase();
  if (wanted !== undefined && wanted !== 'on' && wanted !== 'off') throw new UsageError(`unknown no-quota setting "${positionals[0]}" (expected on or off)`);
  if (wanted !== undefined) {
    readConfig(io);
    updateConfigFile((raw) => setAllowNoQuotaAgents(raw, wanted === 'on'));
    if (!json) io.out(`wrote ${configPath()}`);
    if (!json && wanted === 'on') io.out('Antigravity accounts Orca reports no quota for may be billed per use: OrcaCompass runs one only when you name it, with a warning, and never on its own. If the user has not agreed to possible charges, check with them first.');
  }
  const on = readConfig(io).allowNoQuotaAgents;
  if (json) io.out(JSON.stringify({ configPath: configPath(), allowNoQuotaAgents: on }, null, 2));
  else io.out(noQuotaLine(on));
  return 0;
}

const noQuotaLine = (on: boolean): string =>
  on ? 'no-quota: on (turn off: orcacompass no-quota off)' : 'no-quota: off (default; turn on: orcacompass no-quota on)';

async function updateModeCommand(args: string[], io: IO, deps: MainDeps): Promise<number> {
  const { values, positionals } = parsePositionals(args, { json: { type: 'boolean' } });
  const json = values.json === true;
  if (positionals.length > 1) throw new UsageError('use "update-mode [notify|off]"');
  const wanted = positionals[0]?.toLowerCase();
  if (wanted !== undefined) {
    if (wanted === 'auto') throw new Error('use orcacompass auto-update enable to review the warning and confirm');
    if (!UPDATE_MODES.includes(wanted as UpdateMode)) throw new UsageError(`unknown update mode "${positionals[0]}" (expected notify or off)`);
    readConfig(io);
    updateConfigFile((raw) => setUpdateMode(raw, wanted as UpdateMode));
    consent(updateDir(deps), false, deps.update?.automatic ?? autoEffects);
    discardFailedNotices(updateDir(deps));
    if (!json) io.out(`wrote ${configPath()}`);
  }
  const config = readConfig(io);
  const mode = effectiveMode(config.update, updateEnv(deps));
  if (json) {
    io.out(JSON.stringify({
      configPath: configPath(), mode: mode.mode, source: mode.source, ...(mode.variable ? { variable: mode.variable } : {}),
      configured: config.update.mode, modes: MODE_WORDS,
    }, null, 2));
    return 0;
  }
  const lines = [`update mode: ${modeText(mode)}`];
  if (mode.source === 'environment') lines.push(`  the environment overrides the configured mode (${config.update.mode}) for this process`);
  for (const m of UPDATE_MODES) lines.push(`  ${m.padEnd(6)}  ${MODE_WORDS[m]}`);
  io.out(lines.join('\n'));
  return 0;
}

/**
 * The detached process: `__update-check --cache-dir <absolute folder> --attempt <id> --seq <n>`. It uses that
 * folder as it is and exits 1, creating nothing, when it is not an absolute path to an existing folder. Prints
 * nothing; its output goes nowhere.
 */
async function backgroundCommand(args: string[], deps: MainDeps): Promise<number> {
  const v = parse(args, { automatic: { type: 'boolean' }, userconfig: { type: 'string' }, globalconfig: { type: 'string' }, 'cache-dir': { type: 'string' }, attempt: { type: 'string' }, seq: { type: 'string' } });
  const dir = v['cache-dir'];
  const seq = Number(v.seq);
  if (dir === undefined || !isAbsolute(dir) || v.attempt === undefined || !/^[0-9a-f]{1,64}$/.test(v.attempt) || !Number.isSafeInteger(seq) || seq < 1) return 1;
  try {
    if (!statSync(dir).isDirectory()) return 1;
  } catch {
    return 1;
  }
  const fx = deps.update?.automatic ?? autoEffects;
  const age = () => {
    const settings = loadConfig().update;
    return effectiveMode(settings, updateEnv(deps)).mode === 'auto' && !networkPolicy(updateEnv(deps), fx.registry) && dir === updateDir(deps) && consented(dir, fx)
      ? settings.minReleaseAgeHours : undefined;
  };
  const configs = callerConfigArgs({ ...updateEnv(deps), ...(v.userconfig && { npm_config_userconfig: v.userconfig }),
    ...(v.globalconfig && { npm_config_globalconfig: v.globalconfig }) });
  const run: Runner = v.automatic ? async (_cmd, args) => ({
    code: 0, stderr: '', stdout: await fx.node([fx.npmCli(), ...args, ...configs], dir, 20_000),
  }) : deps.update?.run ?? updateEffects.run;
  const check = () => backgroundCheck(dir, { id: v.attempt!, seq }, run, updateClock(deps), updateLock(deps));
  if (v.automatic) {
    const { automaticUpdate } = await import('./automatic-update.js');
    await automaticUpdate(dir, currentVersion(deps), check, fx, updateClock(deps), age, configs);
  } else await check();
  return 0;
}

// --- entry ----------------------------------------------------------------------------------

// Only run when executed directly (also through npm's bin symlinks/shims), never on import. This stays at the
// end of the file: main() starts at once, and every module-level constant it reads must be initialized by then.
function isEntry(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export function armBackgroundDeadline(automatic: boolean, exit: (code: number) => void): void {
  setTimeout(() => exit(1), automatic ? 40 * 60_000 : BACKGROUND_DEADLINE_MS).unref();
}

if (isEntry()) {
  const io: IO = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) };
  const terminal = process.stdin.isTTY && process.stdout.isTTY
    ? { input: process.stdin, output: process.stdout, plain: process.env.TERM === 'dumb' } : undefined;
  // The background check ends itself after a fixed time, whatever it is waiting for, so its lookup lock is
  // never held by a live process for long. The automatic worker has a separate budget for idleness and rollback.
  if (process.argv[2] === BACKGROUND_COMMAND) armBackgroundDeadline(process.argv.includes('--automatic'), code => process.exit(code));
  void main(process.argv.slice(2), io, terminal ? { terminal } : {}).then((code) => {
    process.exitCode = code;
  });
}
