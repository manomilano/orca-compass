import { DEFAULT_CONFIG, parsePercent } from './config.js';
import { displayName, familyRows, setupSnapshot } from './setup.js';
import { saveSetup, setupDraft, SetupInputError } from './setup-draft.js';
import { Canceled, openTerminal, type Terminal } from './setup-input.js';
import { TIERS, type Config, type Environment, type Preference } from './types.js';

export type { Terminal } from './setup-input.js';

const title = (s: string) => s[0].toUpperCase() + s.slice(1);
const favorite = (p?: Preference | null) => p ? [displayName(p.agent), p.model].filter(Boolean).join(' ') : 'Automatic';
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
type Snapshot = ReturnType<typeof setupSnapshot>;

export async function setupWizard(term: Terminal, env: Environment, config: Config, ledgerError?: string): Promise<number> {
  const { say, menu, ask, close } = openTerminal(term);
  let draft = config;
  const edit = (patch: unknown) => {
    draft = setupDraft(draft, patch, env);
  };
  const warn = (state: Snapshot) => {
    for (const w of state.summary.warnings) say(`  Warning: ${w}`);
  };
  const save = (state: Snapshot) => {
    saveSetup(config, draft, env);
    const { ready, availableAgents, unavailableTiers } = state.summary;
    const models = availableAgents.reduce((n, a) => n + a.models, 0);
    const status = !ready ? 'Settings saved. No usable route.' : unavailableTiers.length ? 'Settings saved. Partial coverage.' : 'OrcaCompass is ready.';
    say(`${status} ${availableAgents.map((a) => displayName(a.id)).join(', ') || 'No active agents'} · ${count(models, 'discovered model')}.`);
    say('Run orcacompass setup to change settings.');
    return 0;
  };

  async function agents({ agents }: Snapshot) {
    say('Agents — checked choices also apply when an agent becomes available.');
    const selected = agents.map((a) => a.chosen);
    const rows = agents.map((a) => `${displayName(a.id)}   ${a.reason ?? count(a.models, 'model')}`);
    const actions = draft.allowAgents || draft.denyAgents.length ? ['Reset to follow all agents'] : [];
    const result = await menu([...rows, ...actions, 'Back'], selected);
    if (result === rows.length + actions.length) return;
    if (result === rows.length) return edit({ agents: { reset: true } });
    const enable = agents.filter((a, i) => !a.chosen && selected[i]).map((a) => a.id);
    const disable = agents.filter((a, i) => a.chosen && !selected[i]).map((a) => a.id);
    edit({ agents: { ...(enable.length ? { enable } : {}), ...(disable.length ? { disable } : {}) } });
  }

  async function favorites({ tiers }: Snapshot) {
    say('Favorite routes');
    const rows = TIERS.map((t) => `${title(t).padEnd(12)} ${favorite(tiers[t].preferred)}${tiers[t].inactive ? ' (inactive)' : ''}`);
    const tier = TIERS[await menu([...rows, 'Back'])];
    if (!tier) return;
    const { options, preferred, warnings, note } = tiers[tier];
    say(`${title(tier)} — ${favorite(preferred)}`);
    for (const warning of warnings) say(`  Warning: ${warning}`);
    if (note) say(`  ${note}`);
    const choices = options.map((o) => `${favorite(o)}   ${o.usagePercent === null ? 'usage unknown' : o.usagePercent + '% projected'}`);
    const current = options.findIndex((o) => o.agent === preferred?.agent && o.model === preferred.model);
    const initial = preferred && current < 0 ? choices.length + 1 : current + 1;
    const i = await menu(['Automatic (clear favorite)', ...choices, 'Back'], undefined, initial);
    if (i > options.length) return;
    const o = options[i - 1];
    edit({ pins: { [tier]: o ? { agent: o.agent, model: o.model } : null } });
  }

  async function blocks() {
    say('Blocked models');
    const existing = draft.banModels;
    const families = familyRows(env, draft, true).filter((f) => !f.banned);
    const i = await menu([
      'Block a model ID or family',
      ...existing.map((e) => `Unblock ${e}`),
      ...families.map((f) => `Block ${f.family}   ${f.models.slice(0, 2).map((m) => m.model).join(', ')}`),
      'Back',
    ]);
    if (i === 0) {
      const id = await ask('Model ID or family (Enter to go back): ');
      if (id) edit({ banModels: { add: [id] } });
    } else if (i <= existing.length) edit({ banModels: { remove: [existing[i - 1]] } });
    else {
      const family = families[i - existing.length - 1];
      if (family) edit({ banModels: { add: [family.family] } });
    }
  }

  async function advanced() {
    say(`Favorite usage threshold (default ${DEFAULT_CONFIG.preferRiskLimit}%).`);
    say('Projected usage includes reservations and the next worker. At the limit on any quota,');
    say('routing falls back to automatic selection. The effective limit is capped at 100%.');
    const answer = await ask(`Percent [${draft.preferRiskLimit}%, Enter to go back]: `);
    if (!answer) return;
    const limit = parsePercent(answer);
    if (limit === undefined) throw new SetupInputError('Enter a non-negative percentage.');
    edit({ preferRiskLimit: limit });
  }

  function preview({ tiers }: Snapshot) {
    say('Preview routing');
    for (const tier of TIERS) {
      const { pick, effort, reason, note, fallback, warnings } = tiers[tier];
      const route = pick ? `${pick.agent} · ${pick.model} · ${effort ?? 'provider default'}` : `no route — ${reason}`;
      say(`  ${title(tier).padEnd(10)} ${route}${fallback.length ? ' (' + fallback.join(', ') + ')' : ''}`);
      if (note) say(`    ${note}`);
      for (const w of warnings) say(`    Warning: ${w}`);
    }
  }

  try {
    const initial = setupSnapshot(env, config, ledgerError);
    if (!initial.summary.configured) {
      say('OrcaCompass Setup\n');
      const active = initial.summary.availableAgents;
      for (const a of active) say(`  ${displayName(a.id).padEnd(18)} ${count(a.models, 'discovered model')}`);
      const unavailable = initial.agents.length - active.length;
      if (unavailable) say(`  ${count(unavailable, 'other agent')} unavailable`);
      say('\n  Routing           Automatic');
      say(`  Favorites         ${TIERS.filter((t) => config.pins[t]).map((t) => favorite(config.pins[t])).join(', ') || 'None'}`);
      say(`  Blocked models    ${config.banModels.join(', ') || 'None'}\n`);
      if (initial.summary.ready) say('OrcaCompass will balance usage across available subscriptions.');
      warn(initial);
      const choices = initial.summary.ready ? ['Use recommended settings', 'Customize settings', 'Cancel'] : ['Customize settings', 'Cancel'];
      const choice = choices[await menu(choices)];
      if (choice === 'Use recommended settings') return save(initial);
      if (choice === 'Cancel') throw new Canceled();
    }
    for (;;) {
      const state = setupSnapshot(env, draft, ledgerError);
      say('\nCustomize OrcaCompass');
      warn(state);
      const enabled = state.agents.filter((a) => a.chosen).length;
      const pins = TIERS.filter((t) => draft.pins[t]).map((t) => `${title(t)} — ${favorite(draft.pins[t])}`);
      const action = await menu([
        `Agents                ${state.summary.availableAgents.length} active, ${enabled} selected`,
        `Favorite routes       ${pins.join(', ') || 'Automatic'}`,
        `Blocked models        ${draft.banModels.join(', ') || 'None'}`,
        `Advanced settings     ${draft.preferRiskLimit}%`,
        'Preview routing', 'Save & exit', 'Cancel',
      ]);
      try {
        switch (action) {
          case 0: await agents(state); break;
          case 1: await favorites(state); break;
          case 2: await blocks(); break;
          case 3: await advanced(); break;
          case 4: preview(state); break;
          case 5: return save(state);
          default: throw new Canceled();
        }
      } catch (error) {
        if (!(error instanceof SetupInputError)) throw error;
        say(error.message);
      }
    }
  } catch (error) {
    if (!(error instanceof Canceled)) throw error;
    say('\nSetup canceled. Nothing was saved.');
    return 1;
  } finally {
    close();
  }
}
