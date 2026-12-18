import { defineConfig } from 'vitest/config';
import path from 'path';
import { vitestMaxWorkers } from '../scripts/vitest-workers.mjs';

// Resolved ONCE: min and max must be equal, and a single binding makes that
// invariant structural rather than dependent on two calls agreeing.
const workers = vitestMaxWorkers();

export default defineConfig({
  resolve: {
    alias: {
      '@runhq/server-shared': path.resolve(__dirname, '../packages/shared/src/index.ts'),
      // The paid entry point first: a string alias also catches `<key>/…`.
      '@runhq/server-protocol/ee': path.resolve(__dirname, '../packages/protocol/src/ee/index.ts'),
      '@runhq/server-protocol': path.resolve(__dirname, '../packages/protocol/src/index.ts'),
      '@runhq/server-runtime': path.resolve(__dirname, '../packages/runtime/src/index.ts'),
      '@runhq/browser-kit': path.resolve(__dirname, '../packages/browser-kit/src/index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Hermetic git identity — see the file.
    setupFiles: ['./vitest.setup.ts'],
    // Vitest would otherwise default to (cores - 1) workers, which on a 2-core
    // workspace means ONE worker and half the machine idle. See
    // scripts/vitest-workers.mjs for the measurements behind this.
    // BOTH must be set: vitest resolves minWorkers independently and would
    // leave it at (cores - 1), which throws a tinypool RangeError whenever the
    // resolved count is lower (RAM-bound tiers).
    maxWorkers: workers,
    minWorkers: workers,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
