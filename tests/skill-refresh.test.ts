import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { refreshUserSkills } from '../src/skill-refresh.js';

const old = Buffer.from('old Skill\r\n'), next = Buffer.from('new Skill\n');
let home: string, project: string, root: string;
const copy = (base: string, agent: string) => join(base, agent, 'skills/orcacompass/SKILL.md');
function write(path: string, bytes: Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}
const refresh = () => refreshUserSkills(() => home, root, old);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'oc-skill-copy-'));
  project = join(home, 'project');
  root = join(home, 'prefix', 'node_modules/orcacompass');
  write(join(root, 'skills/orcacompass/SKILL.md'), next);
});

it('leaves missing user copies absent and a project copy intact', () => {
  const file = copy(project, '.agents');
  write(file, old);
  expect(refresh()).toBe('No user-level Skill copies found.');
  expect(readFileSync(file)).toEqual(old);
  expect(readdirSync(home).sort()).toEqual(['prefix', 'project']);
});

it('refreshes the existing regular file once behind linked agent folders and preserves edits byte for byte', () => {
  const shared = copy(home, '.agents'), alias = copy(home, '.claude'), edited = copy(home, '.cursor');
  write(shared, old);
  mkdirSync(dirname(dirname(alias)), { recursive: true });
  symlinkSync(dirname(shared), dirname(alias), 'junction');
  const custom = Buffer.from('old Skill\n');
  write(edited, custom);
  expect(refresh()).toMatch(/1 refreshed, 1 left alone because they differ from the previous release's Skill \(edited, or from an older release\)\./);
  expect(readFileSync(shared)).toEqual(next);
  expect(readFileSync(alias)).toEqual(next);
  expect(lstatSync(dirname(alias)).isSymbolicLink()).toBe(true);
  expect(readFileSync(edited)).toEqual(custom);
  expect(existsSync(copy(home, '.codex'))).toBe(false);
  expect(readdirSync(dirname(shared))).toEqual(['SKILL.md']);
});

it('refuses an agent skills root linked to a project while updating an independent valid copy', () => {
  const projectFile = copy(project, '.claude');
  write(projectFile, old);
  mkdirSync(join(home, '.claude'));
  symlinkSync(join(project, '.claude/skills'), join(home, '.claude/skills'), 'junction');
  const valid = copy(home, '.agents');
  write(valid, old);
  expect(refresh()).toMatch(/1 refreshed.*1 could not be refreshed \(link points outside/);
  expect(readFileSync(projectFile)).toEqual(old);
  expect(readFileSync(valid)).toEqual(next);
});

it('replaces only the account directory entry of a file hard-linked into a project', () => {
  const shared = copy(home, '.agents'), projectFile = copy(project, '.agents');
  write(projectFile, old);
  mkdirSync(dirname(shared), { recursive: true });
  linkSync(projectFile, shared);
  expect(refresh()).toMatch(/1 refreshed/);
  expect(readFileSync(projectFile)).toEqual(old);
  expect(readFileSync(shared)).toEqual(next);
});

it('counts a copy that already is the new Skill as up to date, and does not write it again', () => {
  const current = copy(home, '.agents'), stale = copy(home, '.claude'), edited = copy(home, '.cursor');
  write(current, next);
  write(stale, old);
  write(edited, Buffer.from('my own Skill\n'));
  // A time no rewrite would leave behind, and the file's identity: a replaced file is another file.
  utimesSync(current, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  const identity = () => { const s = statSync(current, { bigint: true }); return [s.ino, s.mtimeMs]; };
  const before = identity();
  expect(refresh()).toBe("User-level Skill copies: 1 refreshed, 1 already up to date, 1 left alone because they differ from the previous release's Skill (edited, or from an older release).");
  expect(identity()).toEqual(before);
  expect(readFileSync(current)).toEqual(next);
  expect(readFileSync(stale)).toEqual(next);
  expect(readdirSync(dirname(current))).toEqual(['SKILL.md']);
});

it('finds every copy up to date when all of them already are the new Skill, also when the Skill did not change', () => {
  const file = copy(home, '.agents');
  write(file, next);
  const upToDate = "User-level Skill copies: 0 refreshed, 1 already up to date, 0 left alone because they differ from the previous release's Skill (edited, or from an older release).";
  expect(refresh()).toBe(upToDate);
  // The same Skill in both releases: the copy is current, not a file to replace with itself.
  const ino = statSync(file, { bigint: true }).ino;
  expect(refreshUserSkills(() => home, root, next)).toBe(upToDate);
  expect(statSync(file, { bigint: true }).ino).toBe(ino);
  // A copy of the same length as the new Skill and other content is still someone's edit.
  write(file, Buffer.from('new skill\n'));
  expect(refresh()).toMatch(/0 refreshed, 1 left alone because they differ/);
  expect(readFileSync(file)).toEqual(Buffer.from('new skill\n'));
});
