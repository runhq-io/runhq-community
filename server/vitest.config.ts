import { defineConfig } from 'vitest/config';
import path from 'path';
import { vitestMaxWorkers } from '../scripts/vitest-workers.mjs';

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
    maxWorkers: workers,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
