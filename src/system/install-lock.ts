import { join } from 'node:path';
import { holds, tryLock, unlock, type Held } from './filelock.js';

// A local live installer may be answering an interactive prompt indefinitely. A dead local
// PID is reclaimed immediately. A heartbeat distinguishes long waits from reused PIDs.
const options = { liveOwnerMaxMs: 2 * 60 * 60_000, staleMs: 2 * 60 * 60_000, heartbeatMs: 30_000 };

export function acquireInstall(dir: string, handover?: string, delegate = false): Held | undefined {
  const path = join(dir, 'install.lock');
  const child = join(dir, 'install-child.lock');
  if (handover && holds({ path, content: handover }) && JSON.parse(handover).purpose === 'update') {
    const guard = tryLock(child, options);
    if (guard && holds({ path, content: handover })) return guard;
    if (guard) unlock(guard);
    return undefined;
  }
  const held = tryLock(path, { ...options, purpose: delegate ? 'update' : undefined });
  if (!held) return undefined;
  // A delegated installer can outlive its npx parent. Its independent PID still excludes us.
  const guard = tryLock(child, options);
  if (guard) {
    unlock(guard);
    return held;
  }
  unlock(held);
  return undefined;
}
