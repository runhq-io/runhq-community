import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';
import { vitestMaxWorkers } from '../scripts/vitest-workers.mjs';
import { communityOverlay, editionModules, resolveEdition } from './build-config/edition';

// Resolved ONCE: min and max must be equal, and a single binding makes that
// invariant structural rather than dependent on two calls agreeing.
const workers = vitestMaxWorkers();

// The edition under test, as vite.config.ts resolves it: unset (or `cloud`) is
// the cloud app, RUNHQ_EDITION=community the Community app.
const edition = resolveEdition(process.env.RUNHQ_EDITION);

export default defineConfig({
  // A Community run is the exported tree's, as the build is (vite.config.ts):
  // the export's overlay (Community's edition registry) and the cloud's modules
  // swapped for their stubs.
  plugins: [
    ...(edition === 'community' ? [communityOverlay(path.resolve(__dirname, '..')), editionModules(__dirname)].filter((p) => p !== null) : []),
    react(),
  ],
  // vite.config.ts's build-time constants, at their test values.
  define: {
    __RUNHQ_SDK_ENVIRONMENT__: JSON.stringify('test'),
    // @runhq/ui edition/edition.ts: the edition under test.
    __RUNHQ_EDITION__: JSON.stringify(edition),
  },
  test: {
    environment: 'node',
    // `*.cloud.test.*`: cases of a shared module's cloud behaviour, which the
    // Community export leaves out (community.manifest.json `cloudTests`).
    ...(edition === 'community' ? { exclude: [...configDefaults.exclude, '**/*.cloud.test.*'] } : {}),
    globals: true,
    // Vitest would otherwise default to (cores - 1) workers, which on a 2-core
    // workspace means ONE worker and half the machine idle. See
    // scripts/vitest-workers.mjs for the measurements behind this.
    // BOTH must be set: vitest resolves minWorkers independently and would
    // leave it at (cores - 1), which throws a tinypool RangeError whenever the
    // resolved count is lower (RAM-bound tiers).
    maxWorkers: workers,
    minWorkers: workers,
    server: {
      deps: {
        // Inline these so vitest processes them through Vite's resolver (where
        // the react/react-dom alias below applies) instead of externalizing
        // them to Node, which would resolve their `react` peer to a different
        // hoisted copy (19.x) than the client's 18.3.1 → two Reacts → "Invalid
        // hook call" the moment a component renders a @runhq/ui store hook.
        inline: [/@runhq\/ui/, /zustand/, /use-sync-external-store/],
      },
    },
  },
  resolve: {
    alias: {
      // The edition's entry, as vite.config.ts resolves it.
      '@edition/entry': path.resolve(__dirname, `./src/edition/${edition}/entry.tsx`),
      '@': path.resolve(__dirname, './src'),
      // Force a single React (the client's 18.3.1). @runhq/ui declares react as
      // a peer dependency, so pnpm/Vite can otherwise resolve its bare `react`
      // import to a different hoisted copy (19.x) than the client's — two
      // Reacts, which surfaces as "Invalid hook call" / "Cannot read properties
      // of null (reading 'useRef')" when a test renders a component that uses a
      // @runhq/ui store hook. `dedupe` alone is insufficient: with 18.x and
      // 19.x both present it can collapse react and react-dom to mismatched
      // majors. `react-dom` is listed before `react` so the bare `react` entry
      // doesn't shadow it. Mirrors the prod alias in vite.config.ts.
      'react-dom': path.resolve(__dirname, 'node_modules/react-dom'),
      react: path.resolve(__dirname, 'node_modules/react'),
      // @runhq/ui has its OWN zustand instance (a pnpm variant pinned to a
      // different react). A @runhq/ui store hook therefore reaches react via
      // that zustand → use-sync-external-store → react@19.x, NOT the aliased
      // 18.3.1 — so aliasing react alone isn't enough. Pin zustand to the
      // client's copy (the react@18.3.1 variant); it cascades to the matching
      // use-sync-external-store + react. Mirrors apps/mobile/metro.config.js.
      zustand: path.resolve(__dirname, 'node_modules/zustand'),
    },
    dedupe: ['react', 'react-dom', 'zustand'],
  },
});
