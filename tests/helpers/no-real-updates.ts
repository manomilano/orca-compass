import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll } from 'vitest';
import { unexpected } from './fakes.js';

// Loaded before every test file (vitest.config.ts). A test that turns update checks on and forgets its own
// spawner or npm fails loudly here instead of starting a real process or asking the real registry.
// The sources are imported in a hook, after the test file has registered its own module mocks
// (tests/system/run-launch.test.ts mocks node:child_process), so this file does not load them first.
beforeAll(async () => {
  const { autoEffects } = await import('../../src/auto-install.js');
  const account = mkdtempSync(join(tmpdir(), 'oc-test-account-'));
  autoEffects.consentHome = () => account;
  autoEffects.node = async () => unexpected('a test started a real automatic-update process');
  autoEffects.download = async () => unexpected('a test downloaded real release data');
  autoEffects.sleep = async () => unexpected('a test waited for a real idle period');
  const { updateEffects } = await import('../../src/update.js');
  updateEffects.spawn = () => unexpected('a test started a real background update check; give it deps.update.spawn');
  updateEffects.run = async () => unexpected('a test ran real npm for an update check; give it deps.update.run');
});
