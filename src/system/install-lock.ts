import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { holds, tryLock, unlock, type Held } from './filelock.js';

// A local live installer may be answering an interactive prompt indefinitely. A dead local
// PID is reclaimed immediately. A heartbeat distinguishes long waits from reused PIDs.
const options = { liveOwnerMaxMs: 5 * 60_000, staleMs: 5 * 60_000, heartbeatMs: 30_000 };

export function installBusyReason(dir: string): string {
  try {
    const { purpose } = JSON.parse(readFileSync(join(dir, 'install.lock'), 'utf8'));
    return purpose === 'automatic' ? 'An automatic installation is in progress. Try again later.' : 'A manual installation is in progress. Try again later.';
  } catch { return 'The install lock is unavailable. Another installation may be in progress. Try again later.'; }
}

export function acquireInstall(dir: string, handover?: string, purpose: 'manual' | 'update' | 'automatic' = 'manual',
  onError?: (error: Error) => void): Held | undefined {
  const path = join(dir, 'install.lock');
  const settings = { ...options, createParent: false, onError };
  const child = join(dir, 'install-child.lock');
  if (handover && holds({ path, content: handover }) && JSON.parse(handover).purpose === 'update') {
    const guard = tryLock(child, settings);
    if (guard && holds({ path, content: handover })) return guard;
    if (guard) unlock(guard);
    return undefined;
  }
  const held = tryLock(path, { ...settings, purpose });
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
