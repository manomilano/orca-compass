import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { readTextFile } from '../../src/placements/agents/deps.js';
import { activeRejections, findRejection, parseRejections, splitRejections, unblockCommand, withRejection } from '../../src/routing/rejection.js';
import { readRejections, recordRejection, writeRejections } from '../../src/routing/rejections.js';

// What each agent CLI printed when launched with a model it lacks (Orca terminals and print mode, Nov 2026).
const SEEN = {
  codex: ['■ The \'claude-opus-5-5\' model is not supported when using Codex with a ChatGPT account.', 'claude-opus-5-5'],
  codexExec: ['ERROR: The \'claude-opus-5-5\' model is not supported when using Codex with a ChatGPT account.', 'claude-opus-5-5'],
  claude: ['● There\'s an issue with the selected model (gpt-6-terra). It may not exist or you may not have access to it. Run', 'gpt-6-terra'],
  cursor: ['Cannot use this model: claude-opus-9-9. Available models: auto, gpt-5.3-codex-low, gpt-5.3-codex', 'claude-opus-9-9'],
  grok: ['Error: Couldn\'t set model \'grok-9-fake\': Invalid params: "unknown model id". Run \'grok models\' to see available models.', 'grok-9-fake'],
  agy: ['Error: invalid model selection (--model "gemini-9-fake" --effort ""): model gemini-9-fake is not recognized as a known model or custom model in settings', 'gemini-9-fake'],
} as const;

describe('findRejection', () => {
  it('recognizes every agent\'s refusal and trims its decoration', () => {
    expect(findRejection(SEEN.codex[1], ['prompt', SEEN.codex[0], '› Ask Codex to do anything']))
      .toBe('The \'claude-opus-5-5\' model is not supported when using Codex with a ChatGPT account.');
    expect(findRejection(SEEN.codexExec[1], [SEEN.codexExec[0]])).toMatch(/^The 'claude-opus-5-5' model/);
    expect(findRejection(SEEN.claude[1], [SEEN.claude[0], '  /model to pick a different model.']))
      .toMatch(/^There's an issue with the selected model \(gpt-6-terra\)/);
    expect(findRejection(SEEN.cursor[1], [SEEN.cursor[0]])).toBe('Cannot use this model: claude-opus-9-9.');
    expect(findRejection(SEEN.grok[1], [SEEN.grok[0]])).toMatch(/^Couldn't set model 'grok-9-fake'/);
    expect(findRejection(SEEN.agy[1], [SEEN.agy[0]])).toMatch(/^invalid model selection/);
    expect(findRejection('openrouter/fake/nonexistent-9', ['Error: Model unavailable: openrouter/fake/nonexistent-9']))
      .toBe('Model unavailable: openrouter/fake/nonexistent-9');
  });

  it('recognizes Orca\'s words for a model a structured worker\'s agent could not use', () => {
    // Orca 1.4.304, in the chat of a claude worker started with a model that does not exist.
    const said = 'Claude couldn\'t use claude-fake-nonexistent-999. Pick another model and send again.';
    expect(findRejection('claude-fake-nonexistent-999', ['You are a worker.', said])).toBe(said);
    // Its other sentence, for a model a newer agent version has; a model id with a dot in it; any letter case
    // and apostrophe; and the sentence wrapped over two terminal lines.
    const update = 'Codex couldn\'t use gpt-6.1-sol. Update Codex to 0.170.0 or later to keep it after a restart, or pick another model and send again.';
    expect(findRejection('gpt-6.1-sol', [update])).toBe(update);
    expect(findRejection('gpt-6-luna', ['CODEX COULDNT USE GPT-6-LUNA. PICK ANOTHER MODEL AND SEND AGAIN.'])).toBe('CODEX COULDNT USE GPT-6-LUNA. PICK ANOTHER MODEL AND SEND AGAIN.');
    expect(findRejection('gpt-6-luna', ['Codex couldn’t use gpt-6-luna. Pick another model and send again.'])).toBe('Codex couldn’t use gpt-6-luna. Pick another model and send again.');
    expect(findRejection('claude-fake-nonexistent-999', ['Claude couldn\'t use claude-fake-nonexistent-999.', 'Pick another model and send again.'])).toBe(said);
    // Only on a line that names the launched model.
    expect(findRejection('claude-opus-5-5', [said])).toBeUndefined();
  });

  it('does not take "couldn\'t use" in ordinary prose for Orca\'s refusal', () => {
    // A commit subject, with Cursor's model `auto` inside "autofill".
    expect(findRejection('auto', ['Fix: users couldn\'t use autofill on the login form.'])).toBeUndefined();
    // The worker explaining itself, naming its own model.
    expect(findRejection('claude-opus-5-5', ['I couldn\'t use claude-opus-5-5 there because the fixture pins Sonnet.'])).toBeUndefined();
    // Two lines that only together have the model and the words.
    expect(findRejection('claude-opus-5-5', ['Running on claude-opus-5-5 as asked.', 'I couldn\'t use the Grep tool, so I read the files one by one.'])).toBeUndefined();
    expect(findRejection('claude-opus-5-5', ['I couldn\'t use the Grep tool, so I read the', 'files with claude-opus-5-5 one by one.'])).toBeUndefined();
    // The words alone, a sentence that goes on differently, and a near miss.
    expect(findRejection('gpt-6-luna', ['Codex couldn\'t use gpt-6-luna.'])).toBeUndefined();
    expect(findRejection('gpt-6-luna', ['Codex couldn\'t use gpt-6-luna. Update the fixture and run it again.'])).toBeUndefined();
    expect(findRejection('claude-opus-5-5', ['The linter couldn\'t user-test claude-opus-5-5.', 'claude-opus-5-5 could not use the tool'])).toBeUndefined();
  });

  it('needs the line to name the routed model', () => {
    expect(findRejection('gpt-6-luna', [SEEN.codex[0]])).toBeUndefined();
    expect(findRejection('claude-opus-5-5', ['the model is not supported here'])).toBeUndefined();
  });

  it('ignores the agents\' warnings about models they do not know but still run', () => {
    expect(findRejection('claude-opus-5-5', ['warning: Model metadata for `claude-opus-5-5` not found. Defaulting to fallback metadata'])).toBeUndefined();
    expect(findRejection('gpt-6-terra', ['Claude Code doesn\'t recognize the model "gpt-6-terra", so it assumes a context window of 200k tokens.'])).toBeUndefined();
  });

  it('finds a refusal whose model id wrapped onto the next row', () => {
    expect(findRejection('claude-opus-9-9', ['Cannot use this model: claude-op', 'us-9-9. Available models: auto'])).toBe('Cannot use this model: claude-opus-9-9.');
  });
});

describe('saved rejections', () => {
  const r = { agent: 'codex', model: 'claude-opus-5-5', message: 'not supported', at: 1_000_000 };

  it('keep only entries younger than the TTL', () => {
    expect(activeRejections([r], r.at + 23 * 3_600_000, 24)).toEqual([r]);
    expect(activeRejections([r], r.at + 24 * 3_600_000, 24)).toEqual([]);
  });

  it('parse tolerantly and replace an older entry for the same agent and model', () => {
    expect(parseRejections(undefined)).toEqual([]);
    expect(parseRejections('{bad')).toEqual([]);
    expect(parseRejections(JSON.stringify({ rejections: [r, { agent: 'x' }, null] }))).toEqual([r]);
    const newer = { ...r, at: r.at + 1, message: 'again' };
    expect(withRejection([r, { ...r, agent: 'cursor' }], newer)).toEqual([{ ...r, agent: 'cursor' }, newer]);
  });

  it('last one hour by default, a fraction of an hour when configured so, and not at all with 0', () => {
    const HOUR = 3_600_000;
    expect(activeRejections([r], r.at, DEFAULT_CONFIG.rejectionTtlHours)).toEqual([r]);
    expect(activeRejections([r], r.at + HOUR - 1, DEFAULT_CONFIG.rejectionTtlHours)).toEqual([r]);
    expect(activeRejections([r], r.at + HOUR, DEFAULT_CONFIG.rejectionTtlHours)).toEqual([]);
    expect(activeRejections([r], r.at + HOUR / 2 - 1, 0.5)).toEqual([r]);
    expect(activeRejections([r], r.at + HOUR / 2, 0.5)).toEqual([]);
    expect(activeRejections([r], r.at, 0)).toEqual([]);
  });

  it('are split by agent, by model, by both, or all together', () => {
    const other = { ...r, agent: 'cursor' };
    const sonnet = { ...r, model: 'claude-sonnet-5-5' };
    const list = [r, other, sonnet];
    expect(splitRejections(list, {})).toEqual({ cleared: list, kept: [] });
    expect(splitRejections(list, { agent: 'codex' })).toEqual({ cleared: [r, sonnet], kept: [other] });
    expect(splitRejections(list, { model: 'claude-opus-5-5' })).toEqual({ cleared: [r, other], kept: [sonnet] });
    expect(splitRejections(list, { agent: 'codex', model: 'claude-opus-5-5' })).toEqual({ cleared: [r], kept: [other, sonnet] });
    // The model is the id as saved: no prefix, family or letter-case matching.
    expect(splitRejections(list, { agent: 'codex', model: 'claude-opus' })).toEqual({ cleared: [], kept: list });
    expect(splitRejections(list, { model: 'Claude-Opus-5-5' })).toEqual({ cleared: [], kept: list });
    expect(splitRejections([], { agent: 'codex' })).toEqual({ cleared: [], kept: [] });
  });

  it('name the command that forgets one of them', () => {
    expect(unblockCommand(r)).toBe('orcacompass rejected --clear --agent codex --model claude-opus-5-5');
    expect(unblockCommand({ agent: 'opencode', model: 'openrouter/z-ai/glm-5' })).toBe('orcacompass rejected --clear --agent opencode --model openrouter/z-ai/glm-5');
  });
});

describe('the saved file', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'oc-rejections-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const HOUR = 3_600_000;
  const at = 1_800_000_000_000;
  const opus = { agent: 'codex', model: 'claude-opus-5-5', message: 'not supported', at };
  const saved = () => readRejections(readTextFile, dir);

  it('keeps a refusal for the TTL and drops expired ones when the next is recorded', () => {
    expect(saved()).toEqual([]);
    recordRejection(opus, 1, dir);
    expect(saved()).toEqual([opus]);
    // 59 minutes later the first is still in its hour.
    const sonnet = { ...opus, model: 'claude-sonnet-5-5', at: at + 59 * 60_000 };
    recordRejection(sonnet, 1, dir);
    expect(saved()).toEqual([opus, sonnet]);
    // An hour after the first refusal it is gone from the file; a repeated refusal replaces its own entry.
    const again = { ...sonnet, at: at + HOUR, message: 'still not supported' };
    recordRejection(again, 1, dir);
    expect(saved()).toEqual([again]);
  });

  it('holds nothing when rejectionTtlHours is 0', () => {
    recordRejection(opus, 1, dir);
    recordRejection({ ...opus, model: 'claude-sonnet-5-5' }, 0, dir);
    expect(saved()).toEqual([]);
  });

  it('is rewritten whole by writeRejections', () => {
    recordRejection(opus, 1, dir);
    writeRejections([], dir);
    expect(saved()).toEqual([]);
  });
});
