import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { resolveRunhqSdkConfig, runhqSdkScriptTag } from './build-config/runhqSdkTag';
import { vendorChunk } from './build-config/vendorChunks';
import { assetRecoveryTag } from './build-config/assetRecoveryTag';
import { communityOverlay, communityPublicFiles, editionModules, resolveEdition } from './build-config/edition';
import { cloudPlugins } from './build-config/cloudPlugins';

/**
 * The dev server reads `@runhq/server-protocol` from its TypeScript source, not
 * its built `dist/`.
 *
 * The package's entry point is `dist/index.js`, which only exists after
 * `pnpm --filter @runhq/server-protocol build`. `vite build` runs that first
 * (the client's `prebuild`), but `vite` (dev) never did. A dev session
 * therefore ran against whatever `dist/` was last built in that checkout. Once
 * a protocol change landed (e.g. a new export the client imports), the page
 * died before rendering: "… protocol/dist/index.js does not provide an export
 * named …". A fresh worktree with no `dist/` at all could not start. Vite
 * compiles the source on demand and watches it like any other module, so the
 * dev client always matches the protocol source in its own checkout. No build
 * step and no watcher process are needed. `@runhq/ui` is consumed the same way
 * (its `main` is `src/index.ts`).
 */
const protocolSource = path.resolve(__dirname, '../packages/protocol/src/index.ts');
const protocolEeSource = path.resolve(__dirname, '../packages/protocol/src/ee/index.ts');

/**
 * The oldest browsers this bundle must run in. Vite's default (7:
 * 'baseline-widely-available', Safari 16) is not it: the RunHQ iOS app embeds
 * this web client in a WebView (apps/mobile WebViewPane), and an iOS WebView is
 * that iPhone's own Safari — the app supports iOS 15.1 (Expo SDK 54's floor),
 * so Safari 15. The rest is Vite 7's baseline; RunHQ desktop is current Chromium.
 */
export const BUILD_TARGET = ['chrome107', 'edge107', 'firefox104', 'safari15'];

export default defineConfig(async ({ command, mode }) => {
  // Which RunHQ this build is (build-config/edition.ts). Community has no
  // RunHQ cloud: no cloud env files, no SDK tag, no Google tag, the paid
  // modules swapped for stubs, and its own entry (src/edition/community).
  const edition = resolveEdition(process.env.RUNHQ_EDITION);
  const community = edition === 'community';
  // The cloud's `.env.production` / `.env.staging` name RunHQ's own hosts; a
  // Community build reads env files from a directory that has none.
  const envDir = community ? path.resolve(__dirname, 'build-config') : process.cwd();
  const env = loadEnv(mode, envDir, '');
  // Dev defaults point at the local stack (BE/console on :9000, workspace
  // server on :3001 — see LOCAL_DEV.md). Deployed builds set VITE_CONSOLE_URL /
  // VITE_API_URL explicitly (.env.production, .env.staging), so these fallbacks only ever apply to local/workspace dev
  // where `.env` is gitignored/absent. Defaulting to a production URL here sent
  // dev traffic to prod, so both fall back to localhost.
  const consoleTarget = env.VITE_CONSOLE_URL || 'http://localhost:9000';
  const apiTarget = env.VITE_API_URL || 'http://localhost:3001';
  // The console's own RunHQ SDK tag, on every page (build-config/runhqSdkTag.ts).
  const runhqSdk = resolveRunhqSdkConfig(env, command);
  const runhqSdkTag = community ? null : runhqSdkScriptTag(runhqSdk);
  // Community swaps the cloud's modules for its stubs; the cloud adds its own
  // plugins (build-config/cloudPlugins.ts: its Google tag, for the property its
  // .env.production names, none: no tag; its error-monitoring release). Community has no telemetry: no tag,
  // whatever the environment says.
  // In the private tree a Community build also takes the export's overlay
  // (Community's edition registry); the public tree already is it.
  const overlay = community ? communityOverlay(path.resolve(__dirname, '..')) : null;
  const editionPlugins = community
    ? [...(overlay ? [overlay] : []), editionModules(__dirname)]
    : cloudPlugins(env);

  return {
    envDir,
    plugins: [
      ...editionPlugins,
      react(),
      // Before the entry module: recovers a browser that cached index.html
      // under a build file's name (src/boot/assetCacheRepair.ts).
      assetRecoveryTag(),
      {
        name: 'runhq-sdk-tag',
        transformIndexHtml: () => (runhqSdkTag ? [runhqSdkTag] : []),
      },
      ...(community ? [communityPublicFiles(path.resolve(__dirname, 'public'))] : []),
    ],
    // Community ships public/ minus the Cloudflare Pages files (communityPublicFiles).
    publicDir: community && command === 'build' ? false : 'public',
    define: {
      // lib/consoleWidget names the environment when it loads the SDK itself
      // (a deploy with no tag) — the same one the tag would have said.
      __RUNHQ_SDK_ENVIRONMENT__: JSON.stringify(runhqSdk.environment),
      // @runhq/ui edition/edition.ts: folds every edition branch at build time.
      __RUNHQ_EDITION__: JSON.stringify(edition),
    },
    resolve: {
      alias: {
        '@edition/entry': path.resolve(__dirname, `./src/edition/${edition}/entry.tsx`),
        '@': path.resolve(__dirname, './src'),
        // The paid entry point first: a string alias also catches `<key>/…`.
        ...(command === 'serve' ? { '@runhq/server-protocol/ee': protocolEeSource, '@runhq/server-protocol': protocolSource } : {}),
        // Force a single React (the client's 18.3.1). @runhq/ui declares react
        // as a peer dependency; without this, pnpm/Vite can resolve @runhq/ui's
        // bare `react` import to a different hoisted copy (19.x) than the
        // client's, bundling two Reacts → "Invalid hook call" at runtime when a
        // client component calls a @runhq/ui store hook. `react-dom` is listed
        // before `react` so the bare `react` entry doesn't shadow it.
        'react-dom': path.resolve(__dirname, 'node_modules/react-dom'),
        react: path.resolve(__dirname, 'node_modules/react'),
        // @runhq/ui resolves its own zustand instance (a pnpm variant pinned to
        // a different react). Pin zustand to the client's copy so @runhq/ui
        // store hooks reach the same react as the client. Mirrors metro.config.
        zustand: path.resolve(__dirname, 'node_modules/zustand'),
      },
      dedupe: ['react', 'react-dom', 'zustand'],
    },
    build: {
      target: BUILD_TARGET,
      // Community: its own output, served by the workspace server (dist-community/).
      ...(community ? { outDir: 'dist-community' } : {}),
      rollupOptions: {
        output: { manualChunks: vendorChunk },
      },
    },
    optimizeDeps: {
      // The app's one page. Left unset, Vite's dependency scan crawls every
      // .html under client/ — the design-snapshots harness and e2e pages too,
      // which have their own entries (design-snapshots/vite.config.ts).
      entries: ['index.html'],
    },
    server: {
      port: 5180,
      host: true,
      // Community dev: the workspace server is the only backend — its API, its
      // local sign-in, /info and the socket — exactly what serves the built app.
      proxy: community ? {
        '/api':  { target: apiTarget, changeOrigin: true, secure: false },
        '/auth': { target: apiTarget, changeOrigin: true, secure: false },
        '/info': { target: apiTarget, changeOrigin: true, secure: false },
        '/ws':   { target: apiTarget, changeOrigin: true, secure: false, ws: true },
      } : {
        // BE-only (cloud/console) endpoints. In code these are fetched as
        // `${CONSOLE_URL}/api/...`; in dev CONSOLE_URL is '' so they arrive
        // here origin-relative and MUST be forwarded to the console BE, not the
        // workspace server. The catch-all `/api` below routes everything else
        // to the workspace server (jobs, projects, channels, files, todos, …).
        //
        // IMPORTANT: a previewed/dev build runs the client in vite dev mode, so
        // EVERY cloud call is relative and depends on this split. Any BE-only
        // prefix missing from this list falls through to the `/api` catch-all
        // and hits the workspace server (:3001), which doesn't own it → HTTP
        // 500. When adding a prefix here, verify it is BE-only and does NOT
        // prefix-collide with a workspace route (e.g. `/api/server` would also
        // capture `/api/server-settings`; `/api/invite` would capture
        // `/api/invite-links`). The entries below are collision-checked.
        '/api/auth':              { target: consoleTarget, changeOrigin: true, secure: false },
        // The sign-up funnel's beacons (lib/signupAttribution.ts: signup_started, signup_failed).
        '/api/funnel':            { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/widget':            { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/mfa':               { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/passkey':           { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/harness-cases':     { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/agent-templates':   { target: consoleTarget, changeOrigin: true, secure: false },
        // Account-level endpoints owned by the console BE (no workspace-server
        // equivalent): server list/management, billing, usage, plans, Stripe,
        // and notification mutes. `/api/servers` also covers `/api/servers/...`
        // (e.g. `/by-machine`), all of which are BE routes.
        '/api/servers':           { target: consoleTarget, changeOrigin: true, secure: false },
        // Home hub Ship Cockpit aggregate (no workspace-server equivalent;
        // no collision — the workspace has no /api/home* route).
        '/api/home':              { target: consoleTarget, changeOrigin: true, secure: false },
        // The Evolve tab (client/src/api/evolveApi.ts). No collision: the
        // workspace's only Evolve routes are job-scoped (/api/jobs/:id/evolve/*).
        '/api/evolve':            { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/billing':           { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/usage':             { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/plans':             { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/stripe':            { target: consoleTarget, changeOrigin: true, secure: false },
        '/api/notifications':     { target: consoleTarget, changeOrigin: true, secure: false },
        // The member's own computers.
        // No collision: the workspace serves no /api/computer* route (its host
        // agent only calls the BE's /api/computers/agent/*).
        '/api/computers':         { target: consoleTarget, changeOrigin: true, secure: false },
        // Global GitHub routes owned by the console BE: the per-user connect
        // flow (`/api/github/connect[/callback]`), install setup, webhooks, and
        // the cross-server PR aggregate. The workspace no longer serves any
        // `/api/github/*` route (member-identity GitHub calls moved to
        // `/api/servers/:id/github/*`, already routed above), so this can't
        // collide with a workspace route.
        '/api/github':            { target: consoleTarget, changeOrigin: true, secure: false },
        // The web sign-in's OAuth endpoints (packages/ui/src/lib/oauthPkce.ts,
        // authStore's revoke) — BE-only, and listed one by one because
        // `/oauth/callback` is the SPA's own page (App.tsx) and must not leave it.
        '/oauth/authorize':       { target: consoleTarget, changeOrigin: true, secure: false },
        '/oauth/token':           { target: consoleTarget, changeOrigin: true, secure: false },
        '/oauth/revoke':          { target: consoleTarget, changeOrigin: true, secure: false },
        '/api':                   { target: apiTarget,     changeOrigin: true, secure: false },
        // The RunHQ SDK — served by the BE, origin-relative in dev (the
        // index.html tag and lib/consoleWidget load `/widget.js`). widget.js
        // loads its companions (widget-board.js, widget-tour.js,
        // widget-messages.js) from the same origin on demand, so they must
        // reach the BE too: proxying widget.js alone left the board a 404.
        '^/widget(-[a-z]+)?\\.js$': { target: consoleTarget, changeOrigin: true, secure: false },
      },
    },
  };
});
