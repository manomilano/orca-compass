import { randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { retryTransient } from './system/filelock.js';

// Default account locations used by skills@1. Never discover roots from the environment,
// current project, installer lock file or the destination of a link.
const agentHomes = [
  '.agents', '.claude', '.codex', '.config/agents', '.adal', '.aider-desk', '.astrbot/data',
  '.augment', '.autohand', '.bob', '.clawdbot', '.codeartsdoer', '.codebuddy', '.codeium/windsurf',
  '.codemaker', '.codestudio', '.commandcode', '.config/crush', '.config/devin', '.config/goose',
  '.config/kimchi/harness', '.config/opencode', '.continue', '.copilot', '.cursor', '.deepagents/agent',
  '.factory', '.firebender', '.forge', '.gemini', '.gemini/config', '.grok', '.hermes', '.iflow',
  '.inferencesh', '.jazz', '.junie', '.kilo', '.kiro', '.kode', '.lingma', '.mcpjam', '.minimax',
  '.moltbot', '.moxby', '.mux', '.neovate', '.ona', '.openclaw', '.openhands', '.pochi',
  '.posit/assistant', '.qoder', '.qoder-cn', '.qwen', '.roo', '.rovodev', '.snowflake/cortex',
  '.tabnine/agent', '.terramind', '.tinycloud', '.trae', '.trae-cn', '.vibe', '.zcode', '.zencoder',
  process.platform === 'win32' ? 'AppData/Roaming/reasonix' : '.reasonix',
];

export function bundledSkill(root: string): Buffer | undefined {
  try { return readFileSync(join(root, 'skills', 'orcacompass', 'SKILL.md')); }
  catch { return undefined; }
}

/**
 * Replace the regular file behind an approved link. Renaming also leaves any other hard link alone.
 * `current`: the copy already is the new Skill (installed by hand, or the Skill did not change), so nothing
 * is written. `changed`: it is neither the previous release's Skill nor the new one, and is left alone.
 */
function replaceCopy(path: string, target: string, previous: Buffer, next: Buffer): 'refreshed' | 'current' | 'changed' {
  const stat = lstatSync(target);
  if (!stat.isFile()) throw new Error('not a regular file');
  if (stat.size !== previous.length && stat.size !== next.length) return 'changed';
  const found = readFileSync(target);
  if (found.equals(next)) return 'current';
  if (!found.equals(previous)) return 'changed';
  const temp = join(dirname(target), '.orcacompass-' + randomUUID() + '.tmp');
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, next); fchmodSync(fd, stat.mode & 0o777); }
    finally { closeSync(fd); }
    if (relative(target, realpathSync(path)) || !lstatSync(target).isFile()) throw new Error('link changed');
    if (!readFileSync(target).equals(previous)) return 'changed';
    retryTransient(() => renameSync(temp, target));
    return 'refreshed';
  } finally {
    try { unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

/** Runs under the install lock, after the verified swap. Every outcome is advisory. */
export function refreshUserSkills(account: () => string, root: string, previous: Buffer | undefined): string {
  let refreshed = 0, current = 0, changed = 0, failed = 0;
  let problem = '';
  function failure(error: unknown) {
    failed++;
    if (!problem) problem = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
  }
  try {
    const home = account();
    if (!isAbsolute(home)) throw new Error('account home is unavailable');
    const base = realpathSync(home);
    const paths = agentHomes.map(agent => join(base, agent, 'skills', 'orcacompass', 'SKILL.md'));
    const seen = new Set<string>();
    const next = bundledSkill(root);
    for (const path of paths) {
      try {
        try { lstatSync(path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        const target = realpathSync(path);
        const allowed = paths.find(p => relative(p, target) === '');
        if (!allowed) throw new Error('link points outside approved Skill locations');
        if (seen.has(allowed)) continue;
        seen.add(allowed);
        if (!previous || !next) throw new Error('bundled Skill could not be read');
        const outcome = replaceCopy(path, target, previous, next);
        if (outcome === 'refreshed') refreshed++;
        else if (outcome === 'current') current++;
        else changed++;
      } catch (error) { failure(error); }
    }
  } catch (error) { failure(error); }
  if (!refreshed && !current && !changed && !failed) return 'No user-level Skill copies found.';
  return `User-level Skill copies: ${refreshed} refreshed, ` + (current ? `${current} already up to date, ` : '') + `${changed} left alone because they differ from the previous release's Skill (edited, or from an older release)` +
    (failed ? `, ${failed} could not be refreshed (${problem})` : '') + '.';
}
