import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  applyAgentChoice, isChosen, loadConfig, setAgentChoice, setBans, setPin, setPreferRiskLimit, updateConfigFile, type Obj,
} from './config.js';
import { configPath } from './paths.js';
import { agentNotFamily, banEntry, banMatches, launchIds } from './routing/router.js';
import { AGENT_IDS, TIERS, type Config, type Environment, type Preference, type Tier } from './types.js';

export class SetupInputError extends Error {}

function fields(value: unknown, path: string, allowed: readonly string[]): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SetupInputError(`${path} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new SetupInputError(`unknown ${path} field "${key}" (expected ${allowed.join(', ')})`);
  }
  return value as Obj;
}

function id(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value || /[\s\p{Cc}]/u.test(value)) throw new SetupInputError(`${path} needs a non-empty ID without spaces`);
  return value;
}

function agentId(value: unknown): string {
  const agent = id(value, 'agent');
  if (!AGENT_IDS.includes(agent)) throw new SetupInputError(`unknown agent "${agent}" (expected ${AGENT_IDS.join(', ')})`);
  return agent;
}

function list(value: unknown, path: string, parse: (item: unknown) => string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length) throw new SetupInputError(`${path} must be a non-empty array`);
  return [...new Set(value.map(parse))];
}

function disjoint(a: string[], b: string[], action: string) {
  const both = a.find((item) => b.includes(item));
  if (both) throw new SetupInputError(`cannot ${action} "${both}" in the same patch`);
}

/** An echoed pin may already be inactive, but a patch cannot create a new conflict. */
function validatePin(pin: Preference, config: Config, env: Environment, existing?: Config) {
  if (!isChosen(pin.agent, config) && (!existing || isChosen(pin.agent, existing))) {
    throw new SetupInputError(`cannot prefer disabled agent ${pin.agent}. Enable it or clear the favorite.`);
  }
  if (!pin.model) return;
  const models = env.discoveries.find((d) => d.agent === pin.agent)?.models;
  const model = models?.find((m) => launchIds(m).includes(pin.model!));
  if (!existing && models?.length && !model) throw new SetupInputError(`unknown model "${pin.model}" for ${pin.agent}`);
  const blocked = (c: Config) => model ? !!banEntry(model, c.banModels) : c.banModels.includes(pin.model!);
  if (blocked(config) && !(existing && blocked(existing))) {
    throw new SetupInputError(`cannot prefer blocked model ${pin.model}. Unblock it or clear the favorite.`);
  }
}

/** One edit in the terminal, or the whole JSON patch. Existing inactive favorites are retained. */
export function setupDraft(base: Config, patch: unknown, env: Environment): Config {
  const p = fields(patch, 'patch', ['agents', 'pins', 'banModels', 'preferRiskLimit']);
  const next = { ...base, pins: { ...base.pins } };
  if (p.agents !== undefined) {
    const a = fields(p.agents, 'agents', ['only', 'enable', 'disable', 'reset']);
    if (a.reset !== undefined) {
      if (a.reset !== true || Object.keys(a).length !== 1) throw new SetupInputError('use agents.reset: true on its own');
      delete next.allowAgents;
      next.denyAgents = [];
    }
    const only = list(a.only, 'agents.only', agentId);
    const enable = list(a.enable, 'agents.enable', agentId);
    const disable = list(a.disable, 'agents.disable', agentId);
    if (only.length && (enable.length || disable.length)) throw new SetupInputError('agents.only cannot be combined with enable or disable');
    disjoint(enable, disable, 'enable and disable');
    if (only.length) Object.assign(next, applyAgentChoice(next, 'only', only));
    if (enable.length) Object.assign(next, applyAgentChoice(next, 'enable', enable));
    if (disable.length) Object.assign(next, applyAgentChoice(next, 'disable', disable));
  }
  if (p.banModels !== undefined) {
    const b = fields(p.banModels, 'banModels', ['add', 'remove']);
    const entry = (v: unknown) => id(v, 'banModels').toLowerCase();
    const add = list(b.add, 'banModels.add', entry);
    const remove = list(b.remove, 'banModels.remove', entry);
    disjoint(add, remove, 'add and remove');
    const agent = agentNotFamily(add, banMatches(add, env));
    if (agent) throw new SetupInputError(`"${agent}" is an agent. Use agents.disable instead.`);
    next.banModels = base.banModels.filter((e) => !remove.includes(e.toLowerCase()));
    for (const e of add) if (!next.banModels.includes(e)) next.banModels.push(e);
  }
  if (p.preferRiskLimit !== undefined) {
    const limit = p.preferRiskLimit;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) throw new SetupInputError('preferRiskLimit must be a non-negative number');
    next.preferRiskLimit = limit;
  }
  if (p.pins !== undefined) {
    for (const [key, value] of Object.entries(fields(p.pins, 'pins', TIERS))) {
      const tier = key as Tier;
      if (value === null) {
        delete next.pins[tier];
        continue;
      }
      const obj = fields(value, `pins.${key}`, ['agent', 'model']);
      const pin: Preference = { agent: agentId(obj.agent) };
      if (obj.model !== undefined) pin.model = id(obj.model, `pins.${key}.model`);
      validatePin(pin, next, env, isDeepStrictEqual(pin, base.pins[tier]) ? base : undefined);
      next.pins[tier] = pin;
    }
  }
  return next;
}

/** Check the combined edits again, since a later edit can invalidate a newly selected favorite. */
export function saveSetup(base: Config, next: Config, env: Environment): void {
  const changed = TIERS.filter((t) => !isDeepStrictEqual(base.pins[t], next.pins[t]));
  for (const t of changed) if (next.pins[t]) validatePin(next.pins[t], next, env);
  if (!isDeepStrictEqual(loadConfig(), base)) throw new Error('Settings changed during setup. Reopen setup to review them.');
  if (existsSync(configPath()) && isDeepStrictEqual(base, next)) return;
  updateConfigFile((raw) => {
    if (!isDeepStrictEqual(base.allowAgents, next.allowAgents) || !isDeepStrictEqual(base.denyAgents, next.denyAgents)) setAgentChoice(raw, next);
    for (const t of changed) setPin(raw, t, next.pins[t]);
    if (!isDeepStrictEqual(base.banModels, next.banModels)) setBans(raw, next.banModels);
    if (base.preferRiskLimit !== next.preferRiskLimit) setPreferRiskLimit(raw, next.preferRiskLimit);
  });
}
