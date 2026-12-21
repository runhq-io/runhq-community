import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  importChain,
  importedSpecifiers,
  resolveRelativeSource,
  walkImportGraph,
  type ImportGraph,
} from './lib/importGraph.js';

/**
 * The server edition boundary: RunHQ
 * Community is the shared server composed by `server/src/main.community.ts`,
 * and paid / cloud code is PHYSICALLY ABSENT from it — left out at compile
 * time, never hidden behind a runtime flag.
 *
 * Fails when
 *   1. a file reachable from the Community entry point (static, type-only,
 *      dynamic or `require` import) lives under `server/src/ee/`;
 *   2. a reachable file is one of the cloud/paid modules named in
 *      PRIVATE_SOURCES (the modules known to be PRIVATE that have
 *      not been moved under `ee/` yet — the gate fails until it is);
 *   3. a reachable file imports a cloud-only package (PRIVATE_PACKAGES);
 *   4. a reachable file has a dynamic `import(expr)` the walker cannot follow
 *      (it could reach anything, so it cannot be proved absent);
 *   5. any server source outside `server/src/ee/` — tests included — imports
 *      from `ee/`, except the cloud composition root `server/src/index.ts`.
 *
 * Run: `pnpm check-edition-isolation` (`--json` for machine output,
 * `--root <dir>` to check another tree with the same layout).
 */

/** Paths are relative to the repository root, '/'-separated. */
export const SERVER_SRC = 'server/src';
export const EE_DIR = `${SERVER_SRC}/ee/`;
export const COMMUNITY_ENTRY = `${SERVER_SRC}/main.community.ts`;
/** The only file outside `ee/` allowed to import it: the cloud entry point. */
export const CLOUD_ENTRY = `${SERVER_SRC}/index.ts`;

export interface PrivateSource {
  /** Matched against the repo-relative path of every reachable file. */
  pattern: RegExp;
  /** Why it is private (shown in the failure). */
  why: string;
}

/**
 * Cloud / paid modules that may still live outside `ee/`. Each one
 * reachable from the Community entry point fails the gate: the fix is to move
 * it under `ee/` behind an edition contract, never to delete its line here.
 * A line whose module has moved (CanonicalTaskApiClient, UserIdentityService,
 * fly-replay, CloudDictation, …) stays: it now fails a copy brought back to
 * the shared tree, which the `ee-reachable` rule alone would not see.
 */
export const PRIVATE_SOURCES: PrivateSource[] = [
  { pattern: /^server\/src\/services\/CanonicalTaskApiClient\.ts$/, why: 'cloud TaskStore (RunHQ API)' },
  { pattern: /^server\/src\/services\/TaskAttachmentStorageService\.ts$/, why: 'cloud AttachmentStore (R2 via the BE)' },
  { pattern: /^server\/src\/workflow\/cronSyncClient\.ts$/, why: 'cloud Scheduler (BE cron)' },
  { pattern: /^server\/src\/http\/routes\/cron-fire\.ts$/, why: 'cloud Scheduler fire route' },
  { pattern: /^server\/src\/http\/routes\/internal-[^/]+\.ts$/, why: '/api/internal/* HMAC routes (only the BE calls them)' },
  { pattern: /^server\/src\/services\/github\/CloudGithubClient\.ts$/, why: 'cloud GitHubCredentials (RunHQ GitHub App)' },
  { pattern: /^server\/src\/services\/inference\//, why: 'RunHQ inference pool' },
  { pattern: /^server\/src\/services\/modelProvider\/(RunhqHostedProvider|OwnerAiEntitlement)\.ts$/, why: 'RunHQ hosted AI' },
  { pattern: /^server\/src\/services\/dictation\/CloudDictation\.ts$/, why: 'cloud dictation' },
  { pattern: /^server\/src\/(byod|host|desktopBrowser|teamBrowser|remoteBrowser)\//, why: 'computers / browsers (cloud)' },
  { pattern: /^server\/src\/services\/(analytics|crm|evolve|marketing|supportAgent)\//, why: 'paid module' },
  { pattern: /^server\/src\/services\/[^/]*[Ww]idget[^/]*\.ts$/, why: 'widget (paid module)' },
  { pattern: /^server\/src\/http\/routes\/widget-[^/]+\.ts$/, why: 'widget routes (paid module)' },
  { pattern: /^server\/src\/services\/crowdStarterProvision\.ts$/, why: 'crowd starter (cloud widget)' },
  { pattern: /^server\/src\/templates\/starterCrowdFiles\.generated\.ts$/, why: 'crowd starter files' },
  { pattern: /MirrorPush\.ts$/, why: 'cloud mirror' },
  { pattern: /^server\/src\/services\/CloudJobEndReporter\.ts$/, why: 'cloud job-end reporter' },
  { pattern: /^server\/src\/services\/UserIdentityService\.ts$/, why: 'cloud member directory' },
  { pattern: /^server\/src\/http\/fly-replay\.ts$/, why: 'Fly.io routing' },
  { pattern: /^server\/src\/assistant\/CloudModuleReads\.ts$/, why: 'paid module reads (BE)' },
  { pattern: /^server\/src\/assistant\/modules\/(marketing|sales|revenue|widget|metrics)[^/]*$/, why: 'paid assistant module' },
];

/** Packages Community must never import (bare name or any subpath). */
export const PRIVATE_PACKAGES: Array<{ name: string; why: string }> = [
  { name: '@runhq/browser-kit', why: 'cloud browser kit (private package)' },
  { name: '@sentry/node', why: 'error monitoring reports to a third party; Community has no telemetry (cloud: server/src/ee/observability.ts)' },
];

export interface Violation {
  rule: 'ee-reachable' | 'private-source' | 'private-package' | 'opaque-dynamic-import' | 'imports-ee';
  file: string;
  detail: string;
  /** Entry point → … → file, for reachability violations. */
  chain?: string[];
}

export interface CheckResult {
  reachable: number;
  violations: Violation[];
}

const toPosix = (p: string): string => p.split(path.sep).join('/');

function listServerSources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === 'node_modules' || name === 'dist') continue;
      const abs = path.join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (/\.(ts|tsx|mts|cts)$/.test(name)) out.push(abs);
    }
  };
  walk(path.join(root, SERVER_SRC));
  return out;
}

function packageMatches(spec: string, name: string): boolean {
  return spec === name || spec.startsWith(name + '/');
}

/** Run every rule against the tree at `root` (the repository root). */
export function checkEditionIsolation(root: string): CheckResult {
  const rel = (abs: string): string => toPosix(path.relative(root, abs));
  const graph: ImportGraph = walkImportGraph([path.join(root, COMMUNITY_ENTRY)]);
  const chainOf = (abs: string): string[] => importChain(graph, abs).map(rel);
  const violations: Violation[] = [];

  for (const abs of graph.files) {
    const file = rel(abs);
    if (file.startsWith(EE_DIR)) {
      violations.push({ rule: 'ee-reachable', file, detail: 'under server/src/ee/', chain: chainOf(abs) });
      continue;
    }
    const priv = PRIVATE_SOURCES.find((p) => p.pattern.test(file));
    if (priv) {
      violations.push({ rule: 'private-source', file, detail: priv.why, chain: chainOf(abs) });
    }
  }
  for (const edge of graph.packageImports) {
    const pkg = PRIVATE_PACKAGES.find((p) => packageMatches(edge.specifier, p.name));
    if (pkg) {
      violations.push({
        rule: 'private-package',
        file: rel(edge.from),
        detail: `imports '${edge.specifier}' (${pkg.why})`,
        chain: chainOf(edge.from),
      });
    }
  }
  for (const { file, line } of graph.opaqueDynamicImports) {
    violations.push({
      rule: 'opaque-dynamic-import',
      file: rel(file),
      detail: `line ${line}: import() of a computed specifier cannot be proved to stay out of ee/`,
      chain: chainOf(file),
    });
  }

  const eeRoot = path.join(root, EE_DIR);
  for (const abs of listServerSources(root)) {
    const file = rel(abs);
    if (file.startsWith(EE_DIR) || file === CLOUD_ENTRY) continue;
    const text = readFileSync(abs, 'utf8');
    for (const spec of new Set(importedSpecifiers(text))) {
      if (!spec.startsWith('.')) continue;
      const target = resolveRelativeSource(abs, spec) ?? path.resolve(path.dirname(abs), spec);
      if (toPosix(target).startsWith(toPosix(eeRoot))) {
        violations.push({ rule: 'imports-ee', file, detail: `imports '${spec}'` });
      }
    }
  }

  violations.sort((a, b) => a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file));
  return { reachable: graph.files.size, violations };
}

export function formatResult(result: CheckResult): string {
  if (result.violations.length === 0) {
    return `Edition isolation OK (${result.reachable} files reachable from ${COMMUNITY_ENTRY}, none private)`;
  }
  const lines = [`Edition isolation FAILED: ${result.violations.length} violation(s) (${result.reachable} files reachable from ${COMMUNITY_ENTRY})`];
  for (const v of result.violations) {
    lines.push(`  - [${v.rule}] ${v.file}: ${v.detail}`);
    if (v.chain && v.chain.length > 1) lines.push(`      via ${v.chain.join(' → ')}`);
  }
  return lines.join('\n');
}

// CLI entry: exits non-zero on any violation.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1]
    ? path.resolve(args[rootIdx + 1])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = checkEditionIsolation(root);
  if (args.includes('--json')) process.stdout.write(JSON.stringify(result) + '\n');
  else (result.violations.length ? console.error : console.log)(formatResult(result));
  process.exit(result.violations.length ? 1 : 0);
}
