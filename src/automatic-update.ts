import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { globalVersion, installation, metadata, releaseReason, smoke, stage, swap, type AutoEffects } from './auto-install.js';
import { LEDGER_FILE, LOCK_FILE, readLedgerState } from './routing/reservations.js';
import { isNewerStable } from './semver.js';
import { bundledSkill, refreshUserSkills } from './skill-refresh.js';
import { holds, unlock, type Held } from './system/filelock.js';
import { acquireInstall } from './system/install-lock.js';
import { clipMessage, readUpdateState, transact, type AutoResult, type AutoState, type BackgroundResult, type CheckResult } from './update.js';

export function idleReason(dir: string, now: number, quiet: number): string | undefined {
  if (existsSync(join(dir, LOCK_FILE))) return 'Reservation ledger is busy';
  const state = readLedgerState(dir);
  if (state.error || state.corrupt) return 'Reservation ledger cannot be read';
  if (state.ledger.reservations.some(r => r.state === 'pending' || r.state === 'running')) return 'A worker is reserved';
  try {
    if (now - statSync(join(dir, LEDGER_FILE)).mtimeMs < quiet) return 'Recent reservation ledger activity';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'Cannot check ledger activity';
  }
}

export function retryDelay(count: number): number {
  return Math.min(7, 2 ** (count - 1)) * 86_400_000;
}

function changeAuto(dir: string, change: (state: AutoState) => AutoState): void {
  const t = transact(dir, s => ({ next: { ...s, automatic: change(s.automatic ?? {}) }, result: true }), 2_000);
  if (!t.ok) throw new Error('Cannot save automatic update state');
}

export async function automaticUpdate(dir: string, current: string, check: () => Promise<BackgroundResult>, fx: AutoEffects,
  now: () => number, allowedAge: () => number | undefined): Promise<void> {
  if (allowedAge() === undefined) return;
  const held = acquireInstall(dir, undefined, 'automatic');
  if (!held) return;
  try {
    const retry = readUpdateState(dir).automatic?.failures?.lookup;
    if (retry && now() < retry.next) return;
    const lookup = await check();
    if (typeof lookup === 'object' && lookup.recorded) await installCandidate(dir, current, lookup, fx, now, allowedAge, held);
  } finally { unlock(held); }
}

async function installCandidate(dir: string, current: string, lookup: CheckResult, fx: AutoEffects,
  now: () => number, allowedAge: () => number | undefined, held: Held): Promise<void> {
  // Leave the detached process enough of its 40-minute deadline to finish a swap and rollback.
  const swapDeadline = performance.now() + 34 * 60_000;
  let folder: string | undefined;
  let step = 'lookup';
  const candidate = lookup.ok ? lookup.latest ?? undefined : undefined;
  const key = candidate ?? 'lookup';
  const set = (patch: Partial<AutoState>) => changeAuto(dir, a => ({ ...a, ...patch }));
  const defer = (reason: string) => set({ phase: 'deferred', reason });
  const permission = () => holds(held) ? allowedAge() : undefined;
  let previous = current;
  function finish(result: AutoResult) {
    changeAuto(dir, a => {
      const failures = { ...a.failures };
      if (result.kind === 'installed') {
        delete failures[key];
        delete failures.lookup;
      } else failures[key] = { count: result.count, next: result.nextAttemptAt ?? 0 };
      const reason = result.stopped ? 'Three attempts failed. Automatic updates for this release have stopped.' : result.error;
      return { ...a, phase: 'idle', reason, lastResult: result, pending: [...a.pending ?? [], result].slice(-16), failures };
    });
  }
  try {
    const failure = readUpdateState(dir).automatic?.failures?.[key];
    if (failure && ((candidate && failure.count >= 3) || now() < failure.next)) {
      set({ candidate, phase: 'deferred', reason: failure.count >= 3 && candidate
        ? 'Three attempts failed. Automatic updates for this release have stopped.' : 'Waiting for the next retry time' });
      return;
    }
    set({ candidate, phase: 'idle', reason: undefined });
    step = 'eligibility';
    const app = await installation(dir, fx);
    set({ root: fx.root, eligible: app.eligible, eligibilityReason: app.eligible ? undefined : app.reason });
    if (!app.eligible) {
      if (app.failure) throw new Error(app.reason);
      return defer(app.reason);
    }
    step = 'lookup';
    if (!lookup.ok) throw new Error(lookup.error);
    if (!candidate || !isNewerStable(candidate, current)) return;
    step = 'metadata';
    previous = await globalVersion(dir, app, fx);
    const m = await metadata(fx);
    const age = permission();
    if (age === undefined) return defer('Automatic updates were disabled');
    const reason = releaseReason(m, candidate, current, previous, age, now());
    if (reason) return defer(reason);
    let remaining = fx.waitMs;
    const activity = () => idleReason(dir, now(), fx.quietMs) ??
      (now() - lookup.at < fx.quietMs ? 'The command that started the check ran recently' : undefined);
    async function waitForQuiet(): Promise<boolean> {
      let waiting = false;
      for (;;) {
        const busy = activity();
        if (!busy) return true;
        if (remaining <= 0) { defer(busy); return false; }
        if (!waiting) { set({ phase: 'waiting', reason: busy }); waiting = true; }
        const pause = Math.min(fx.pollMs, remaining);
        remaining -= pause;
        await fx.sleep(pause);
        if (permission() === undefined) { defer('Automatic updates were disabled'); return false; }
      }
    }
    if (!await waitForQuiet()) return;

    step = 'staging';
    folder = mkdtempSync(join(dir, 'install-'));
    const nextFile = join(folder, 'next.tgz'), oldFile = join(folder, 'previous.tgz');
    const nextIntegrity = await stage(nextFile, m, candidate, fx);
    const oldIntegrity = await stage(oldFile, m, previous, fx);
    step = 'recheck';
    for (;;) {
      const checked = await installation(dir, fx);
      if (!checked.eligible) {
        set({ eligible: false, eligibilityReason: checked.reason });
        if (checked.failure) throw new Error(checked.reason);
        return defer(checked.reason);
      }
      if (checked.prefix !== app.prefix || checked.npm !== app.npm || await globalVersion(dir, checked, fx) !== previous)
        return defer('The global installation changed during staging');
      const fresh = await metadata(fx);
      const finalAge = permission();
      if (finalAge === undefined) return defer('Automatic updates were disabled');
      const veto = releaseReason(fresh, candidate, current, previous, finalAge, now());
      if (veto) return defer(veto);
      if (fresh.versions[candidate]?.dist.integrity !== nextIntegrity || fresh.versions[previous]?.dist.integrity !== oldIntegrity)
        throw new Error('Release integrity changed during staging');
      set({ phase: 'installing', reason: undefined });
      const busy = idleReason(dir, now(), fx.quietMs);
      if (!busy) break;
      if (!await waitForQuiet()) return;
    }
    if (performance.now() >= swapDeadline) return defer('Install deadline is too close for a verified swap');
    const previousSkill = bundledSkill(fx.root);
    step = 'install';
    try {
      await swap(nextFile, app, dir, fx);
      step = 'smoke';
      await smoke(candidate, dir, fx);
    } catch (e) {
      const problem = (e as Error).message;
      try {
        await swap(oldFile, app, dir, fx);
        await smoke(previous, dir, fx);
      } catch (rollback) {
        step = 'rollback';
        throw new Error(`Rollback failed: ${clipMessage((rollback as Error).message).slice(0, 220)}. Original failure: ${problem}`);
      }
      throw new Error(`Restored and tested ${previous}. ${problem}`);
    }
    const skillRefresh = refreshUserSkills(fx.consentHome, fx.root, previousSkill);
    finish({ kind: 'installed', from: previous, version: candidate, at: now(), stage: 'complete', count: 0, skillRefresh });
  } catch (e) {
    const at = now();
    const count = (readUpdateState(dir).automatic?.failures?.[key]?.count ?? 0) + 1;
    const stopped = Boolean(candidate && count >= 3);
    finish({ kind: 'failed', from: current, version: candidate ?? null, at, stage: step,
      error: clipMessage((e as Error).message), count, ...(stopped ? { stopped } : { nextAttemptAt: at + retryDelay(count) }) });
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
