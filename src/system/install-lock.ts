import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { holds, lockActive, tryLock, unlock, type Held } from './filelock.js';

// A dead local PID is reclaimed immediately. The heartbeat distinguishes an active install from a reused PID.
export const installLockOptions = { liveOwnerMaxMs: 5 * 60_000, staleMs: 5 * 60_000, heartbeatMs: 30_000 };

export function acquireInstall(dir: string, handover?: string, purpose: 'manual' | 'update' | 'automatic' = 'manual',
  onError?: (error: Error) => void): Held | undefined {
  return acquirePath(join(dir, 'install.lock'), purpose, handover, onError);
}

type Purpose = 'manual' | 'update' | 'automatic';
function acquirePath(path: string, purpose: Purpose, handover?: string, onError?: (error: Error) => void, record?: string): Held | undefined {
  const settings = { ...installLockOptions, createParent: false, onError };
  const child = path.replace(/\.lock$/, '-child.lock');
  if (handover && holds({ path, content: handover }) && JSON.parse(handover).purpose === 'update') {
    const guard = tryLock(child, settings);
    if (guard && holds({ path, content: handover })) return guard;
    if (guard) unlock(guard);
    return undefined;
  }
  const held = tryLock(path, { ...settings, purpose, record });
  if (!held) return undefined;
  // A delegated installer can outlive its npx parent. Its independent PID still excludes us.
  const guard = tryLock(child, settings);
  if (guard) {
    unlock(guard);
    return held;
  }
  unlock(held);
  return undefined;
}

export function packageKey(root: string): string {
  const path = resolve(root);
  return createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex');
}

export function profileInstallerActive(dir: string, base = 'install'): boolean {
  return [base + '.lock', base + '-child.lock'].some(name => lockActive(join(dir, name), installLockOptions));
}

export function accountLockDir(home: string): string {
  return join(home, '.orcacompass', 'locks');
}

/** The folder at or above the account lock folder that is a Git repository, if any: no lock is written into one. */
export function accountRepository(home: string): string | undefined {
  for (let p = accountLockDir(realpathSync(home)); ; p = dirname(p)) {
    if (existsSync(join(p, '.git'))) return p;
    if (p === dirname(p)) return undefined;
  }
}

function prepareAccountLocks(home: string): string {
  const base = realpathSync(home);
  const dir = accountLockDir(base);
  if (accountRepository(base)) throw Error('Account lock folder is in a repository');
  for (const path of [dirname(dir), dir]) {
    if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
    if (relative(realpathSync(path), path)) throw Error('Linked account lock folder');
  }
  return dir;
}

export function releaseInstall(group: Held[]): void {
  for (const held of group.reverse()) unlock(held);
}

/** npx may run the installer from a different root than the npm prefix it will change.
 * The account gate covers that case without a foreground npm discovery command. */
export function installGroup(dir: string, root: string, account: () => string, purpose: Purpose, handover?: string,
  warn?: (message: string) => void): Held[] | undefined {
  const group: Held[] = [];
  let warned = false;
  const unavailable = (path: string, error: Error) => {
    if (!warned) warn?.(`Warning: cannot lock ${path}: ${error.message}. Continuing.`);
    warned = true;
  };
  const paths: string[] = [];
  const profile = join(dir, 'install.lock');
  try {
    statSync(dir);
    paths.push(profile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unavailable(profile, e as Error);
  }
  try {
    const base = prepareAccountLocks(account());
    paths.push(join(base, 'install.lock'), join(base, packageKey(root) + '.lock'));
  } catch { if (!warn) return undefined; }
  if (warned && !warn) return undefined;
  for (const path of paths) {
    let error: Error | undefined;
    let held: Held | undefined;
    let active: string | undefined;
    // Retry a disappearing owner before diagnosing a conflict or an unavailable path.
    for (let attempt = 0; attempt < 2; attempt++) {
      error = undefined;
      held = acquirePath(path, purpose, handover, e => { error = e; }, group[0]?.content);
      if (held) break;
      active = [path, path.replace(/\.lock$/, '-child.lock'), path + '.takeover'].find(file => lockActive(file, installLockOptions));
      if (active || !warn) break;
    }
    if (held) { group.push(held); continue; }
    if (warn && !active && error) {
      if (path === profile) unavailable(path, error);
      continue;
    }
    releaseInstall(group);
    if (warn) {
      let automatic = false;
      try { automatic = JSON.parse(readFileSync(active ?? path, 'utf8')).purpose === 'automatic'; } catch { /* child or initializing owner */ }
      throw new Error(`${automatic ? 'An automatic' : 'A manual'} installation is in progress. Try again later.`);
    }
    return undefined;
  }
  return group;
}
