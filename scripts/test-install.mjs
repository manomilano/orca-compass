import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Real npm/npx and skills, with a local registry for unpublished test releases.
// Every write goes to a temporary profile, npm prefix and cache; nothing is published.
const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run with npm run test:install');
const npxCli = join(dirname(npmCli), 'npx-cli.js');
const root = mkdtempSync(join(tmpdir(), 'orcacompass install-'));
const source = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'));
const skill = readFileSync(join(sourceRoot, 'skills/orcacompass/SKILL.md'), 'utf8');
const fixtureSkill = version => skill.replaceAll('--skill ' + source.version, '--skill ' + version) + `\nInstallation test fixture ${version}.\n`;
// The newest release on npm, exactly as published: its users must be able to update to this source.
const published = await fetch('https://registry.npmjs.org/orcacompass/latest', { signal: AbortSignal.timeout(30_000) }).then(response => response.json());
const [major, minor, patch] = published.version.split('.').map(Number);
const oldVersion = '0.0.1';
const unstampedVersion = '0.2.7';
// This source, numbered as the release after the published one so that it is the registry's latest.
const newVersion = `${major}.${minor}.${patch + 1}`;
const tarballs = new Map();
let registry;
const patchVersion = `${major}.${minor}.${patch + 2}`;
const minorVersion = major === 0 ? `0.${minor + 1}.0` : `${major + 1}.0.0`;
const brokenVersion = `${major}.${minor}.${patch + 3}`;
let latest = newVersion;
const dates = {};

function environment(name) {
  const folder = join(root, name);
  const profile = join(folder, 'profile');
  const project = join(folder, 'project');
  const prefix = join(folder, 'prefix');
  for (const dir of [profile, project, join(profile, 'AppData/Local'), join(profile, 'AppData/Roaming')]) mkdirSync(dir, { recursive: true });
  const userconfig = join(folder, 'npmrc');
  writeFileSync(userconfig, '');
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|ComSpec)$/i.test(key)));
  const bin = process.platform === 'win32' ? prefix : join(prefix, 'bin');
  const env = {
    ...system, PATHEXT: '.COM;.EXE;.BAT;.CMD', TEMP: root, TMP: root, TMPDIR: root,
    USERPROFILE: profile, HOME: profile, XDG_CONFIG_HOME: join(profile, '.config'),
    APPDATA: join(profile, 'AppData/Roaming'), LOCALAPPDATA: join(profile, 'AppData/Local'),
    PATH: [bin, dirname(process.execPath), ...(process.platform === 'win32'
      ? [join(process.env.SystemRoot, 'System32'), process.env.SystemRoot] : ['/usr/bin', '/bin'])].join(delimiter),
    npm_config_prefix: prefix, npm_config_cache: join(root, 'cache'), npm_config_userconfig: userconfig,
    npm_config_registry: registry || 'https://registry.npmjs.org', npm_config_audit: 'false', npm_config_fund: 'false',
    ORCACOMPASS_HOME: join(profile, 'orcacompass'),
    // No background update check outlives a step inside the temporary folders.
    ORCACOMPASS_UPDATE: 'off',
    // Windows must exercise the product's own skills telemetry mitigation, not
    // inherit one from this harness. Coordinator detection matches a real install.
    ...(process.platform === 'win32' ? { CODEX_THREAD_ID: 'isolated-installer-check' }
      : { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', CI: '1' }),
  };
  return { folder, profile, project, prefix, env };
}

async function run(test, label, args, expectedCode = 0, cwd = test.project) {
  const result = await new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: test.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => stdout += data);
    child.stderr.on('data', data => stderr += data);
    child.on('error', reject);
    child.on('close', code => resolveResult({ code, stdout, stderr }));
  });
  writeFileSync(join(test.folder, `${label}.log`), `${result.stdout}\n${result.stderr}`);
  assert.equal(result.code, expectedCode, `${label}:\n${result.stdout}\n${result.stderr}`);
  return result;
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'GET', 'This test never publishes or writes to a registry');
    if (req.url === '/orcacompass') {
      const versions = Object.fromEntries([...tarballs].map(([version, tarball]) => [version, {
        name: 'orcacompass', version, bin: source.bin, engines: source.engines,
        dist: { integrity: 'sha512-' + createHash('sha512').update(tarball).digest('base64'), tarball: `${registry}/orcacompass/-/${version}.tgz`, shasum: createHash('sha1').update(tarball).digest('hex') },
      }]));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'orcacompass', 'dist-tags': { latest }, time: Object.fromEntries([...tarballs.keys()].map(v => [v, dates[v] ?? '2020-01-01T00:00:00Z'])), versions }));
    } else if (req.url.startsWith('/orcacompass/-/')) {
      const version = req.url.split('/').at(-1).replace(/\.tgz$/, '');
      assert.ok(tarballs.has(version));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tarballs.get(version));
    } else {
      // skills@1 and its dependencies are real public packages, downloaded read-only.
      assert.ok(req.url.startsWith('/') && !req.url.startsWith('//'));
      const upstream = await fetch(`https://registry.npmjs.org${req.url}`, { signal: AbortSignal.timeout(30_000) });
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/octet-stream' });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    }
  } catch (error) {
    res.writeHead(500); res.end(String(error));
  }
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
registry = `http://127.0.0.1:${server.address().port}`;

const packEnv = environment('pack');
for (const version of [oldVersion, newVersion, patchVersion, minorVersion, brokenVersion]) {
  const staging = join(root, `package-${version}`);
  for (const name of [...source.files, 'LICENSE', 'README.md']) cpSync(join(sourceRoot, name), join(staging, name), { recursive: true });
  writeFileSync(join(staging, 'package.json'), JSON.stringify({ ...source, version, scripts: {} }));
  writeFileSync(join(staging, 'skills/orcacompass/SKILL.md'), fixtureSkill(version));
  // Only these temporary tarballs contain a loopback trust anchor, shortened clock and isolated consent home.
  const effectsFile = join(staging, 'dist/auto-install.js');
  const instrument = `
autoEffects.registry = ${JSON.stringify(registry + '/')};
autoEffects.consentHome = () => process.env.USERPROFILE || process.env.HOME;
autoEffects.quietMs = 0;
autoEffects.waitMs = 400;
autoEffects.pollMs = 50;
const realNode = autoEffects.node;
autoEffects.node = async (args, cwd, timeout, started) => {
  if (args[1] !== 'install') return realNode(args, cwd, timeout, started);
  const start = Date.now();
  try { return await realNode(args, cwd, timeout, started); }
  finally { if (args.at(-1).endsWith('next.tgz')) writeFileSync(join(cwd, 'swap-timing.json'), JSON.stringify({start, end: Date.now()})); }
};\n`;
  writeFileSync(effectsFile, readFileSync(effectsFile, 'utf8') + instrument);
  if (version === brokenVersion) {
    const entry = join(staging, 'dist/cli.js');
    writeFileSync(entry, readFileSync(entry, 'utf8').replace('if (isEntry()) {', "if (process.argv[2] === '--help') process.exit(1);\nif (isEntry()) {"));
  }
  const packed = await run(packEnv, `pack-${version}`, [npmCli, 'pack', '--json', '--ignore-scripts', '--pack-destination', root], 0, staging);
  const [{ filename }] = JSON.parse(packed.stdout);
  tarballs.set(version, readFileSync(join(root, filename)));
}
tarballs.set(published.version, Buffer.from(await (await fetch(published.dist.tarball, { signal: AbortSignal.timeout(30_000) })).arrayBuffer()));
if (published.version !== unstampedVersion) {
  const tar = `https://registry.npmjs.org/orcacompass/-/orcacompass-${unstampedVersion}.tgz`;
  const response = await fetch(tar, { signal: AbortSignal.timeout(30_000) });
  assert.ok(response.ok, 'Cannot fetch the last release without Skill stamps');
  tarballs.set(unstampedVersion, Buffer.from(await response.arrayBuffer()));
}

const installedRoot = test => join(test.prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules/orcacompass');
const skillPath = test => join(test.profile, '.agents/skills/orcacompass/SKILL.md');
const command = version => [npxCli, '--yes', `orcacompass@${version}`, 'install', '--global', '--yes', '--agent', 'codex', '--agent', 'claude-code'];
// Resolve the user's bare command through the isolated PATH, including Windows npm shims.
const globalCommand = (...args) => ['-e', `const { spawnSync } = require('node:child_process'); const r = spawnSync('orcacompass', process.argv.slice(1), { shell: process.platform === 'win32', stdio: 'inherit' }); if (r.error) console.error(r.error); process.exit(r.status ?? 1);`, '--', ...args];
function verify(test, version) {
  assert.equal(JSON.parse(readFileSync(join(installedRoot(test), 'package.json'), 'utf8')).version, version);
  for (const agent of ['.agents', '.claude']) assert.equal(readFileSync(join(test.profile, agent, 'skills/orcacompass/SKILL.md'), 'utf8'), fixtureSkill(version));
}

async function automaticScenarios() {
  const test = environment('automatic');
  // The production subprocess strips npm_config_*; the actual user file supplies this isolated prefix.
  writeFileSync(join(test.profile, '.npmrc'), [
    'prefix=' + test.prefix, 'registry=' + registry + '/', 'cache=' + join(test.folder, 'npm-cache'),
    'prefer-online=true', 'audit=false', 'fund=false',
  ].join('\n'));
  await run(test, 'install-base', [npmCli, 'install', '-g', '--ignore-scripts', 'orcacompass@' + newVersion]);
  const cli = join(installedRoot(test), 'dist/cli.js');
  const seed = ['install', '--yes', '--skill-only', '--agent', 'claude-code', '--agent', 'codex'];
  await run(test, 'seed-user-skills', [cli, ...seed, '--global']);
  await run(test, 'seed-project-skills', [cli, ...seed]);
  const lock = join(test.profile, '.agents/.skill-lock.json');
  const oldLock = readFileSync(lock, 'utf8');
  const hash = text => JSON.parse(text).skills.orcacompass.skillFolderHash;
  assert.ok(hash(oldLock));
  const edited = join(test.profile, '.cursor/skills/orcacompass/SKILL.md');
  mkdirSync(dirname(edited), { recursive: true });
  writeFileSync(edited, 'user edits');
  const projectSkill = join(test.project, '.agents/skills/orcacompass/SKILL.md');
  const escape = join(test.profile, '.gemini/skills/orcacompass');
  mkdirSync(dirname(escape), { recursive: true });
  symlinkSync(dirname(projectSkill), escape, 'junction');
  const absent = join(test.profile, '.grok/skills');
  assert.equal(existsSync(absent), false);
  delete test.env.ORCACOMPASS_UPDATE;
  delete test.env.CI;
  const cacheDir = join(test.env.ORCACOMPASS_HOME, 'cache');
  const stateFile = join(cacheDir, 'update.json');
  const ledger = join(cacheDir, 'reservations.json');
  const config = join(test.env.ORCACOMPASS_HOME, 'config.json');
  // Check the caller's selected files before using the temporary account defaults.
  delete test.env.npm_config_registry;
  writeFileSync(test.env.npm_config_userconfig, 'registry=http://127.0.0.1:1/\n');
  const mirror = await run(test, 'caller-userconfig', [cli, 'auto-update', '--json']);
  assert.match(JSON.parse(mirror.stdout).reason, /different registry/);
  test.env.npm_config_userconfig = join(test.profile, '.npmrc');
  test.env.NPM_CONFIG_GLOBALCONFIG = join(test.folder, 'global.npmrc');
  writeFileSync(test.env.NPM_CONFIG_GLOBALCONFIG, 'https-proxy=http://127.0.0.1:1/\n');
  const proxy = await run(test, 'caller-globalconfig', [cli, 'auto-update', '--json']);
  assert.match(JSON.parse(proxy.stdout).reason, /proxy/);
  writeFileSync(test.env.NPM_CONFIG_GLOBALCONFIG, '');
  console.log('PASS: a mirror or proxy in a caller-selected npmrc prevents automatic installation');
  await run(test, 'consent', [cli, 'auto-update', 'enable', '--accept-risk']);
  const preferences = readFileSync(config, 'utf8');
  async function trigger(label, tag, done, probe) {
    latest = tag;
    if (existsSync(stateFile)) {
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      delete state.lastAttemptAt;
      writeFileSync(stateFile, JSON.stringify(state));
    }
    await run(test, label, [cli, 'prefer', '--json']);
    const deadline = Date.now() + 90_000;
    const probes = [], missing = [];
    let previousSample = Date.now(), lastPresentBeforeGap, firstPresentAfterGap;
    const sample = probe && setInterval(() => {
      const at = Date.now();
      if (!existsSync(cli)) {
        lastPresentBeforeGap ??= previousSample;
        firstPresentAfterGap = undefined;
        missing.push(at);
      } else if (missing.length && firstPresentAfterGap === undefined) firstPresentAfterGap = at;
      previousSample = at;
    }, 5);
    let state, shimBusy = false;
    try {
      while (Date.now() < deadline) {
        try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* pending rename */ }
        const last = state?.automatic?.lastResult;
        shimBusy = probe === 'shim' && process.platform === 'win32' && last?.version === tag &&
          last.kind === 'failed' && last.stage === 'install' && /Restored and tested .*EBUSY/.test(last.error);
        if ((done(state?.automatic) || shimBusy) && !existsSync(join(cacheDir, 'install.lock'))) break;
        if (probe) {
          const start = Date.now();
          const code = await new Promise((finish, reject) => {
            const args = probe === 'shim' ? globalCommand('--version') : [cli, '--version'];
            const child = spawn(process.execPath, args, { env: test.env, cwd: test.project, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
            let output = '';
            child.stdout.on('data', bytes => output += bytes);
            child.on('error', reject);
            child.on('close', code => {
              const versions = output.split(/\r?\n/).filter(Boolean);
              if (code !== 0 || (versions.length === 1 && [newVersion, patchVersion].includes(versions[0]))) finish(code);
              // cmd.exe reads a .cmd as it runs it. While npm rewrites the shim, a call can find it empty and
              // exit 0 with no output, or run its last line twice: a failed call, not a wrong answer.
              else if (probe === 'shim' && process.platform === 'win32' && versions.every(v => [newVersion, patchVersion].includes(v))) finish('torn');
              else reject(Error('Wrong shim output: ' + output));
            });
          });
          probes.push({ start, end: Date.now(), code });
        } else await new Promise(done => setTimeout(done, 25));
      }
    } finally { if (sample) clearInterval(sample); }
    assert.ok(done(state?.automatic) || shimBusy, label + ': ' + JSON.stringify(state));
    assert.equal(readFileSync(config, 'utf8'), preferences);
    if (probe) {
      const { start, end } = JSON.parse(readFileSync(join(cacheDir, 'swap-timing.json'), 'utf8'));
      const overlap = probes.filter(p => p.start <= end && p.end >= start);
      assert.ok(overlap.length);
      // Only npm's rewrite may tear a call; a rollback after EBUSY rewrites the shim again, outside this window.
      assert.ok(shimBusy || probes.every(p => p.code !== 'torn' || overlap.includes(p)), 'a shim call gave no single version outside the npm install');
      const gap = missing.length ? `entry absence bracketed between ${missing.at(-1) - missing[0]} and ${firstPresentAfterGap - lastPresentBeforeGap} ms (${missing.length} missing samples)` : 'no missing entry sampled at 5 ms intervals';
      console.log(`PASS: ${probe} swap probe on ${process.platform}: ${overlap.filter(p => p.code !== 0).length}/${overlap.length} overlapping calls failed, ${probes.filter(p => p.code !== 0).length}/${probes.length} total; npm install took ${end - start} ms; ${gap}; ${shimBusy ? 'npm returned EBUSY and rolled back' : 'installed'}`);
    }
    return shimBusy;
  }
  const versionIs = async version => assert.equal((await run(test, 'version-' + version, [cli, '--version'])).stdout.trim(), version);
  const notice = async label => {
    // Keep unrelated evidence refresh offline while exercising the installed foreground entry.
    const offline = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async () => { throw Error('offline fixture'); };");
    return JSON.parse((await run(test, label, ['--import', offline, cli, 'setup', '--skip', '--json'])).stdout).update;
  };
  await trigger('minor-announced', minorVersion, a => a?.candidate === minorVersion && /version line/.test(a.reason));
  await versionIs(newVersion);
  assert.equal((await notice('minor-notice')).kind, 'available');
  assert.equal(await notice('minor-already-announced'), undefined);
  dates[patchVersion] = new Date().toISOString();
  await trigger('too-young', patchVersion, a => a?.candidate === patchVersion && /waiting period/.test(a.reason));
  await versionIs(newVersion);
  delete dates[patchVersion];
  const pending = JSON.stringify({ version: 2, reservations: [{ id: 'test', state: 'pending', agent: 'codex',
    model: 'example', scope: 'account', tier: 'daily', effort: 'high', pools: [], createdAt: Date.now() }] });
  writeFileSync(ledger, pending);
  await trigger('reserved', patchVersion, a => a?.phase === 'deferred' && /reserved/.test(a.reason));
  assert.equal(readFileSync(ledger, 'utf8'), pending);
  await versionIs(newVersion);
  writeFileSync(ledger, '{"version":2,"reservations":[]}');
  const patchInstalled = a => a?.lastResult?.version === patchVersion && a.lastResult.kind === 'installed';
  if (await trigger('patch-installed', patchVersion, patchInstalled, 'shim')) {
    // A running .cmd can pin npm's shim on Windows. Verify the rollback before simulating
    // the next day's retry. Probe the installed Node entry on retry so the shim is free.
    verify(test, newVersion);
    await versionIs(newVersion);
    assert.equal((await notice('shim-contention')).kind, 'failed');
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.ok(state.automatic.failures[patchVersion].next > Date.now());
    state.automatic.failures[patchVersion].next = Date.now() - 1;
    writeFileSync(stateFile, JSON.stringify(state));
    await trigger('patch-retry', patchVersion, patchInstalled, 'entry');
  }
  await versionIs(patchVersion);
  const installed = await notice('installed-notice');
  assert.equal(installed.kind, 'installed');
  assert.match(installed.message, /[1-9]\d* refreshed, 1 left alone because they differ from the previous release's Skill \(edited, or from an older release\), 1 could not be refreshed/);
  assert.match(installed.message, /project root/);
  verify(test, patchVersion);
  assert.equal(readFileSync(edited, 'utf8'), 'user edits');
  assert.equal(readFileSync(projectSkill, 'utf8'), fixtureSkill(newVersion));
  assert.equal(existsSync(absent), false);
  assert.equal(readFileSync(lock, 'utf8'), oldLock);
  console.log('PASS: ' + installed.message);
  // setup gathers usage and may rewrite the ledger in its normal format.
  const beforeRollback = readFileSync(ledger, 'utf8');
  await trigger('failed-smoke', brokenVersion, a => a?.lastResult?.version === brokenVersion && /Restored and tested/.test(a.lastResult.error));
  await versionIs(patchVersion);
  assert.equal(readFileSync(ledger, 'utf8'), beforeRollback);
  assert.equal((await notice('failed-notice')).kind, 'failed');
  assert.equal(await notice('failure-already-announced'), undefined);
  // A later ordinary installer is authoritative for its own inventory and lock hash.
  test.env.ORCACOMPASS_UPDATE = 'off';
  latest = patchVersion;
  const manual = await run(test, 'manual-after-refresh', [cli, 'install', '--global', '--yes']);
  assert.match(manual.stdout, /already current/);
  assert.equal(readFileSync(skillPath(test), 'utf8'), fixtureSkill(patchVersion));
  const newHash = hash(readFileSync(lock, 'utf8'));
  assert.ok(newHash && newHash !== hash(oldLock));
  assert.equal(readFileSync(projectSkill, 'utf8'), fixtureSkill(newVersion));
  console.log(`PASS: later install --global --yes kept CLI ${patchVersion}, refreshed the user Skill and recomputed the installer hash ${hash(oldLock)} -> ${newHash}`);
  console.log('PASS: ordinary command installs a mature patch, defers a young patch and a reservation, announces an out-of-line release, and rolls back a broken CLI');
}

async function checkPublishedUpgrade(version) {
  const release = environment('published-' + version);
  mkdirSync(join(release.profile, '.codex'));
  // Official packages are unmodified. Their install locks use the OS account home,
  // which HOME and USERPROFILE alone cannot isolate.
  const account = join(release.folder, 'account.cjs');
  writeFileSync(account, `const os = require('node:os');
const userInfo = os.userInfo;
os.userInfo = (...args) => ({ ...userInfo(...args), homedir: os.homedir() });
require('node:module').syncBuiltinESMExports();
`);
  release.env.NODE_OPTIONS = '--import=' + pathToFileURL(account).href;
  const home = await run(release, 'account-home', ['--input-type=module', '-e', "import { userInfo } from 'node:os'; console.log(userInfo().homedir)"]);
  assert.equal(home.stdout.trim(), release.profile);
  await run(release, 'published-install', command(version));
  if (version === unstampedVersion) {
    const args = ['route', '--tier', 'daily', '--dry-run', '--json'];
    const rejected = await run(release, 'unknown-stamp', globalCommand(...args, '--skill', source.version), 1);
    const error = rejected.stderr.split(/\r?\n/)[0];
    assert.equal(error, "Unknown option '--skill'");
    assert.equal(rejected.stdout, '');
    assert.ok(skill.includes(error) && skill.includes('retry once without'));
    assert.ok(JSON.parse((await run(release, 'legacy-retry', globalCommand(...args))).stdout).status);
    console.log(`PASS: published ${version} returned exit 1, empty stdout and "${error}"; the unstamped dry-run retry returned a route`);
  }
  assert.equal(JSON.parse(readFileSync(join(installedRoot(release), 'package.json'), 'utf8')).version, version);
  const releaseConfig = join(release.env.ORCACOMPASS_HOME, 'config.json');
  mkdirSync(dirname(releaseConfig), { recursive: true });
  // Includes keys that earlier releases accepted and later ones removed.
  const releasePreferences = JSON.stringify({
    denyAgents: ['grok'], tierOverrides: { 'claude-sonnet-5-5': 'daily' }, banModels: ['example-model'],
    scoreWeight: 0.4, modelsDevTtlHours: 24, classWeight: 0.1, placementsTtlHours: 5, preferRiskLimit: 100,
  });
  writeFileSync(releaseConfig, releasePreferences);
  // The published CLI writes its caches; it may warn about keys it does not know.
  for (const args of [['status', '--json'], ['route', '--tier', 'daily', '--json']]) await run(release, `published-${args[0]}`, globalCommand(...args));
  const released = await run(release, 'published-update', globalCommand('update', '--global', '--yes', '--agent', 'codex', '--agent', 'claude-code'));
  assert.ok(released.stdout.includes(`updated from ${version} to ${newVersion}`), released.stdout);
  verify(release, newVersion);
  assert.equal(readFileSync(releaseConfig, 'utf8'), releasePreferences, 'Updating must preserve user preferences');
  for (const args of [['status', '--json'], ['route', '--tier', 'daily', '--json'], ['setup', '--json'], ['tiers'], ['agents'], ['prefer'], ['ban']]) {
    const result = await run(release, `updated-${args[0]}`, globalCommand(...args));
    if (args.includes('--json')) JSON.parse(result.stdout);
  }
  console.log(`PASS: published ${version} updates itself to this source, which runs on the config and caches it left`);
}

try {
  await automaticScenarios();
  latest = newVersion;
  const fresh = environment('fresh');
  const home = await run(fresh, 'isolation', ['-e', 'console.log(require("node:os").homedir())']);
  assert.equal(home.stdout.trim(), fresh.profile);
  await run(fresh, 'install', command('latest'));
  verify(fresh, newVersion);
  console.log('PASS: fresh npx install, including a previously missing npm prefix');

  const repeat = await run(fresh, 'repeat', command('latest'));
  assert.match(repeat.stdout, /already current/);
  assert.doesNotMatch(repeat.stdout, /Installing the CLI:|Updating the CLI:/);
  verify(fresh, newVersion);
  console.log('PASS: repeat install keeps the current CLI and refreshes matching Skills');

  const local = environment('local');
  await run(local, 'default-install', [npxCli, '--yes', 'orcacompass@latest', 'install', '--yes', '--agent', 'codex', '--agent', 'claude-code']);
  for (const agent of ['.agents', '.claude']) {
    assert.equal(readFileSync(join(local.project, agent, 'skills/orcacompass/SKILL.md'), 'utf8'), fixtureSkill(newVersion));
    assert.equal(existsSync(join(local.profile, agent, 'skills/orcacompass/SKILL.md')), false);
  }
  assert.ok(existsSync(join(installedRoot(local), 'dist/cli.js')), 'The CLI is shared globally even for a local Skill');
  await run(local, 'local-uninstall', globalCommand('uninstall', '--local', '--yes'));
  for (const agent of ['.agents', '.claude']) assert.equal(existsSync(join(local.project, agent, 'skills/orcacompass/SKILL.md')), false);
  assert.ok(existsSync(join(installedRoot(local), 'dist/cli.js')), 'Local uninstall retains the shared CLI');
  await run(local, 'explicit-local-install', globalCommand('install', '--local', '--yes', '--agent', 'codex'));
  assert.ok(existsSync(join(local.project, '.agents/skills/orcacompass/SKILL.md')));
  console.log('PASS: default and explicit local install use project Skills; local uninstall retains the shared CLI');

  const upgrade = environment('upgrade');
  // skills retains shared content for other detected agents during targeted removal.
  mkdirSync(join(upgrade.profile, '.codex'));
  await run(upgrade, 'old-install', command(oldVersion));
  verify(upgrade, oldVersion);
  const config = join(upgrade.env.ORCACOMPASS_HOME, 'config.json');
  mkdirSync(dirname(config), { recursive: true });
  const preferences = JSON.stringify({ allowAgents: ['codex'], banModels: ['example-model'] });
  writeFileSync(config, preferences);
  const cache = join(upgrade.env.ORCACOMPASS_HOME, 'cache.json');
  writeFileSync(cache, 'preserve this cache');
  const updated = await run(upgrade, 'update', globalCommand('update', '--global', '--yes', '--agent', 'codex', '--agent', 'claude-code'));
  assert.ok(updated.stdout.includes(`updated from ${oldVersion} to ${newVersion}`), updated.stdout);
  verify(upgrade, newVersion);
  assert.equal(readFileSync(config, 'utf8'), preferences, 'Updating must preserve user preferences');
  const help = await run(upgrade, 'help', [join(installedRoot(upgrade), 'dist/cli.js'), '--help']);
  assert.match(help.stdout, /usage: orcacompass/);
  assert.equal(readFileSync(cache, 'utf8'), 'preserve this cache');
  console.log('PASS: bare orcacompass update upgrades the older global CLI and Skill through the latest installer');

  await run(upgrade, 'downgrade', command(oldVersion), 1);
  verify(upgrade, newVersion);
  console.log('PASS: older installer preserves the newer CLI and Skill');

  // skills can exit zero on cancellation; verify against its real inventory before npm removal.
  const cancelled = await run(upgrade, 'cancelled-removal', ['--input-type=module', '-e',
    `const { uninstall } = await import(${JSON.stringify(pathToFileURL(join(installedRoot(upgrade), 'dist/install.js')).href)}); process.exit(await uninstall({ global: true }, { interactive: async () => 0, log: console.log }));`], 1);
  assert.match(cancelled.stdout, /CLI was retained/);
  verify(upgrade, newVersion);
  console.log('PASS: zero-status cancelled removal retains CLI when the real Skill inventory still lists it');

  await run(upgrade, 'targeted-uninstall', globalCommand('uninstall', '--global', '--yes', '--agent', 'claude-code'));
  assert.equal(existsSync(join(upgrade.profile, '.claude/skills/orcacompass/SKILL.md')), false);
  assert.ok(existsSync(skillPath(upgrade)), 'Agent-specific removal preserves another agent Skill');
  assert.ok(existsSync(join(installedRoot(upgrade), 'dist/cli.js')), 'Agent-specific removal retains the shared CLI');
  await run(upgrade, 'global-uninstall', globalCommand('uninstall', '--global', '--yes'));
  assert.equal(existsSync(skillPath(upgrade)), false);
  assert.equal(existsSync(installedRoot(upgrade)), false);
  assert.equal(readFileSync(config, 'utf8'), preferences);
  assert.equal(readFileSync(cache, 'utf8'), 'preserve this cache');
  console.log('PASS: partial global removal retains CLI; full global removal removes CLI and preserves config/cache');
  if (process.platform === 'win32') {
    assert.equal(upgrade.env.DISABLE_TELEMETRY, undefined);
    assert.equal(upgrade.env.DO_NOT_TRACK, undefined);
    assert.equal(upgrade.env.CI, undefined);
    console.log('PASS: Windows Skill removal exits cleanly without outer telemetry or CI overrides');
  }

  // Exercise both the current public release and the pre-lock installer that cannot pass ownership.
  for (const version of new Set([published.version, unstampedVersion])) await checkPublishedUpgrade(version);

  const failed = environment('failed-update');
  await run(failed, 'old-install', command(oldVersion));
  const oldSkill = readFileSync(skillPath(failed), 'utf8');
  // The local CLI is runnable, but the registry cannot provide its new version.
  const brokenRegistry = createServer((req, res) => { res.writeHead(404); res.end('{}'); });
  await new Promise(resolveListen => brokenRegistry.listen(0, '127.0.0.1', resolveListen));
  try {
    failed.env.npm_config_registry = `http://127.0.0.1:${brokenRegistry.address().port}`;
    failed.env.npm_config_cache = join(root, 'empty-cache');
    const lookupFailure = await run(failed, 'failed-latest-lookup', globalCommand('update', '--global', '--yes'), 1);
    assert.match(lookupFailure.stdout, /Cannot resolve the latest installer/);
    verify(failed, oldVersion);
    const result = await run(failed, 'failed-update', [join(root, `package-${newVersion}`, 'dist/cli.js'), 'install', '--global', '--yes'], 1);
    assert.match(result.stdout, /Skill was left unchanged/);
    assert.equal(readFileSync(skillPath(failed), 'utf8'), oldSkill);
    verify(failed, oldVersion);
    const removalFailure = await run(failed, 'failed-skill-removal', globalCommand('uninstall', '--global', '--yes'), 1);
    assert.match(removalFailure.stdout, /CLI was left unchanged/);
    verify(failed, oldVersion);
  } finally {
    brokenRegistry.closeAllConnections();
    await new Promise(resolveClose => brokenRegistry.close(resolveClose));
  }
  console.log('PASS: registry, CLI upgrade and Skill removal failures preserve the old installation');
  assert.ok(existsSync(join(installedRoot(fresh), 'dist/cli.js')));
  console.log(`Installer checks passed on ${process.platform} ${process.version}. Logs: ${root}`);
} finally {
  server.closeAllConnections();
  await new Promise(resolveClose => server.close(resolveClose));
}
