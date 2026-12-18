import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { loadPublicRules, scanText, selectRules } from './lib/communityLeakScan.mjs';
import { importedSpecifiers } from './lib/importGraph.js';

/**
 * The MIT packages RunHQ publishes to npm (@runhq/server-protocol,
 * -shared, -runtime): every tracked source file may import only Node built-ins,
 * each other and an explicit allowlist, and no tracked file may carry a
 * secret-shaped literal. Run: `pnpm check-oss-isolation`.
 *
 * The June "RunHQ Lite" packages it also covered (adapter-local, local-server,
 * runhq, runtime-local, web) were retired on 2026-12-15:
 * their WebSocket took any token and checked no Origin, and the open-source
 * edition is the real server in a Community build instead.
 */
const OSS_PACKAGE_GLOBS = ['packages/shared', 'packages/protocol', 'packages/runtime'];

// Secret-shaped literals that must never appear in tracked OSS source: the
// secret-format rules of the shared leak rule set (scripts/lib/leakRules.public.json,
// also used by the Community export and the public repo's CI). A PEM header
// alone is not a key — the private-key rule needs key material after it, since
// that header is also how code checks a key it was given (protocol/analyticsSources.ts).
const SECRET_RULES = selectRules(loadPublicRules(), (r: { secret: boolean }) => r.secret);

// Node built-in bare names (without 'node:' prefix) that are always allowed.
const NODE_BUILTINS = new Set([
  'fs', 'path', 'os', 'crypto', 'util', 'events', 'stream', 'url',
  'http', 'https', 'child_process', 'assert', 'buffer', 'process',
]);

// External packages (and their subpaths) the published packages may import.
const EXTERNAL_ALLOWLIST = [
  'zod',
  '@runhq/server-protocol', '@runhq/server-runtime', '@runhq/server-shared',
  'vitest',
];

function isAllowedSpecifier(spec: string): boolean {
  // Relative imports are always allowed
  if (spec.startsWith('.')) return true;
  // node: protocol builtins
  if (spec.startsWith('node:')) return true;
  // Bare node builtin names
  if (NODE_BUILTINS.has(spec)) return true;
  // Allowlisted external packages (exact match or subpath e.g. 'zod/mini')
  for (const allowed of EXTERNAL_ALLOWLIST) {
    if (spec === allowed || spec.startsWith(allowed + '/')) return true;
  }
  return false;
}

export interface SourceFile { file: string; text: string; }
export interface Violation { file: string; reason: string; }

export function findViolations(files: SourceFile[]): Violation[] {
  const out: Violation[] = [];
  for (const { file, text } of files) {
    // Import isolation only applies to real source files. Markdown (.md) and
    // JSON carry illustrative code samples / data, not module graph edges, so
    // scanning them for imports produces false positives (e.g. a README's
    // code example). Secrets are still scanned
    // in every tracked file below.
    if (/\.tsx?$/.test(file)) {
      const seen = new Set<string>();
      for (const spec of importedSpecifiers(text)) {
        if (!seen.has(spec) && !isAllowedSpecifier(spec)) {
          seen.add(spec);
          out.push({ file, reason: `forbidden import '${spec}' in ${file}` });
        }
      }
    }
    // Check for hardcoded secrets (one violation per file is enough to fail).
    const secret = scanText(file, text, SECRET_RULES).find((f: { line: number }) => f.line > 0);
    if (secret) out.push({ file, reason: `possible hardcoded secret (${secret.rule}) at ${file}:${secret.line}` });
  }
  return out;
}

export function collectTrackedSources(): SourceFile[] {
  const files = execSync(`git ls-files ${OSS_PACKAGE_GLOBS.join(' ')}`, { encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(ts|tsx|json|md)$/.test(f) && !/\.test\.tsx?$/.test(f));
  return files.map((file) => ({ file, text: readFileSync(file, 'utf8') }));
}

// CLI entry: exits non-zero on any violation.
if (import.meta.url === `file://${process.argv[1]}`) {
  const violations = findViolations(collectTrackedSources());
  if (violations.length) {
    console.error('OSS isolation violations:');
    for (const v of violations) console.error('  - ' + v.reason);
    process.exit(1);
  }
  console.log('OSS isolation OK');
}
