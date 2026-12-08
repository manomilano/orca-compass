import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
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
  expect(refresh()).toMatch(/1 refreshed, 1 left alone because they changed\./);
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
