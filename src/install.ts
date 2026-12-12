import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, versionParts } from './semver.js';
import { runCommand, runInteractive, type Interactive, type Runner } from './system/run.js';

/** The `skills` installer (vercel-labs/skills) knows each agent's skills folder; the major version is pinned. */
export const SKILLS_CLI = 'skills@1';

export interface InstallOptions {
  /** Install for the user (every project) instead of the current project. */
  global?: boolean;
  /** Answer the installer's questions with their defaults. */
  yes?: boolean;
  /** Install only for these agents (the installer's agent names, such as claude-code or codex). */
  agents?: string[];
  /** Leave the CLI alone and install only the Skill. */
  skillOnly?: boolean;
}

export interface InstallDeps {
  interactive?: Interactive;
  /** Exclude other package writers while inspecting and changing the global CLI. */
  withPackageLock?: (work: () => Promise<number>) => Promise<number>;
  afterGlobalRemoval?: () => Promise<boolean>;
  /** Reads npm registry and global package metadata. */
  run?: Runner;
  /** The folder that holds this package's package.json and skills/. */
  packageRoot?: string;
  log?: (s: string) => void;
}

// A folder URL converts to a path ending in a separator; drop it so the path is a plain argument.
export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '');

// skills can abort during forced exit after its telemetry fetch on Windows.
// Limit the workaround to that child; npm and the user's environment stay unchanged.
const skillProcessOptions = (): Parameters<Interactive>[2] =>
  process.platform === 'win32' ? { env: { DISABLE_TELEMETRY: '1' } } : undefined;

// npm's global metadata excludes the temporary npx copy and project-local installations.
export async function installedVersion(run: Runner): Promise<string | undefined> {
  const result = await run('npm', ['ls', '--global', '--depth=0', '--json', 'orcacompass']);
  if (result.error) throw new Error(result.error);
  const data = JSON.parse(result.stdout);
  // npm returns 1 for an empty filtered list, and ENOENT when the prefix does not exist yet.
  if (data?.error?.code === 'ENOENT') return undefined;
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.error) throw new Error('Invalid npm package metadata');
  const pkg = data.dependencies?.orcacompass;
  const emptyList = result.code === 1 && pkg === undefined && !data.problems && !result.stderr.trim();
  if (result.code !== 0 && !emptyList) throw new Error(result.stderr.trim() || `npm ls exited with ${result.code}`);
  if (pkg === undefined) return undefined;
  if (typeof pkg?.version !== 'string') throw new Error('Installed OrcaCompass has no version');
  versionParts(pkg.version);
  return pkg.version;
}

/**
 * Installs or updates the global CLI first, then installs this package's matching Skill.
 * An older installer cannot downgrade a newer CLI or replace its Skill.
 * Returns the exit code.
 */
export async function install(opts: InstallOptions, deps: InstallDeps = {}): Promise<number> {
  const interactive = deps.interactive ?? runInteractive;
  const root = deps.packageRoot ?? PACKAGE_ROOT;
  const log = deps.log ?? (() => {});
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };

  const installCli = async () => {
    let existing: string | undefined;
    try {
      existing = await installedVersion(deps.run ?? runCommand);
      if (existing && compareVersions(existing, version) > 0) {
        log(`The installed CLI ${existing} is newer than this installer (${version}). Run: npx orcacompass@latest install${opts.global ? ' --global' : ''}`);
        return 1;
      }
    } catch (e) {
      log(`Cannot check the installed CLI: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`);
      return 1;
    }
    if (existing === version) {
      log(`CLI ${version} is already current.`);
    } else {
      log(`${existing ? 'Updating' : 'Installing'} the CLI: npm install -g orcacompass@${version}`);
      const cliCode = await commandResult(interactive, 'npm', ['install', '-g', `orcacompass@${version}`]);
      if (cliCode !== 0) {
        log(`CLI installation failed (npm exited with ${cliCode ?? 'no code'}). The Skill was left unchanged. Run: npx orcacompass@latest install${opts.global ? ' --global' : ''}`);
        return 1;
      }
      log(existing ? `CLI updated from ${existing} to ${version}.` : `CLI ${version} installed.`);
    }
    return 0;
  };
  if (!opts.skillOnly) {
    const code = await (deps.withPackageLock ? deps.withPackageLock(installCli) : installCli());
    if (code !== 0) return code;
  }

  const skillArgs = ['-y', SKILLS_CLI, 'add', root];
  if (opts.global) skillArgs.push('--global');
  if (opts.yes) skillArgs.push('--yes');
  for (const agent of opts.agents ?? []) skillArgs.push('--agent', agent);
  log(`Installing the OrcaCompass Skill ${version} with npx ${SKILLS_CLI}...`);
  const skillCode = await commandResult(interactive, 'npx', skillArgs, skillProcessOptions());
  if (skillCode !== 0) {
    log(`The Skill was not installed (npx ${SKILLS_CLI} exited with ${skillCode ?? 'no code'}). ${opts.skillOnly ? 'Retry the same command.' : `The CLI is at ${version}; retry: npx orcacompass@latest install${opts.global ? ' --global' : ''}`}`);
    return 1;
  }

  if (opts.skillOnly) {
    log('Skill installed. The CLI was left alone (--skill-only).');
    return 0;
  }
  log('Skill and CLI installed. Ask your orchestrator to set up OrcaCompass, or run: orcacompass setup');
  return 0;
}

export interface LookupOptions {
  /** Fail at once instead of letting npm retry, for checks nobody waits on. */
  noRetries?: boolean;
  timeoutMs?: number;
  /** The folder npm runs in; a project's .npmrc there could point it at another registry. */
  cwd?: string;
  /** Aborts the lookup immediately when the caller no longer needs it. */
  signal?: AbortSignal;
}

/**
 * The version npm's `latest` tag of OrcaCompass points at, as npm resolves it (registry, proxy and
 * certificates from the user's npm configuration). Throws when npm fails or the answer is not a version.
 */
export async function latestRelease(run: Runner, opts: LookupOptions = {}): Promise<string> {
  const args = ['view', 'orcacompass', 'dist-tags.latest', '--json', ...(opts.noRetries ? ['--fetch-retries=0'] : [])];
  const runOpts = {
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  };
  const result = await (Object.keys(runOpts).length > 0 ? run('npm', args, runOpts) : run('npm', args));
  if (result.error || result.code !== 0) throw new Error(result.error || result.stderr.trim() || `npm view exited with ${result.code}`);
  const latest: unknown = JSON.parse(result.stdout);
  if (typeof latest !== 'string') throw new Error('The npm latest tag is not a version string');
  versionParts(latest);
  return latest;
}

/** Fetches the latest installer explicitly, even when invoked through an older global CLI. */
export async function update(opts: InstallOptions, deps: InstallDeps = {}): Promise<number> {
  const log = deps.log ?? (() => {});
  let latest: string;
  let current: string;
  try {
    latest = await latestRelease(deps.run ?? runCommand);
    current = JSON.parse(readFileSync(join(deps.packageRoot ?? PACKAGE_ROOT, 'package.json'), 'utf8')).version;
    versionParts(current);
  } catch (e) {
    log(`Cannot resolve the latest installer: ${e instanceof Error ? e.message : String(e)}. Nothing was changed. Retry: orcacompass update${opts.global ? ' --global' : ''}`);
    return 1;
  }
  if (compareVersions(current, latest) > 0) {
    log(`This installer (${current}) is newer than the latest published release (${latest}). Nothing was changed.`);
    return 1;
  }
  if (current === latest) return install(opts, deps);

  const args = ['-y', `orcacompass@${latest}`, 'install'];
  if (opts.global) args.push('--global');
  if (opts.yes) args.push('--yes');
  for (const agent of opts.agents ?? []) args.push('--agent', agent);
  if (opts.skillOnly) args.push('--skill-only');
  log(`Running the latest installer (${latest})...`);
  const code = await commandResult(deps.interactive ?? runInteractive, 'npx', args);
  if (code !== 0) {
    log(`The update did not complete (${code ?? 'no exit code'}). Retry: npx ${args.slice(1).join(' ')}`);
    return 1;
  }
  return 0;
}

/** Removes the selected Skill scope; only a full global removal also removes the shared CLI. */
export async function uninstall(opts: InstallOptions, deps: InstallDeps = {}): Promise<number> {
  const interactive = deps.interactive ?? runInteractive;
  const log = deps.log ?? (() => {});
  const args = ['-y', SKILLS_CLI, 'remove', 'orcacompass'];
  if (opts.global) args.push('--global');
  if (opts.yes) args.push('--yes');
  for (const agent of opts.agents ?? []) args.push('--agent', agent);
  const skillCode = await commandResult(interactive, 'npx', args, skillProcessOptions());
  if (skillCode !== 0) {
    log(`Skill removal did not complete (${skillCode ?? 'no exit code'}). The CLI was left unchanged. Retry: ${['orcacompass', 'uninstall', ...args.slice(4), ...(opts.skillOnly ? ['--skill-only'] : [])].join(' ')}`);
    return 1;
  }
  if (!opts.global || opts.skillOnly || opts.agents?.length) {
    log('Skill removal complete. The shared CLI was retained. User config and cache were preserved.');
    return 0;
  }
  const remove = () => removeGlobalCli(deps, interactive, log);
  return deps.withPackageLock ? deps.withPackageLock(remove) : remove();
}

async function removeGlobalCli(deps: InstallDeps, interactive: Interactive, log: (message: string) => void): Promise<number> {
  // skills remove can exit zero after cancellation or an individual removal error.
  // Ask its inventory (including legacy agent folders) before removing the shared CLI.
  try {
    const result = await (deps.run ?? runCommand)('npx', ['-y', SKILLS_CLI, 'list', '--global', '--json'], skillProcessOptions());
    if (result.error || result.code !== 0) throw new Error(result.error || result.stderr.trim() || `Skill inventory exited with ${result.code}`);
    const skills: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(skills) || skills.some((skill) => !skill || typeof skill.name !== 'string' || skill.scope !== 'global' || (skill.path !== null && typeof skill.path !== 'string'))) {
      throw new Error('Invalid Skill inventory');
    }
    if (skills.some((skill) => skill.name.toLowerCase() === 'orcacompass' || /(?:^|[\\/])orcacompass[\\/]?$/i.test(skill.path ?? ''))) {
      throw new Error('The global OrcaCompass Skill is still listed; removal may have been cancelled or failed');
    }
  } catch (e) {
    log(`Cannot confirm Skill removal: ${e instanceof Error ? e.message : String(e)}. The CLI was retained. After resolving Skill removal, turn automatic updates off first, then run: npm uninstall -g orcacompass. User config and cache were preserved.`);
    return 1;
  }
  const cliCode = await commandResult(interactive, 'npm', ['uninstall', '-g', 'orcacompass']);
  if (cliCode !== 0) {
    log(`The Skill was removed, but CLI removal failed (${cliCode ?? 'no exit code'}). Turn automatic updates off first, then retry: npm uninstall -g orcacompass. User config and cache were preserved.`);
    return 1;
  }
  const resetMode = await deps.afterGlobalRemoval?.();
  log(resetMode ? 'Global Skill and CLI removed. Automatic updates are off. Other user config and cache data were preserved.' :
    'Global Skill and CLI removed. User config and cache were preserved.');
  return 0;
}

async function commandResult(interactive: Interactive, cmd: string, args: string[], opts?: Parameters<Interactive>[2]): Promise<number | null | string> {
  try {
    return await (opts ? interactive(cmd, args, opts) : interactive(cmd, args));
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
