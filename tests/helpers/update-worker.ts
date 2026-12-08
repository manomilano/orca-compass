import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { acquireInstall } from '../../src/system/install-lock.js';
import { unlock } from '../../src/system/filelock.js';
import type { Runner } from '../../src/system/run.js';
import { backgroundCheck, BACKGROUND_COMMAND, claimNotice, scheduleCheck } from '../../src/update.js';

// One independent OrcaCompass process of the update concurrency tests. It waits for the shared start time,
// then does one thing on the shared cache folder and prints what happened. Nothing here starts a process or
// asks npm: the spawner records its command line, and the lookup is a fake that records each call in a file.
//
//   hook <dir> <startAt> <lookups> <answer> <delayMs>      the check after a command; runs the lookup it started
//   background <dir> <startAt> <lookups> <answer> <delayMs> <id> <seq> [liveOwnerMaxMs]
//   notice <dir> <startAt> [stamp]                          claims the notice for 0.2.7
const [mode, dir, startAt, lookups, answer, delayMs, id, seq, liveOwnerMaxMs] = process.argv.slice(2) as string[];

const fakeNpm: Runner = async () => {
  appendFileSync(lookups!, `${process.pid}\n`);
  await new Promise((resolve) => setTimeout(resolve, Number(delayMs)));
  return { code: 0, stdout: JSON.stringify(answer), stderr: '' };
};
const lock = liveOwnerMaxMs ? { liveOwnerMaxMs: Number(liveOwnerMaxMs) } : {};

while (Date.now() < Number(startAt)) { /* spin so every process reaches the state at the same moment */ }

if (mode === 'hook') {
  let args: string[] | undefined;
  const scheduled = scheduleCheck('notify', 24, { dir: dir!, now: Date.now, spawn: (_cmd, a) => ((args = a), true), command: ['node', 'cli.js', BACKGROUND_COMMAND] });
  let checked: unknown = null;
  if (args) {
    // What the detached process would do with the command line it was given.
    const at = (flag: string) => args![args!.indexOf(flag) + 1]!;
    checked = await backgroundCheck(at('--cache-dir'), { id: at('--attempt'), seq: Number(at('--seq')) }, fakeNpm, Date.now);
  }
  process.stdout.write(JSON.stringify({ scheduled, checked }));
} else if (mode === 'background') {
  const checked = await backgroundCheck(dir!, { id: id!, seq: Number(seq) }, fakeNpm, Date.now, lock);
  process.stdout.write(JSON.stringify({ checked }));
} else if (mode === 'skill-only') {
  const { main } = await import('../../src/cli.js');
  const { autoEffects } = await import('../../src/auto-install.js');
  process.chdir(lookups!);
  const code = await main(['install', '--skill-only', '--yes'], { out() {}, err() {} }, {
    cacheDir: dir, update: { automatic: { ...autoEffects, consentHome: () => dir! } },
    install: { interactive: async () => {
      writeFileSync('entered', '');
      const deadline = Date.now() + 3000;
      while (!existsSync(answer!) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      return existsSync(answer!) ? 0 : 1;
    } },
  });
  process.stdout.write(JSON.stringify(code));
} else if (mode === 'install-lock') {
  const held = acquireInstall(dir!, lookups);
  process.stdout.write(JSON.stringify({ acquired: Boolean(held) }));
  if (held) unlock(held);
} else if (mode === 'notice') {
  const stamp = process.argv[5];
  const notice = claimNotice(dir!, '0.2.7', Date.now, undefined, stamp);
  process.stdout.write(JSON.stringify({ notice: notice?.latest ?? null, skill: notice?.skill?.version }));
} else {
  process.stderr.write(`unknown mode ${mode}`);
  process.exitCode = 2;
}
