// Foreground test child. Only the filesystem and process exit are real.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { autoEffects, OFFICIAL_REGISTRY } from '../../src/auto-install.js';
import { automaticUpdate } from '../../src/automatic-update.js';

const [home, fault, action] = process.argv.slice(2) as [string, string, string];
const cache = join(home, 'cache'), prefix = join(home, 'prefix');
const root = join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules/orcacompass');
const file = join(home, 'installed.txt');
const old = '0.2.7', next = '0.2.8';
const bytes = Buffer.from('offline archive');
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
for (const path of [cache, root, join(prefix, 'bin')]) mkdirSync(path, { recursive: true });
if (action === 'interrupt') writeFileSync(file, old);
const manifest = {
  'dist-tags': { latest: next }, time: { [next]: '2020-01-01T00:00:00Z' },
  versions: Object.fromEntries([old, next].map(version => [version, {
    name: 'orcacompass', version, engines: { node: '>=20' }, dist: { integrity, tarball: OFFICIAL_REGISTRY + version + '.tgz' },
  }])),
};
const fx = {
  ...autoEffects, root, consentHome: () => home, npmCli: () => 'fixture', quietMs: 0, waitMs: 0,
  download: async (url: URL) => {
    if (action === 'interrupt' && fault === 'staging' && url.pathname.endsWith('.tgz')) process.exit(77);
    return url.pathname.endsWith('.tgz') ? bytes : Buffer.from(JSON.stringify(manifest));
  },
  node: async (args: string[], _cwd: string, _timeout: number, started?: (pid: number) => void) => {
    switch (args[1]) {
      case 'root': return dirname(root);
      case 'prefix': return prefix;
      case 'config': return args.includes('registry') ? OFFICIAL_REGISTRY : 'proxy=null\nhttps-proxy=null\nca=null\ncafile=null';
      case 'ls': return JSON.stringify({ dependencies: { orcacompass: { version: readFileSync(file, 'utf8') } } });
      case 'install':
        if (action === 'interrupt') {
          if (fault === 'live-child') started?.(process.ppid);
          writeFileSync(file, fault === 'broken' ? 'broken' : next);
          process.exit(77);
        }
        if (!args.at(-1)?.endsWith('previous.tgz')) throw Error('unexpected install');
        writeFileSync(file, old);
        return '';
      case '--version': return readFileSync(file, 'utf8');
      case '--help': return 'usage: orcacompass';
      default: throw Error('unexpected command');
    }
  },
};
await automaticUpdate(cache, action === 'interrupt' ? old : next,
  async () => action === 'interrupt' ? { ok: true, latest: next, recorded: true, at: 0 } : 'answered', fx, Date.now, () => 72);
