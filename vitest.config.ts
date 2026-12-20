import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Vitest keeps its own config file so the test root stays the repository
 * root; vite.config.ts deliberately roots the SPA build in src/web. Web
 * tests pick jsdom through a `// @vitest-environment jsdom` docblock, every
 * other test runs in the plain node environment.
 */
export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    // Safety net for the schema isolation of database tests (rule u):
    // sweeps stale test schemas at start, fails the run on leaks at teardown.
    globalSetup: ['./tests/global-setup.ts'],
  },
});
