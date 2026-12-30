import { existsSync } from 'node:fs';
import { DEFAULT_CONFIG, isChosen } from './config.js';
import { configPath } from './paths.js';
import { modelFamily } from './placements/tiers.js';
import { quotaless, type CandidateQuota } from './routing/quota.js';
import { agentSkipReason, banEntry, banMatches, enabledInOrca, isPreferredRoute, launchIds, rejectionOf, route } from './routing/router.js';
import { TIERS, type AgentId, type Config, type Decision, type Effort, type Environment, type Preference, type Tier } from './types.js';

export interface AgentRow {
  agent: AgentId;
  installed: boolean;
  enabledInOrca: 'yes' | 'no' | 'unknown';
  orcaUsage: 'ok' | 'unavailable' | 'unknown';
  models: number;
  /** Chosen by the user's config (allowAgents/denyAgents). */
  chosen: boolean;
  /** Legacy setup selection: installed with models, not switched off in Orca, and chosen. */
  preselected: boolean;
  verdict: string;
}

export interface TierOption {
  agent: AgentId;
  /** The id to prefer: `orcacompass prefer <tier> <agent> <model>`. */
  model: string;
  blocked: boolean;
  /** The route's highest prospective usage (reported + reserved + this worker's buffer) across its quotas; null when unknown. */
  usagePercent: number | null;
  reason: string;
  /** Set on the pick when benchmark data is missing on a needed axis, so task coverage could not be verified. */
  note?: string;
}

export interface TierChoice {
  pick: { agent: AgentId; model: string; effort: Effort | null } | null;
  preferred: Preference | null;
  /** The pick first, then the alternatives, best first. */
  options: TierOption[];
  warnings: string[];
}

export interface FamilyRow {
  family: string;
  models: { agent: AgentId; model: string }[];
  banned: boolean;
}

function agentRows(env: Environment, config: Config): AgentRow[] {
  return env.discoveries.map((d) => {
    const reason = agentSkipReason(d, env, config);
    const orca = enabledInOrca(env.orcaAgents, d.agent);
    const chosen = isChosen(d.agent, config);
    return {
      agent: d.agent,
      installed: d.installed,
      enabledInOrca: orca,
      orcaUsage: env.usage[d.agent]?.status ?? 'unknown',
      models: d.models.length,
      chosen,
      preselected: d.installed && d.models.length > 0 && orca !== 'no' && chosen,
      verdict: reason === undefined ? 'used' : `not used: ${reason}`,
    };
  });
}

/** The discovered base id behind a launched model id (Cursor's `claude-opus-5-5-high` is `claude-opus-5-5`). */
function baseModel(env: Environment, agent: AgentId, launched: string): string {
  const d = env.discoveries.find((x) => x.agent === agent);
  return d?.models.find((m) => launchIds(m).includes(launched))?.modelId ?? launched;
}

const usageOf = (quota: CandidateQuota | null | undefined): number | null => (quota?.prospective == null ? null : Math.round(quota.prospective));

function tierChoice(tier: Tier, env: Environment, config: Config): TierChoice {
  const d = route({ tier }, env, config);
  // Cheaper covering picks belong here; structural upgrades still belong to another tier, unless the tier's
  // own preference names the route.
  const own = !d.upgraded || isPreferredRoute(d, config.pins[tier], env);
  return {
    pick: own && d.route ? d.route : null,
    preferred: config.pins[tier] ?? null,
    options: own ? routeOptions(d, env) : [],
    warnings: own ? d.warnings : [],
  };
}

function routeOptions(d: Decision, env: Environment) {
  const options: TierOption[] = [];
  if (d.route) {
    const prefix = `${d.route.agent} ${d.route.model}: `;
    const reason = d.reasons[0] ?? '';
    options.push({
      agent: d.route.agent, model: baseModel(env, d.route.agent, d.route.model), blocked: false, usagePercent: usageOf(d.quota),
      reason: reason.startsWith(prefix) ? reason.slice(prefix.length) : reason,
      ...(d.coverageNote ? { note: d.coverageNote } : {}),
    });
  }
  for (const a of d.alternatives) {
    options.push({ agent: a.agent, model: baseModel(env, a.agent, a.model), blocked: a.blocked, usagePercent: usageOf(a.quota), reason: a.reason });
  }
  return options;
}

export function familyRows(env: Environment, config: Config, selectedOnly = false): FamilyRow[] {
  const byFamily = new Map<string, { agent: AgentId; model: string }[]>();
  for (const d of env.discoveries) {
    if (selectedOnly && !isChosen(d.agent, config)) continue;
    for (const m of d.models) {
      const family = selectedOnly ? modelFamily(m.modelId, m.meta) : m.meta?.family;
      if (!family) continue;
      const models = byFamily.get(family) ?? [];
      if (!models.some((x) => x.agent === d.agent && x.model === m.modelId)) models.push({ agent: d.agent, model: m.modelId });
      byFamily.set(family, models);
    }
  }
  const newestFirst = (a: { model: string }, b: { model: string }) => b.model.localeCompare(a.model, 'en', { numeric: true });
  return [...byFamily.keys()].sort().map((family) => ({
    family, models: byFamily.get(family)!.sort(newestFirst), banned: config.banModels.includes(family),
  }));
}

/** `orcacompass setup --json`: everything an orchestrator needs to ask the setup questions in chat. */
export function setupInfo(env: Environment, config: Config) {
  return {
    configPath: configPath(),
    configExists: existsSync(configPath()),
    orcaAgents: env.orcaAgents ?? null,
    config: {
      allowAgents: config.allowAgents ?? null,
      denyAgents: config.denyAgents,
      pins: config.pins,
      preferRiskLimit: config.preferRiskLimit,
      banModels: config.banModels,
    },
    defaultPreferRiskLimit: DEFAULT_CONFIG.preferRiskLimit,
    agents: agentRows(env, config),
    tiers: Object.fromEntries(TIERS.map((t) => [t, tierChoice(t, env, config)])) as Record<Tier, TierChoice>,
    families: familyRows(env, config),
  };
}

const names: Record<string, string> = {
  claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build', cursor: 'Cursor', antigravity: 'Antigravity', opencode: 'OpenCode', muse: 'Muse',
};

export const displayName = (agent: string) => names[agent] ?? agent;

// Try each provider in isolation. The main route's short list of alternatives can omit
// usable providers, and an explicit --agent would bypass the no-quota gate.
function setupAgents(env: Environment, config: Config) {
  return env.discoveries.map((d) => {
    const chosen = isChosen(d.agent, config);
    const enabled = chosen ? config : { ...config, allowAgents: undefined, denyAgents: [] };
    let reason = d.installed ? agentSkipReason(d, env, enabled) : 'not installed';
    const models = d.models.filter((m) => !(m.noZdr && config.excludeNoZdr) && !banEntry(m, config.banModels) && !rejectionOf(m, env.rejections));
    if (!reason && quotaless(env.usage[d.agent], config)) reason = 'no quota data, explicit request required';
    if (!reason && !models.length) reason = 'all models blocked or excluded';
    if (!reason) {
      const single = { ...env, discoveries: [d] };
      let decision: Decision | undefined;
      for (const tier of TIERS) {
        decision = route({ tier }, single, enabled);
        if (decision.route) break;
      }
      if (!decision?.route) {
        const exhausted = decision?.alternatives.length && decision.alternatives.every((a) => a.blocked);
        reason = exhausted ? 'quota exhausted' : decision?.reasons[0]?.split(':')[0] ?? 'no usable route';
      }
    }
    return { id: d.agent, models: models.length, chosen, reason };
  });
}

function example(tier: Tier, env: Environment, config: Config) {
  const d = route({ tier }, env, config);
  const preferred = config.pins[tier];
  // The automatic fallback can choose the very same model after a preference hits
  // its limit. Keep the router's skip warning but don't ask to repair a healthy pin.
  const skip = d.warnings.find((w) => w.startsWith('preferred ') && w.includes(' skipped:'));
  const skipped = !!preferred && (!!skip || !isPreferredRoute(d, preferred, env));
  const inactive = skipped && !/ skipped: (quota exhausted|.* would be .*% used with this worker)/.test(skip ?? '');
  const fallback = [
    ...(skipped ? ['favorite skipped'] : []),
    ...(d.upgraded || d.downgraded ? [`${d.upgraded ? 'upgraded' : 'downgraded'} to ${d.tier}`] : []),
    ...(d.route && config.lastResortAgents.includes(d.route.agent) ? ['last-resort agent'] : []),
  ];
  return {
    status: d.status, pick: d.route ?? null, effort: d.effort?.resolved ?? null, preferred: preferred ?? null, inactive,
    fallback, warnings: d.warnings, note: d.coverageNote,
    ...(!d.route ? { reason: d.reasons[0] } : {}),
    // Only expand model details for a requested tier or the full preview.
    get options() {
      return routeOptions(d, env).filter((o) => !o.blocked && !quotaless(env.usage[o.agent], config));
    },
  };
}

export function setupSnapshot(env: Environment, config: Config, ledgerError?: string) {
  const agents = setupAgents(env, config);
  const availableAgents = agents.filter((a) => a.chosen && !a.reason).map(({ id, models }) => ({ id, models }));
  const tiers = Object.fromEntries(TIERS.map((t) => [t, example(t, env, config)])) as Record<Tier, ReturnType<typeof example>>;
  const missing = TIERS.filter((t) => !tiers[t].pick);
  const warnings = new Set<string>();
  if (ledgerError) warnings.add('Reservation data could not be read reliably. Check orcacompass status and retry.');
  if (!env.orcaAgents?.known) warnings.add('Orca settings are unknown. Check which agents are enabled in Orca.');
  if (missing.length) {
    warnings.add(`No automatic route for ${missing.join(', ')}. Check agent sign-in, enable agents in Orca, review blocks or wait for quota to reset. Run orcacompass refresh to retry discovery.`);
    if (missing.length === TIERS.length) {
      if (!agents.some((a) => a.chosen)) warnings.add('No agents selected. Enable an agent in setup.');
      for (const a of agents) if (a.chosen && a.reason) warnings.add(`${displayName(a.id)} — ${a.reason}`);
    }
  }
  for (const t of TIERS) {
    const e = tiers[t];
    if (e.inactive) warnings.add(`${t} favorite inactive. Change or clear it in Favorite routes.`);
    if (e.reason) warnings.add(e.reason.split(': ')[0]);
    if (e.note) warnings.add(e.note);
    for (const w of e.warnings) warnings.add(w);
  }
  const matches = banMatches(config.banModels, env);
  for (const b of config.banModels) if (!matches[b].length) warnings.add(`"${b}" matches no model discovered right now. Kept anyway.`);
  const overrides = {
    ...(config.allowAgents ? { allowAgents: config.allowAgents } : {}),
    ...(config.denyAgents.length ? { denyAgents: config.denyAgents } : {}),
    ...(Object.keys(config.pins).length ? { pins: config.pins } : {}),
    ...(config.banModels.length ? { banModels: config.banModels } : {}),
    ...(config.preferRiskLimit !== DEFAULT_CONFIG.preferRiskLimit ? { preferRiskLimit: config.preferRiskLimit } : {}),
    ...(config.allowNoQuotaAgents ? { allowNoQuotaAgents: true } : {}),
  };
  const summary = {
    configured: existsSync(configPath()), configPath: configPath(), ready: missing.length < TIERS.length,
    availableAgents, unavailableTiers: missing,
    recommendation: { routing: 'automatic', agents: 'all_available' },
    ...(Object.keys(overrides).length ? { overrides } : {}), warnings: [...warnings],
  };
  return { summary, agents, tiers };
}

export function setupPreview(env: Environment, config: Config, ledgerError?: string) {
  const { summary, agents, tiers } = setupSnapshot(env, config, ledgerError);
  return { ...summary, agents, tiers, families: familyRows(env, config, true), defaultPreferRiskLimit: DEFAULT_CONFIG.preferRiskLimit };
}
