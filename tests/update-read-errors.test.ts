import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The file system with a switch: a test can make one call fail the way Windows does while a scanner, an
// indexer or another reader has the file open, and can see which paths were touched.
const fault = vi.hoisted(() => ({
  open: undefined as ((path: string) => void) | undefined,
  rename: undefined as ((from: string, to: string) => void) | undefined,
  touched: [] as string[],
}));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    openSync: (path: string, ...rest: unknown[]) => {
      fault.touched.push(String(path));
      fault.open?.(String(path));
      return (real.openSync as (...a: unknown[]) => number)(path, ...rest);
    },
    renameSync: (from: string, to: string) => {
      fault.touched.push(String(to));
      fault.rename?.(String(from), String(to));
      return real.renameSync(from, to);
    },
  };
});

const { checkNow, claimAttempt, claimNotice, LOOKUP_LOCK, readUpdateState, statePath, transact } = await import('../src/update.js');
const { retryTransient, tryLock, unlock } = await import('../src/system/filelock.js');
const { main } = await import('../src/cli.js');
const { fakeDeps } = await import('./helpers/fakes.js');
const { saveJournal, readJournal, journalPath } = await import('../src/update-journal.js');
const { updateConfigFile } = await import('../src/config.js');
const { autoEffects } = await import('../src/auto-install.js');
const { PLACEMENTS_FILE, writeTable } = await import('../src/placements/table.js');
type PlacementTable = import('../src/types.js').PlacementTable;

const refusal = (code: string) => Object.assign(new Error(`${code}: operation not permitted`), { code });
const SAVED = { latest: '0.2.8', lastCheckAt: 5, answerSeq: 1, notified: [{ version: '0.2.8', at: 5 }], automatic: { highest: '0.2.8', failures: { '0.2.9': { count: 2, next: 9 } } } };
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oc-read-errors-'));
  file = statePath(dir);
  fault.open = fault.rename = undefined;
  fault.touched = [];
});
const failOpen = (code: string, times: number) => {
  let left = times;
  fault.open = (path) => {
    if (path === file && left-- > 0) throw refusal(code);
  };
};

describe('U1: update.json that is there and cannot be read', () => {
  it.each(['EPERM', 'EACCES', 'EBUSY', 'EMFILE', 'EIO'])('is never replaced by an empty state (%s)', (code) => {
    writeFileSync(file, JSON.stringify(SAVED));
    const before = readFileSync(file);
    failOpen(code, Infinity);
    expect(transact(dir, (s) => ({ next: { ...s, lastAttemptAt: 1 }, result: 'x' }))).toEqual({ ok: false, error: expect.stringContaining(`cannot read update.json: ${code}`) });
    expect(claimAttempt(dir, 24, () => 100 * 86_400_000)).toBeUndefined();
    fault.open = undefined;
    expect(readFileSync(file)).toEqual(before);
    expect(readUpdateState(dir)).toMatchObject(SAVED);
  });

  it('waits out a momentary refusal and keeps every field', () => {
    writeFileSync(file, JSON.stringify(SAVED));
    failOpen('EBUSY', 3);
    expect(transact(dir, (s) => ({ next: { ...s, lastAttemptAt: 7 }, result: s.latest }))).toEqual({ ok: true, result: '0.2.8' });
    expect(readUpdateState(dir)).toMatchObject({ ...SAVED, lastAttemptAt: 7 });
  });

  it('still starts from nothing when there is no file, and reads without the lock as before', () => {
    expect(transact(dir, (s) => ({ next: { ...s, lastAttemptAt: 7 }, result: Object.keys(s).length }))).toEqual({ ok: true, result: 0 });
    expect(readUpdateState(dir)).toEqual({ lastAttemptAt: 7 });
    // A reader outside a transaction writes nothing, so it may still take an unreadable file for no state.
    failOpen('EBUSY', Infinity);
    expect(readUpdateState(dir)).toEqual({});
    expect(() => readUpdateState(dir, true)).toThrow(/EBUSY/);
  });

  it('still replaces a file that is not JSON on the next write', () => {
    writeFileSync(file, '{"latest": "0.2');
    expect(transact(dir, (s) => ({ next: { ...s, lastAttemptAt: 7 }, result: true }))).toEqual({ ok: true, result: true });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ lastAttemptAt: 7 });
  });
});

describe('update --check when update.json cannot be read', () => {
  const NOW = 1_800_000_000_000;
  const STATE_LOCK = { staleMs: 10_000, liveOwnerMaxMs: 10_000 };
  const npm = (calls: string[][]) => async (_cmd: string, args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: '"0.2.9"', stderr: '' };
  };
  const change = (s: object) => ({ next: { ...s, lastAttemptAt: 1 }, result: 'x' });
  afterEach(() => vi.unstubAllEnvs());

  it('a transaction says when it was the file, and nothing when another process has the lock', () => {
    writeFileSync(file, JSON.stringify(SAVED));
    failOpen('EIO', Infinity);
    expect(transact(dir, change)).toEqual({ ok: false, error: expect.stringMatching(/^cannot read update\.json: EIO/) });
    fault.open = undefined;
    fault.rename = (_from, to) => { if (to === file) throw refusal('EISDIR'); };
    expect(transact(dir, change)).toEqual({ ok: false, error: expect.stringMatching(/^cannot write update\.json: EISDIR/) });
    fault.rename = undefined;
    expect(transact(dir, () => { throw new Error('no such release'); })).toEqual({ ok: false, error: 'no such release' });
    // Another process in its own transaction: no error to report, the caller may simply try later.
    const held = tryLock(`${file}.lock`, STATE_LOCK)!;
    expect(transact(dir, change)).toEqual({ ok: false });
    unlock(held);
    expect(transact(dir, change)).toEqual({ ok: true, result: 'x' });
  });

  it('checkNow reports the file, does not ask npm and leaves the file as it was', async () => {
    writeFileSync(file, JSON.stringify({ ...SAVED, attempt: { id: 'aaaaaaaaaaaaaaaa', seq: 1 } }));
    const before = readFileSync(file);
    const calls: string[][] = [];
    failOpen('EPERM', Infinity);
    expect(await checkNow(dir, npm(calls), () => NOW)).toEqual({ state: 'failed', error: expect.stringMatching(/^cannot read update\.json: EPERM/) });
    fault.open = undefined;
    expect(calls).toEqual([]);
    expect(readFileSync(file)).toEqual(before);
    // The same call once the file can be read again: the second attempt, after the one SAVED has answered.
    expect(await checkNow(dir, npm(calls), () => NOW)).toMatchObject({ ok: true, latest: '0.2.9', recorded: true });
    expect(readUpdateState(dir)).toMatchObject({ ...SAVED, latest: '0.2.9', lastAttemptAt: NOW, lastCheckAt: NOW, answerSeq: 2 });
  });

  it('checkNow is busy, and nothing else, while another process holds the state lock or the lookup lock', async () => {
    writeFileSync(file, JSON.stringify(SAVED));
    const calls: string[][] = [];
    // Its two seconds of waiting for the state lock pass with the lock still held.
    const state = tryLock(`${file}.lock`, STATE_LOCK)!;
    expect(await checkNow(dir, npm(calls), () => NOW)).toBe('busy');
    unlock(state);
    const lookup = tryLock(join(dir, 'update.lock'), LOOKUP_LOCK)!;
    expect(await checkNow(dir, npm(calls), () => NOW, { waitMs: 0 })).toBe('busy');
    unlock(lookup);
    expect(calls).toEqual([]);
  }, 20_000);

  it('the command names the file and the error, not another check that is not there', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc-read-errors-home-'));
    for (const name of ['ORCACOMPASS_HOME', 'HOME', 'USERPROFILE']) vi.stubEnv(name, home);
    writeFileSync(file, JSON.stringify(SAVED));
    const before = readFileSync(file);
    const calls: string[][] = [];
    const check = async (...flags: string[]) => {
      const out: string[] = [], err: string[] = [];
      const code = await main(['update', '--check', ...flags], { out: (s) => out.push(s), err: (s) => err.push(s) }, {
        ...fakeDeps, cacheDir: dir, now: NOW, update: { env: {}, spawn: () => true, run: npm(calls), version: '0.2.7', alive: () => false },
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };
    failOpen('EPERM', Infinity);
    for (const flags of [[], ['--json']]) {
      const refused = await check(...flags);
      expect(refused).toMatchObject({ code: 1, out: '' });
      expect(refused.err).toMatch(/^error: cannot record the check, so npm was not asked: cannot read update\.json: EPERM: operation not permitted$/);
      expect(refused.err).not.toContain('still running');
    }
    fault.open = undefined;
    expect(calls).toEqual([]);
    expect(readFileSync(file)).toEqual(before);
    expect(await check()).toMatchObject({ code: 0, err: '', out: expect.stringContaining('OrcaCompass 0.2.9 is available (this is 0.2.7).') });
    expect(calls).toHaveLength(1);
  });

  it('the command still says another check is running when one is', async () => {
    const home = mkdtempSync(join(tmpdir(), 'oc-read-errors-home-'));
    for (const name of ['ORCACOMPASS_HOME', 'HOME', 'USERPROFILE']) vi.stubEnv(name, home);
    const state = tryLock(`${file}.lock`, STATE_LOCK)!;
    const err: string[] = [];
    const code = await main(['update', '--check'], { out: () => {}, err: (s) => err.push(s) }, {
      ...fakeDeps, cacheDir: dir, now: NOW, update: { env: {}, spawn: () => true, run: npm([]), version: '0.2.7' },
    });
    unlock(state);
    expect(code).toBe(1);
    expect(err.join('\n')).toBe('error: another update check is still running; try again in a minute');
  }, 20_000);
});

describe('U2: a command with no notice to show', () => {
  const lockTouched = () => fault.touched.some((p) => p.includes('update.json.lock'));
  it('takes no lock and writes nothing', () => {
    writeFileSync(file, JSON.stringify({ latest: '0.2.7', lastAttemptAt: 1 }));
    const before = readFileSync(file);
    fault.touched = [];
    expect(claimNotice(dir, '0.2.7', () => 10)).toBeUndefined();
    expect(lockTouched()).toBe(false);
    expect(readFileSync(file)).toEqual(before);
  });
  it('still claims a pending notice under the lock, once', () => {
    writeFileSync(file, JSON.stringify({ latest: '0.2.8', lastAttemptAt: 1 }));
    fault.touched = [];
    expect(claimNotice(dir, '0.2.7', () => 10)).toMatchObject({ kind: 'available', latest: '0.2.8' });
    expect(lockTouched()).toBe(true);
    fault.touched = [];
    expect(claimNotice(dir, '0.2.7', () => 11)).toBeUndefined();
    expect(lockTouched()).toBe(false);
  });
});

describe('A2: a rename Windows refuses for a moment', () => {
  it('retryTransient tries again for the three transient codes only', () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let calls = 0;
      expect(retryTransient(() => { if (++calls < 3) throw refusal(code); return calls; })).toBe(3);
    }
    let calls = 0;
    expect(() => retryTransient(() => { calls++; throw refusal('ENOENT'); })).toThrow(/ENOENT/);
    expect(calls).toBe(1);
    calls = 0;
    expect(() => retryTransient(() => { calls++; throw refusal('EBUSY'); }, 4, 0)).toThrow(/EBUSY/);
    expect(calls).toBe(4);
  });

  const refuseTwice = (target: string) => {
    let left = 2;
    fault.rename = (_from, to) => {
      if (to === target && left-- > 0) throw refusal('EPERM');
    };
  };
  it('does not lose the recovery journal', () => {
    const fx = { ...autoEffects, consentHome: () => dir, root: join(dir, 'pkg') };
    const journal = { id: '11111111-1111-4111-8111-111111111111', dir, prefix: join(dir, 'prefix'), from: '0.2.7', to: '0.2.8', phase: 'swap' as const };
    refuseTwice(journalPath(fx));
    saveJournal(fx, journal);
    expect(readJournal(fx)).toEqual(journal);
  });
  it.each(['EBUSY', 'EPERM'])('does not lose a rebuilt placement table (%s)', (code) => {
    const cache = join(dir, 'cache');
    const target = join(cache, PLACEMENTS_FILE);
    const table = (version: string) => ({ schemaVersion: 6, version, agents: [] }) as unknown as PlacementTable;
    expect(writeTable(table('0.2.8'), cache)).toBeUndefined();
    let left = 3;
    fault.rename = (_from, to) => {
      if (to === target && left-- > 0) throw refusal(code);
    };
    fault.touched = [];
    expect(writeTable(table('0.2.9'), cache)).toBeUndefined();
    expect(fault.touched.filter((p) => p === target)).toHaveLength(4);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(table('0.2.9'));
    expect(readdirSync(cache)).toEqual([PLACEMENTS_FILE]);
    // A refusal that does not pass, and any other error, is still reported, with the old table and no temp file left.
    fault.rename = (_from, to) => { if (to === target) throw refusal(code); };
    expect(writeTable(table('0.3.0'), cache)).toMatch(new RegExp(code));
    fault.touched = [];
    fault.rename = (_from, to) => { if (to === target) throw refusal('EISDIR'); };
    expect(writeTable(table('0.3.0'), cache)).toMatch(/EISDIR/);
    expect(fault.touched.filter((p) => p === target)).toHaveLength(1);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(table('0.2.9'));
    expect(readdirSync(cache)).toEqual([PLACEMENTS_FILE]);
  });
  it('does not fail a settings change, and leaves no temp file when it does fail', () => {
    const config = join(dir, 'profile', 'config.json');
    mkdirSync(join(dir, 'profile'));
    refuseTwice(config);
    updateConfigFile((raw) => { raw.cursorAuto = false; }, config);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ cursorAuto: false });
    fault.rename = (_from, to) => { if (to === config) throw refusal('EISDIR'); };
    expect(() => updateConfigFile((raw) => { raw.cursorAuto = true; }, config)).toThrow(/EISDIR/);
    expect(fault.touched.filter((p) => p.endsWith('.tmp'))).toEqual([]);
    fault.rename = undefined;
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ cursorAuto: false });
  });
});
