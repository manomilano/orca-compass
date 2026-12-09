import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { diskVersion, globalVersion, installation, metadata, releaseReason, smoke, stage, swap, type AutoEffects } from './auto-install.js';
import { LEDGER_FILE, LOCK_FILE, readLedgerState } from './routing/reservations.js';
import { isNewerStable, isStableVersion } from './semver.js';
import { bundledSkill, refreshUserSkills } from './skill-refresh.js';
import { holds, processAlive, tryLock, unlock, type Held } from './system/filelock.js';
import { accountLockDir, installGroup, installLockOptions, profileInstallerActive, releaseInstall } from './system/install-lock.js';
import { clipMessage, observedVersion, readUpdateState, transact, type AutoResult, type AutoState, type BackgroundResult } from './update.js';
import { closeJournal, journalPath, previousFile, readJournal, saveJournal, stageFolder, startJournal, type Journal } from './update-journal.js';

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

function recordResult(dir: string, result: AutoResult, announceFailure = true): void {
  changeAuto(dir, a => {
    if (result.operation && a.lastResult?.operation === result.operation) return a;
    const key = result.version ?? 'lookup';
    const failures = { ...a.failures };
    let pending = a.pending ?? [];
    let highest = a.highest;
    if (result.kind === 'installed') {
      delete failures[key];
      delete failures.lookup;
      pending = pending.filter(v => v.kind !== 'failed');
      highest = result.version!;
    } else {
      failures[key] = { count: result.count, next: result.nextAttemptAt ?? 0 };
      if (['install', 'smoke', 'rollback'].includes(result.stage)) highest = result.from;
    }
    if (result.kind === 'installed' || (result.stage !== 'lookup' && announceFailure)) pending = [...pending, result].slice(-16);
    const reason = result.stopped ? 'Three attempts failed. Automatic updates for this release have stopped.' : result.error;
    return { ...a, highest, ...(['install', 'smoke', 'rollback', 'complete'].includes(result.stage) && { pausedAt: undefined, pauseNotice: undefined }), phase: 'idle', reason, lastResult: result, candidate: result.version ?? undefined, pending, failures };
  });
}

function failed(dir: string, from: string, version: string | null, at: number, stage: string, error: unknown, operation?: string): AutoResult {
  const count = (readUpdateState(dir).automatic?.failures?.[version ?? 'lookup']?.count ?? 0) + 1;
  const stopped = Boolean(version && count >= 3);
  return { kind: 'failed', from, version, at, stage, operation, count, error: clipMessage((error as Error).message),
    ...(stopped ? { stopped } : { nextAttemptAt: at + retryDelay(count) }) };
}

function paused(dir: string, installed: string): boolean {
  if (!isStableVersion(installed)) return true;
  const before = readUpdateState(dir);
  const observed = observedVersion(before, installed);
  if (observed !== before) changeAuto(dir, a => observedVersion({ automatic: a }, installed).automatic!);
  return observed.automatic?.pausedAt === installed;
}

type App = Extract<Awaited<ReturnType<typeof installation>>, { eligible: true }>;

async function runSwap(j: Journal, file: string, app: App, fx: AutoEffects): Promise<void> {
  let child: Held | undefined;
  try {
    await swap(file, app, j.dir, fx, pid => {
      // The npm process can outlive a killed Node parent. Publish its own PID to the
      // same account gate manual installers respect, and to the recovery journal.
      const path = join(accountLockDir(fx.consentHome()), 'install-child.lock');
      const record = JSON.stringify({ pid, host: hostname(), purpose: 'automatic', token: j.id });
      child = tryLock(path, { ...installLockOptions, record });
      if (!child) throw new Error('Cannot protect npm during the swap');
      j.npmPid = pid;
      j.startedAt = Date.now();
      saveJournal(fx, j);
    });
  } finally { if (child) unlock(child); }
}

async function restore(j: Journal, app: App, fx: AutoEffects, now: () => number, step: string, problem: string, cwd = j.dir): Promise<AutoResult> {
  let rollbackError = '';
  try {
    const archive = previousFile(j);
    await runSwap(j, archive, app, fx);
  }
  catch (e) { rollbackError = (e as Error).message; }
  try {
    await smoke(j.from, cwd, fx);
    return failed(cwd, j.from, j.to, now(), step, Error(`Restored and tested ${j.from}. ${problem}`), j.id);
  } catch (e) {
    return failed(cwd, j.from, j.to, now(), 'rollback', Error(`Rollback failed: ${rollbackError || (e as Error).message}`), j.id);
  }
}

function installedResult(j: Journal, fx: AutoEffects, now: () => number): AutoResult {
  let previous: Buffer | undefined;
  if (!j.skillRefresh) {
    try {
      const bytes = readFileSync(join(stageFolder(j), 'skill.previous'));
      if (createHash('sha256').update(bytes).digest('hex') === j.skillDigest) previous = bytes;
    } catch { /* refresh records unavailable bytes */ }
    j.skillRefresh = refreshUserSkills(fx.consentHome, fx.root, previous);
    saveJournal(fx, j);
  }
  const skillRefresh = j.skillRefresh;
  return { kind: 'installed', from: j.from, version: j.to, at: now(), stage: 'complete', count: 0, operation: j.id, skillRefresh };
}

// Finish recording before removing either the archive or the journal. A later worker can
// repeat this step without queuing the same result twice.
async function recover(j: Journal, dir: string, fx: AutoEffects, now: () => number): Promise<void> {
  if (j.npmPid && j.startedAt && Date.now() - j.startedAt < installLockOptions.staleMs && processAlive(j.npmPid)) return;
  const cwd = statSync(j.dir, { throwIfNoEntry: false })?.isDirectory() ? j.dir : dir;
  const saved = readUpdateState(cwd).automatic?.lastResult;
  if (j.phase === 'staging' || saved?.operation === j.id) {
    closeJournal(fx, j, saved?.operation === j.id && saved.stage === 'rollback');
    return;
  }
  // Another installer may have repaired or deliberately changed the package after the crash.
  // In that case its version is authoritative and the interrupted worker must not roll it back.
  let reported: string | undefined;
  try { reported = await fx.node([join(fx.root, 'dist', 'cli.js'), '--version'], cwd, 10_000); }
  catch { /* missing or broken entry: continue with the verified rollback */ }
  if (reported && isStableVersion(reported) && reported !== j.to && reported !== j.from) {
    changeAuto(cwd, a => ({ ...a, phase: 'idle', reason: `A manual installation of ${reported} superseded the interrupted update.` }));
    closeJournal(fx, j, false);
    return;
  }
  let result: AutoResult | undefined;
  try {
    await smoke(j.to, cwd, fx);
  } catch (e) {
    // A crash before the rename can leave a perfectly good previous CLI.
    try {
      await smoke(j.from, cwd, fx);
      result = failed(cwd, j.from, j.to, now(), 'install', Error(`Interrupted update. Tested previous CLI ${j.from}.`), j.id);
    } catch {
      const busy = idleReason(dir, now(), fx.quietMs) ?? (dir === cwd ? undefined : idleReason(cwd, now(), fx.quietMs));
      if (busy) {
        changeAuto(dir, a => ({ ...a, phase: 'deferred', reason: 'Interrupted update recovery: ' + busy }));
        return;
      }
      result = await restore(j, { eligible: true, prefix: j.prefix, npm: fx.npmCli() }, fx, now, 'smoke', (e as Error).message, cwd);
    }
  }
  result ??= installedResult(j, fx, now);
  recordResult(cwd, result);
  closeJournal(fx, j, result.stage === 'rollback');
}

export async function automaticUpdate(dir: string, current: string, check: () => Promise<BackgroundResult>, fx: AutoEffects,
  now: () => number, allowedAge: () => number | undefined, callerConfigs: string[] = []): Promise<void> {
  if (allowedAge() === undefined || profileInstallerActive(dir) || profileInstallerActive(accountLockDir(fx.consentHome()))) return;
  const waiter = tryLock(join(dir, 'update-waiter.lock'), installLockOptions);
  if (!waiter) return;
  let locks: Held[] | undefined;
  let journal: Journal | undefined;
  const deadline = performance.now() + 34 * 60_000;
  const permit = () => holds(waiter) && (!locks || locks.every(holds)) ? allowedAge() : undefined;
  const set = (patch: Partial<AutoState>) => changeAuto(dir, a => ({ ...a, ...patch }));
  const defer = (reason: string) => set({ phase: 'deferred', reason });
  try {
    if (existsSync(journalPath(fx))) {
      locks = installGroup(dir, fx.root, fx.consentHome, 'automatic');
      if (!locks || permit() === undefined) return;
      const path = journalPath(fx);
      let recoveryPath = path;
      try {
        let prior: Journal | undefined;
        try { prior = readJournal(fx); }
        catch (e) {
          const aside = path + '.unreadable-' + randomUUID();
          renameSync(path, aside);
          recoveryPath = aside;
          throw Error(`Moved unreadable update journal aside: ${(e as Error).message}`);
        }
        if (prior) await recover(prior, dir, fx, now);
        return;
      } catch (e) {
        set({ recoveryError: { at: now(), path: recoveryPath, message: clipMessage((e as Error).message) } });
      }
      releaseInstall(locks);
      locks = undefined;
      // A recovery error must not silence release checks. Leave any further swap to a later worker.
      await check();
      return;
    }
    const retry = readUpdateState(dir).automatic?.failures?.lookup;
    if (retry && now() < retry.next) return;
    const lookup = await check();
    if (typeof lookup !== 'object' || !lookup.recorded) return;
    if (!lookup.ok) {
      recordResult(dir, failed(dir, current, null, now(), 'lookup', Error(lookup.error)));
      return;
    }
    if (retry) changeAuto(dir, a => {
      const { lookup: _lookup, ...failures } = a.failures ?? {};
      return { ...a, failures, reason: undefined };
    });
    const installed = diskVersion(fx);
    if (installed && paused(dir, installed)) return;
    const candidate = lookup.latest;
    if (!candidate || !isNewerStable(candidate, current)) {
      set({ candidate: undefined, phase: 'idle', reason: undefined });
      return;
    }
    const failure = readUpdateState(dir).automatic?.failures?.[candidate];
    if (failure && (failure.count >= 3 || now() < failure.next)) {
      return defer(failure.count >= 3 ? 'Three attempts failed. Automatic updates for this release have stopped.' : 'Waiting for the next retry time');
    }
    set({ candidate, phase: 'idle', reason: undefined });
    let remaining = fx.waitMs;
    const activity = () => idleReason(dir, now(), fx.quietMs) ??
      (now() - lookup.at < fx.quietMs ? 'The command that started the check ran recently' : undefined);
    let step = 'eligibility';
    let previous = current;
    let result: AutoResult;
    try {
      const app = await installation(dir, fx, callerConfigs);
      set({ root: fx.root, eligible: app.eligible, eligibilityReason: app.eligible ? undefined : app.reason });
      if (!app.eligible) {
        if (app.failure) throw Error(app.reason);
        return defer(app.reason);
      }
      step = 'metadata';
      previous = await globalVersion(dir, app, fx);
      if (paused(dir, previous)) return;
      const m = await metadata(fx);
      const age = permit();
      if (age === undefined) return defer('Automatic updates were disabled');
      const reason = releaseReason(m, candidate, current, previous, age, now());
      if (reason) return defer(reason);
      let busy = activity();
      for (;;) {
        if (busy) set({ phase: 'waiting', reason: busy });
        while (busy) {
          if (remaining <= 0) return defer(busy);
          const interval = Math.min(fx.pollMs, remaining);
          remaining -= interval;
          await fx.sleep(interval);
          if (permit() === undefined) return defer('Automatic updates were disabled');
          busy = activity();
        }
        locks = installGroup(dir, fx.root, fx.consentHome, 'automatic');
        if (!locks || permit() === undefined || readJournal(fx)) return;
        step = 'staging';
        journal = startJournal(fx, dir, app.prefix, previous, candidate);
        const folder = stageFolder(journal);
        const nextFile = join(folder, 'next.tgz');
        const nextIntegrity = await stage(nextFile, m, candidate, fx);
        journal.integrity = await stage(join(folder, 'previous.tgz'), m, previous, fx);
        step = 'recheck';
        const checked = await installation(dir, fx, callerConfigs);
        if (!checked.eligible) {
          set({ eligible: false, eligibilityReason: checked.reason });
          if (checked.failure) throw Error(checked.reason);
          return defer(checked.reason);
        }
        if (checked.prefix !== app.prefix || checked.npm !== app.npm || await globalVersion(dir, checked, fx) !== previous)
          return defer('The global installation changed during staging');
        const fresh = await metadata(fx);
        const finalAge = permit();
        if (finalAge === undefined) return defer('Automatic updates were disabled');
        const veto = releaseReason(fresh, candidate, current, previous, finalAge, now());
        if (veto) return defer(veto);
        if (fresh.versions[candidate]?.dist.integrity !== nextIntegrity || fresh.versions[previous]?.dist.integrity !== journal.integrity)
          throw Error('Release integrity changed during staging');
        set({ phase: 'installing', reason: undefined });
        const active = activity();
        if (active) {
          closeJournal(fx, journal, false);
          journal = undefined;
          releaseInstall(locks);
          locks = undefined;
          busy = active;
          continue;
        }
        if (performance.now() >= deadline) return defer('Install deadline is too close for a verified swap');
        const skill = bundledSkill(fx.root);
        if (skill) {
          writeFileSync(join(folder, 'skill.previous'), skill, { flag: 'wx', mode: 0o600 });
          journal.skillDigest = createHash('sha256').update(skill).digest('hex');
        }
        journal.phase = 'swap';
        saveJournal(fx, journal);
        step = 'install';
        try {
          await runSwap(journal, nextFile, app, fx);
          step = 'smoke';
          await smoke(candidate, dir, fx);
        } catch (e) {
          result = await restore(journal, app, fx, now, step, (e as Error).message);
          break;
        }
        result = installedResult(journal, fx, now);
        break;
      }
    } catch (e) {
      if (journal?.phase === 'swap') throw e;
      result = failed(dir, previous, candidate, now(), step, e, journal?.id);
    }
    recordResult(dir, result, allowedAge() !== undefined);
    if (journal?.phase === 'swap') closeJournal(fx, journal, result.stage === 'rollback');
  } finally {
    try { if (journal?.phase === 'staging') closeJournal(fx, journal, false); }
    finally { if (locks) releaseInstall(locks); unlock(waiter); }
  }
}
