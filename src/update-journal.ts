import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { AutoResult } from './update.js';
import type { AutoEffects } from './auto-install.js';
import { isStableVersion } from './semver.js';
import { retryTransient } from './system/filelock.js';
import { packageKey } from './system/install-lock.js';

export interface Journal {
  id: string;
  dir: string;
  prefix: string;
  from: string;
  to: string;
  phase: 'staging' | 'swap';
  integrity?: string;
  skillDigest?: string;
  skillRefresh?: string;
  npmPid?: number;
  startedAt?: number;
}
export const journalPath = (fx: AutoEffects) => join(fx.consentHome(), '.orcacompass', 'recovery', packageKey(fx.root) + '.json');
export const stageFolder = (j: Journal) => join(j.dir, 'install-' + j.id);

export function readJournal(fx: AutoEffects, path = journalPath(fx)): Journal | undefined {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  const j: Journal = JSON.parse(text);
  if (!j || !/^[0-9a-f-]{36}$/.test(j.id) || !isAbsolute(j.dir) || !isAbsolute(j.prefix) ||
      !isStableVersion(j.from) || !isStableVersion(j.to) || !['staging', 'swap'].includes(j.phase))
    throw new Error('Invalid automatic update journal: ' + path);
  return j;
}

export function saveJournal(fx: AutoEffects, j: Journal): void {
  const path = journalPath(fx);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID();
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(j)); fsyncSync(fd); }
    finally { closeSync(fd); }
    retryTransient(() => renameSync(temp, path));
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}

export function startJournal(fx: AutoEffects, dir: string, prefix: string, from: string, to: string): Journal {
  const journal: Journal = { id: randomUUID(), dir: realpathSync(dir), prefix, from, to, phase: 'staging' };
  // Persist the name before creating anything, including before the first download.
  saveJournal(fx, journal);
  mkdirSync(stageFolder(journal), { mode: 0o700 });
  return journal;
}

export function closeJournal(fx: AutoEffects, j: Journal, keepBackup: boolean): void {
  const folder = stageFolder(j);
  if (existsSync(folder)) {
    if (relative(realpathSync(folder), folder)) throw new Error('Staging location changed during update');
    if (keepBackup) {
      for (const name of ['next.tgz', 'npm-cache', 'skill.previous']) rmSync(join(folder, name), { force: true, recursive: true });
    } else rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
  const path = journalPath(fx);
  if (keepBackup) retryTransient(() => renameSync(path, path + '.' + j.id + '.repair'));
  else retryTransient(() => unlinkSync(path));
}

export function previousFile(j: Journal): string {
  const file = join(stageFolder(j), 'previous.tgz');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024 || relative(realpathSync(file), file) ||
      'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64') !== j.integrity)
    throw new Error('Staged rollback tarball failed its integrity check');
  return file;
}

/** A command for the user in PowerShell or a POSIX shell. This process never executes it. */
export function repairAdvice(fx: AutoEffects, event: AutoResult): string | undefined {
  try {
    if (!event.operation || !/^[0-9a-f-]{36}$/.test(event.operation)) return;
    const j = readJournal(fx, journalPath(fx) + '.' + event.operation + '.repair') ?? readJournal(fx);
    if (!j || j.id !== event.operation || j.from !== event.from || j.to !== event.version) return;
    // PowerShell recognizes smart quotes as delimiters. Fall back for those or control characters.
    const paths = j.prefix + j.dir;
    if (/[\x00-\x1f\x7f]/u.test(paths) || (process.platform === 'win32' && /[‘’‚‛]/u.test(paths))) return;
    previousFile(j);
    return `To restore ${j.from} in ${process.platform === 'win32' ? 'PowerShell' : 'a POSIX shell'}, run ${repairCommand(j)}`;
  } catch { return; }
}

function repairCommand(j: Journal): string {
  const quote = (value: string) => "'" + value.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") + "'";
  return 'npm install -g --offline --ignore-scripts --no-audit --no-fund --prefix ' + quote(j.prefix) + ' ' + quote(join(stageFolder(j), 'previous.tgz'));
}
