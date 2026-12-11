import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { retryTransient } from './system/filelock.js';
import { accountRepository } from './system/install-lock.js';
import type { Runner } from './system/run.js';
import { PACKAGE_ROOT, installedVersion } from './install.js';
import { clipMessage, readSmallFile } from './update.js';
import { configPath } from './paths.js';
import { compareVersions, isNewerStable, isStableVersion } from './semver.js';

export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org/';
export const updateWarning = (hours: number): string => [
  'OrcaCompass will install new CLI releases by itself, with your user rights, without asking again.',
  'On the 0.x line it installs only patches of your current minor version. From 1.0 it stays within your major version.',
  `Only releases from the official npm registry qualify, after they have been public for ${hours} hours.`,
  'The integrity check confirms the download matches the registry listing. A matching release can still contain harmful code.',
  'Locally built packages installed from tarballs are also replaced. Turn automatic updates off before going back to an older version.',
  'If OrcaCompass stops starting, repair it with npm install -g orcacompass@latest.',
  'It waits until no worker is reserved in the same profile and that profile has been quiet. A command starting while npm replaces the files can fail once. Repeat it after the swap.',
  'After a successful install it refreshes existing, unmodified user-level Skill copies. Project Skills are always yours to refresh.',
  'Turn automatic updates off with orcacompass auto-update disable.',
].join('\n');

function sameRegistry(value: string, registry: string): boolean {
  try { return new URL(value).href === new URL(registry).href; } catch { return false; }
}

export function diskVersion(fx: AutoEffects): string | undefined {
  try {
    const version = JSON.parse(readSmallFile(join(fx.root, 'package.json')) ?? '').version;
    if (typeof version === 'string' && isStableVersion(version)) return version;
  } catch { /* the entry can briefly disappear during replacement */ }
}

export function networkPolicy(env: NodeJS.ProcessEnv, registry: string): string | undefined {
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    if (/^npm_config_registry$/i.test(key) && !sameRegistry(value, registry)) return 'The caller configured a different npm registry';
    if (/^(https?_proxy|all_proxy|npm_config_(https?[-_]proxy|proxy|ca(file)?)|node_extra_ca_certs|ssl_cert_(file|dir))$/i.test(key))
      return 'The caller configured a proxy or custom certificate authority';
  }
}

/** Only read-only npm queries receive these selectors. Resolve them before the worker changes cwd. */
export function callerConfigArgs(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env).flatMap(([key, value]) => {
    const name = /^npm_config_(userconfig|globalconfig)$/i.exec(key)?.[1]?.toLowerCase();
    return name && value ? ['--' + name + '=' + resolve(value)] : [];
  });
}

export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(npm_config_|node_options$|node_path$|node_tls_reject_unauthorized$|openssl_conf$|node_use_env_proxy$)/i.test(key)));
}

async function node(args: string[], cwd: string, timeout: number, started?: (pid: number) => void): Promise<string> {
  return new Promise((accept, reject) => {
    let startError: unknown;
    const child = execFile(process.execPath, args, { cwd, env: childEnvironment(process.env), timeout, killSignal: 'SIGKILL', windowsHide: true,
      maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (startError) reject(startError);
      else if (error) reject(new Error(error.killed ? 'process deadline exceeded' : stderr.trim() || error.message));
      else accept(stdout.trim());
    });
    if (started && child.pid) {
      try { started(child.pid); } catch (e) { startError = e; child.kill('SIGKILL'); }
    }
  });
}

async function download(url: URL, maxBytes: number): Promise<Buffer> {
  // Production URLs are pinned to HTTPS. The local registry fixture uses a loopback HTTP origin.
  // Follow no redirects and require certificate verification even if a launcher disabled it.
  const get = url.protocol === 'https:' ? httpsGet : httpGet;
  const response = await new Promise<import('node:http').IncomingMessage>((accept, reject) => {
    get(url, { signal: AbortSignal.timeout(30_000), rejectUnauthorized: true, headers: { 'cache-control': 'no-cache' } },
      accept).on('error', reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`Registry returned HTTP ${response.statusCode}`);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Registry response exceeds size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Find npm belonging to this Node installation, without a PATH executable, Windows shim or shell.
function npmCli(): string {
  const bin = dirname(realpathSync(process.execPath));
  const paths = [join(bin, 'node_modules/npm/bin/npm-cli.js'), join(bin, '../lib/node_modules/npm/bin/npm-cli.js'), join(bin, 'npm')];
  for (const file of paths) {
    try {
      const real = realpathSync(file);
      if (basename(real) === 'npm-cli.js' && statSync(real).isFile()) return real;
    } catch { /* try the next layout */ }
  }
  throw new Error('Cannot find npm-cli.js for this Node installation');
}

export const autoEffects = {
  root: PACKAGE_ROOT, registry: OFFICIAL_REGISTRY, npmCli, node, download,
  consentHome: () => userInfo().homedir,
  writable: (path: string) => {
    accessSync(path, constants.W_OK);
    // access(W_OK) alone does not check Windows ACLs. Exercise create and delete in the target folder.
    const probe = join(path, '.orcacompass-write-' + randomUUID());
    writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
    unlinkSync(probe);
  },
  quietMs: 10 * 60_000, waitMs: 30 * 60_000, pollMs: 30_000,
  sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
};
export type AutoEffects = typeof autoEffects;

// The account database anchors consent outside a project and outside environment-selected profiles.
// Each receipt authorizes exactly one config/cache pair and one installed package.
function receipt(dir: string, fx: AutoEffects): string {
  const key = createHash('sha256').update(JSON.stringify([resolve(configPath()), resolve(dir)])).digest('hex');
  return join(fx.consentHome(), '.orcacompass', 'consent', key);
}
export function consented(dir: string, fx: AutoEffects): boolean {
  try { return readSmallFile(receipt(dir, fx)) === fx.root; } catch { return false; }
}
export function consent(dir: string, enabled: boolean, fx: AutoEffects): void {
  let path: string;
  try { path = receipt(dir, fx); }
  catch (e) { if (!enabled) return; throw e; }
  if (!enabled) {
    try { unlinkSync(path); } catch (e) { if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID();
  try {
    writeFileSync(tmp, fx.root, { flag: 'wx', mode: 0o600 });
    retryTransient(() => renameSync(tmp, path));
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

/** Other profiles can point at the same prefix. Run npm only when other grants exist;
 * the executable doing the uninstall may itself have been loaded by npx. */
export async function revokePackageReceipts(fx: AutoEffects, run: Runner): Promise<void> {
  let directory: string;
  try { directory = join(fx.consentHome(), '.orcacompass', 'consent'); }
  catch { return; }
  let names: string[];
  try { names = readdirSync(directory).filter(n => /^[0-9a-f]{64}$/.test(n)); }
  catch (e) { if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return; throw e; }
  if (!names.length) return;
  const result = await run('npm', ['root', '-g']);
  const root = result.stdout.trim();
  if (result.code !== 0 || !isAbsolute(root)) throw new Error('Cannot identify the removed global package to revoke other profiles’ receipts');
  const target = join(realpathSync(root), 'orcacompass');
  for (const name of names) {
    const file = join(directory, name);
    const value = readSmallFile(file);
    if (value && isAbsolute(value) && !relative(value, target)) {
      try { unlinkSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
  }
}

export function layoutReason(root: string): string | undefined {
  if (/(?:^|[\\/])(?:_npx|\.pnpm|pnpm|\.volta|volta|yarn|\.yarn|\.bun|bun)(?:[\\/]|$)/i.test(root)) return 'Package-manager cache or managed global installation';
  if (existsSync(join(root, '.git'))) return 'Git checkout';
  if (basename(root) !== 'orcacompass' || basename(dirname(root)) !== 'node_modules') return 'Outside a global npm package folder';
  try { if (lstatSync(root).isSymbolicLink()) return 'Linked package or junction'; }
  catch { return 'Package folder cannot be inspected'; }
  return undefined;
}
export type Installation = { eligible: true; prefix: string; npm: string } | { eligible: false; reason: string; failure?: boolean };

async function npmPolicy(npm: string, dir: string, fx: AutoEffects, selectors: string[]): Promise<string | undefined> {
  const registry = await fx.node([npm, 'config', 'get', 'registry', '--global', ...selectors], dir, 15_000);
  if (!sameRegistry(registry, fx.registry)) return 'npm is configured for a different registry';
  const keys = ['proxy', 'https-proxy', 'ca', 'cafile'];
  let settings: string;
  try { settings = await fx.node([npm, 'config', 'get', ...keys, '--global', ...selectors], dir, 15_000); }
  catch { return 'Cannot verify npm proxy or certificate authority settings'; }
  const lines = settings.split(/\r?\n/);
  if (!keys.every(key => lines.includes(key + '=null'))) return 'npm uses a proxy or custom certificate authority';
}

export async function installation(dir: string, fx: AutoEffects, callerConfigs: string[] = []): Promise<Installation> {
  try {
    const reason = layoutReason(fx.root);
    if (reason) return { eligible: false, reason };
    mkdirSync(dir, { recursive: true });
    const cachePath = relative(realpathSync(fx.root), realpathSync(dir));
    if (!cachePath || (cachePath !== '..' && !cachePath.startsWith('..' + sep) && !isAbsolute(cachePath))) return { eligible: false, reason: 'Cache is inside the package' };
    const npm = fx.npmCli();
    const root = await fx.node([npm, 'root', '-g'], dir, 15_000);
    const prefix = await fx.node([npm, 'prefix', '-g'], dir, 15_000);
    if (!isAbsolute(root) || !isAbsolute(prefix)) return { eligible: false, reason: 'npm did not report absolute global paths' };
    const expected = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules');
    const pkg = join(root, 'orcacompass');
    if (existsSync(join(prefix, 'package.json')) || existsSync(join(prefix, '.git'))) return { eligible: false, reason: 'Global prefix is a project folder' };
    if (!existsSync(pkg)) return { eligible: false, reason: 'Package is outside this npm global root' };
    if (relative(resolve(root), expected) || lstatSync(pkg).isSymbolicLink() ||
        relative(realpathSync(pkg), realpathSync(fx.root))) return { eligible: false, reason: 'Not the regular package in this npm global root' };
    const policy = await npmPolicy(npm, dir, fx, []);
    if (policy) return { eligible: false, reason: policy };
    const changed: string[] = [];
    for (const selector of callerConfigs) {
      const eq = selector.indexOf('=');
      const defaultPath = await fx.node([npm, 'config', 'get', selector.slice(2, eq), '--global'], dir, 15_000);
      if (!isAbsolute(defaultPath) || relative(defaultPath, selector.slice(eq + 1))) changed.push(selector);
    }
    if (changed.length) {
      const callerPolicy = await npmPolicy(npm, dir, fx, callerConfigs);
      if (callerPolicy) return { eligible: false, reason: callerPolicy };
    }
    for (const path of [prefix, root, fx.root, ...(process.platform === 'win32' ? [] : [join(prefix, 'bin')])]) fx.writable(path);
    // The installer's locks live in the account folder and are never written into a repository: say so here,
    // where enabling and status can show it, instead of never installing without a word.
    const repository = accountRepository(fx.consentHome());
    if (repository) return { eligible: false, reason: `Account folder is inside a Git repository (${repository})` };
    return { eligible: true, npm, prefix };
  } catch (e) {
    return { eligible: false, reason: clipMessage(e instanceof Error ? e.message : String(e)), failure: true };
  }
}

/** Conservative subset of npm engine ranges. An unfamiliar expression never grants permission. */
export function acceptsNode(range: unknown, current: string): boolean {
  if (typeof range !== 'string' || !isStableVersion(current)) return false;
  const alternatives = range.trim().split(/\s*\|\|\s*/).map((set) => set.split(/\s+/).map((token) => {
    if (token === '*') return true;
    const match = /^(>=|<=|>|<|=)?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?$/.exec(token);
    if (!match) return undefined;
    const [, op = '=', major, minor, patch] = match;
    const lower = compareVersions(current, `${major}.${minor ?? 0}.${patch ?? 0}`);
    if (patch === undefined && (op === '>' || op === '<=' || op === '=')) {
      const next = minor === undefined ? `${BigInt(major) + 1n}.0.0` : `${major}.${BigInt(minor) + 1n}.0`;
      const upper = compareVersions(current, next);
      return op === '>' ? upper >= 0 : op === '<=' ? upper < 0 : lower >= 0 && upper < 0;
    }
    switch (op) {
      case '>=': return lower >= 0;
      case '<=': return lower <= 0;
      case '<': return lower < 0;
      case '>': return lower > 0;
      default: return lower === 0;
    }
  }));
  return alternatives.every((set) => !set.includes(undefined)) && alternatives.some((set) => set.every(Boolean));
}
export interface Manifest {
  'dist-tags': { latest: string };
  time: Record<string, string>;
  versions: Record<string, { name: string; version: string; deprecated?: string; engines?: { node?: string }; dist: { integrity: string; tarball: string } }>;
}
export const metadata = async (fx: AutoEffects): Promise<Manifest> =>
  JSON.parse((await fx.download(new URL('orcacompass', fx.registry), 8 * 1024 * 1024)).toString('utf8'));

export function releaseReason(m: Manifest, target: string, current: string, installed: string, ageHours: number, now: number): string | undefined {
  if (!isStableVersion(target) || !isStableVersion(installed) || !isStableVersion(current)) return 'A version is not a plain stable release';
  if (m['dist-tags'].latest !== target) return 'The latest tag has changed';
  if (!isNewerStable(target, current) || !isNewerStable(target, installed)) return 'Release is not newer than both running and installed versions';
  const [major, minor] = target.split('.');
  if ([current, installed].some(v => v.split('.')[0] !== major || (major === '0' && v.split('.')[1] !== minor))) return 'Outside the allowed version line';
  const pkg = m.versions[target];
  if (!pkg || pkg.version !== target || pkg.name !== 'orcacompass') return 'Missing release metadata';
  if (pkg.deprecated) return 'Release is deprecated';
  if (!acceptsNode(pkg.engines?.node, process.versions.node)) return 'Node engine range is incompatible or unknown';
  const published = m.time?.[target];
  const time = typeof published === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(published) ? Date.parse(published) : NaN;
  if (!Number.isFinite(time) || now - time < ageHours * 3_600_000) return 'Release age is unknown or below the waiting period';
}

export async function globalVersion(dir: string, app: Extract<Installation, { eligible: true }>, fx: AutoEffects): Promise<string> {
  const version = await installedVersion(async (_cmd, args) => ({
    code: 0, stderr: '', stdout: await fx.node([app.npm, ...args, '--prefix', app.prefix], dir, 15_000),
  }));
  if (!version || !isStableVersion(version)) throw new Error('Cannot identify a stable installed version for rollback');
  return version;
}

export async function stage(path: string, m: Manifest, version: string, fx: AutoEffects): Promise<string> {
  const pkg = m.versions[version];
  if (!isStableVersion(version) || pkg?.name !== 'orcacompass' || pkg.version !== version) throw new Error('Invalid tarball metadata');
  const { integrity, tarball } = pkg.dist;
  const url = new URL(tarball);
  if (url.origin !== new URL(fx.registry).origin || url.username || url.password || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) throw new Error('Invalid tarball origin or integrity');
  const data = await fx.download(url, 64 * 1024 * 1024);
  if ('sha512-' + createHash('sha512').update(data).digest('base64') !== integrity) throw new Error('Tarball integrity mismatch');
  writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
  return integrity;
}

export async function swap(file: string, app: Extract<Installation, { eligible: true }>, dir: string, fx: AutoEffects, started?: (pid: number) => void): Promise<void> {
  await fx.node([app.npm, 'install', '--global', '--prefix', app.prefix, '--cache', join(dirname(file), 'npm-cache'), '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0', file], dir, 60_000, started);
}

export async function smoke(version: string, dir: string, fx: AutoEffects): Promise<void> {
  const entry = join(fx.root, 'dist', 'cli.js');
  if (await fx.node([entry, '--version'], dir, 10_000) !== version) throw new Error('Installed CLI reported the wrong version');
  if (!(await fx.node([entry, '--help'], dir, 10_000)).includes('usage: orcacompass')) throw new Error('Installed CLI help failed');
}
