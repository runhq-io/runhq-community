// packages/ui/scripts/check-boundaries.ts
/**
 * Boundary check for @runhq/ui. Fails build if any source file imports
 * browser-only or RN-only APIs directly. Storage/window access must go
 * through ./platform/*.
 *
 * Runs in CI as `pnpm --filter @runhq/ui check-boundaries`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Recursively list `src/**` *.ts/*.tsx files under `uiDir`, returned as
 * forward-slash paths relative to `uiDir` (e.g. `src/stores/agentStore.ts`)
 * so they match the ALLOWLIST_FILES entries and the downstream filters.
 *
 * Hand-rolled instead of `fs.globSync` on purpose: `globSync` is only exported
 * from `node:fs` on Node 22+, and CI runs Node 20 — importing it there throws
 * at module load and fails the whole boundary check. A plain readdir walk is
 * Node-version-agnostic and dependency-free.
 */
function listSourceFiles(uiDir: string): string[] {
  const out: string[] = [];
  const walk = (absDir: string, relDir: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(`${absDir}/${entry.name}`, rel);
      } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
        out.push(rel);
      }
    }
  };
  walk(`${uiDir}/src`, 'src');
  return out;
}

const FORBIDDEN_IMPORTS = [
  'react-dom',
  'react-native',
  'react-native-web',
  '@react-native-async-storage/async-storage',
  'expo-secure-store',
];

const FORBIDDEN_GLOBALS = [
  /\bwindow\.[a-z]/i,
  /\bdocument\.[a-z]/i,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bnavigator\.[a-z]/i,
];

// Pre-existing violators recorded at boundary-check introduction time. Each
// entry is a file that currently touches a forbidden global/import and will
// be refactored to route through Platform during Phases B/C/D of the mobile
// full-parity plan.
//
// As each file is refactored, REMOVE its entry from this list — that way
// the check tracks migration progress and fails the build if a refactored
// file regresses. Adding NEW entries requires reviewer approval and a
// matching follow-up issue.
const ALLOWLIST_FILES: string[] = [
  'src/index.ts',                       // window.* reference in JSDoc/comments at re-export site
  'src/stores/agentEntityStore.ts',     // window.server.agentEntities — bridge pattern; refactor when Platform replaces window.server
  'src/stores/agentStore.ts',           // refactor in Phase C.5 (collapse + Platform.storage)
  'src/stores/appStore.ts',             // window.server.app + window.server.cloud — bridge pattern
  'src/stores/categoryStore.ts',        // window.server.categories + window.server.agents/chat — bridge pattern
  'src/stores/channelStore.ts',         // refactor in Phase C.7
  'src/stores/connectionStore.ts',      // refactor in Phase C.8
  'src/stores/jobStore.ts',             // refactor in Phase C.3
  'src/stores/notificationsStore.ts',   // refactor in Phase C.1
  'src/stores/billingStore.ts',         // window.server.billing — bridge pattern; refactor when Platform replaces window.server
  'src/stores/organizationStore.ts',    // window.server.org — bridge pattern; refactor when Platform replaces window.server
  'src/stores/presenceStore.ts',        // window.server.presence — bridge pattern; refactor when Platform replaces window.server
  'src/stores/projectStore.ts',         // refactor in Phase C.9
  'src/stores/roleStore.ts',            // window.server.roles — bridge pattern; refactor when Platform replaces window.server
  'src/stores/serverStore.ts',          // refactor in Phase C.4
  'src/stores/todoStore.ts',            // window.server.todos — bridge pattern (lifted from client/ in Phase 4.F); refactor when Platform replaces window.server
  'src/stores/userDirectoryStore.ts',   // window.server.cloud.getServerMembers — bridge pattern (lifted from client/ with owner-grouping); refactor when Platform replaces window.server
  'src/api/bridge.ts',                  // the ONE typed `window.server` accessor — new shared code imports it instead of hand-rolling its own read
  'src/api/adminBridge.ts',             // refactor in Phase D.2 (route through Platform.navigator)
  'src/api/serverApi.ts',               // refactor in Phase D.2 (route through Platform.storage + .navigator)
  'src/utils/detectOS.ts',              // navigator.userAgent inside typeof-guard; safe on RN (returns 'unknown'); follow-up: Platform.os
];

function main() {
  // Get the directory where this script is located (packages/ui/scripts)
  // then resolve up to packages/ui for the glob
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const uiDir = dirname(scriptDir); // packages/ui

  const files = listSourceFiles(uiDir)
    .filter((f) => !f.endsWith('.test.ts') && !f.endsWith('.test.tsx'))
    .filter((f) => !f.endsWith('.d.ts')) // declaration files have no runtime code; window.* refs are type augmentations
    .filter((f) => !f.includes('/platform/')) // platform/ is the adapter layer; allowed
    .filter((f) => !ALLOWLIST_FILES.includes(f));

  const violations: string[] = [];

  for (const file of files) {
    const absolutePath = `${uiDir}/${file}`;
    const src = readFileSync(absolutePath, 'utf8');
    for (const dep of FORBIDDEN_IMPORTS) {
      // Match `from '<dep>'` or `from "<dep>"` or `import('<dep>')`
      const re = new RegExp(`from\\s+['"]${dep}['"]|import\\(['"]${dep}['"]\\)`);
      if (re.test(src)) {
        violations.push(`${file}: imports forbidden module '${dep}'`);
      }
    }
    for (const re of FORBIDDEN_GLOBALS) {
      if (re.test(src)) {
        violations.push(`${file}: uses forbidden global ${re.source}`);
      }
    }
  }

  if (violations.length) {
    console.error('packages/ui boundary check FAILED:');
    for (const v of violations) console.error('  ' + v);
    console.error('\nFix by routing through packages/ui/src/platform/* instead.');
    process.exit(1);
  } else {
    console.log('packages/ui boundary check passed.');
  }
}

main();
