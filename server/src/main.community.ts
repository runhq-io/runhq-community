/**
 * RunHQ Community — entry point and composition root.
 *
 * The shared server (server.ts) composed with the Community edition
 * (edition/community/). Nothing reachable from here may live under `ee/` or be
 * a cloud module: `pnpm check-edition-isolation` walks this file's import
 * graph and fails the build otherwise.
 *
 * Community signs in with local accounts (`AUTH_MODE=local`, the default here;
 * edition/community/accounts/README.md).
 *
 * Run: `node dist/main.community.js` (or `tsx src/main.community.ts`).
 */
import { loadEnvFiles } from './loadEnv.js';
import { isEntryModule, logUncaughtErrors, runServerMain } from './serverMain.js';
import { createCommunityEdition } from './edition/community/index.js';
import { communityDefaultPreviewDomain } from './edition/community/previewDomain.js';
import { communityDefaultProjectBaseDir } from './edition/community/projectBaseDir.js';

loadEnvFiles();
logUncaughtErrors();

if (isEntryModule(import.meta.url, 'main.community')) {
  runServerMain({
    defaultAuthMode: 'local',
    // Served on this computer only, previews open on `<port>-local.localhost` with no setup.
    defaultPreviewDomain: communityDefaultPreviewDomain,
    // Projects live with the rest of this install's state, not the cloud workspace's layout.
    defaultProjectBaseDir: communityDefaultProjectBaseDir,
    edition: () => createCommunityEdition({}),
  }).catch((err) => {
    console.error('[Server] Fatal error:', err);
    process.exit(1);
  });
}
