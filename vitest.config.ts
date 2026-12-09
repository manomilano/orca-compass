import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Before every test file: the update check's real spawner and npm are replaced, so no test can start a
    // detached process or reach the registry, whatever the environment it runs in.
    setupFiles: ['tests/helpers/no-real-updates.ts'],
  },
});
