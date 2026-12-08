import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { holds, lockActive, tryLock, unlock, type Held } from './filelock.js';

// A local live installer may be answering an interactive prompt indefinitely. A dead local
// PID is reclaimed immediately. A heartbeat distinguishes long waits from reused PIDs.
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
    const base = account();
    paths.push(join(base, '.orcacompass-install.lock'), join(base, '.orcacompass-' + packageKey(root) + '.lock'));
  } catch (e) { unavailable('account install.lock', e as Error); }
  if (warned && !warn) return undefined;
  for (const path of paths) {
    let error: Error | undefined;
    const held = acquirePath(path, purpose, handover, e => { error = e; }, group[0]?.content);
    if (held) { group.push(held); continue; }
    const active = [path, path.replace(/\.lock$/, '-child.lock'), path + '.takeover'].find(file => lockActive(file, installLockOptions));
    if (warn && !active) {
      unavailable(path, error ?? new Error('The lock changed during acquisition'));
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
