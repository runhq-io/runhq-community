/**
 * The edition a build is, and what makes a
 * Community bundle one: the paid and cloud-only modules are swapped for typed
 * stubs while the bundle is resolved, so their code is not in it at all —
 * never present-but-hidden behind a runtime flag.
 *
 *   RUNHQ_EDITION=community pnpm --filter @runhq/server-web build:community
 *
 * Unset (or `cloud`) is today's cloud client, unchanged.
 */
import fs from 'fs';
import path from 'path';
import type { Plugin } from 'vite';
import communityModuleStubs from './communityModuleStubs.json';

export type Edition = 'cloud' | 'community';

export function resolveEdition(value: string | undefined): Edition {
  const v = value?.trim();
  if (!v || v === 'cloud') return 'cloud';
  if (v === 'community') return 'community';
  throw new Error(`RUNHQ_EDITION must be "cloud" or "community", got ${JSON.stringify(value)}`);
}

/**
 * The Community module map (communityModuleStubs.json): each cloud-only or
 * paid module (path from the client root) and the stub that takes its place.
 * A stub exports the same names with the same types (checked by
 * src/edition/community/stubs.contract.test.ts, which the export leaves out
 * with the originals), so every importer still compiles and the original's
 * code — and everything only it imports — drops out of the bundle.
 *
 * Whole pages and routes that exist only in the cloud app (billing, welcome,
 * create-server, invites through the cloud, MFA, OAuth, preview gateway,
 * tests harness, …) need no entry: the Community app's route manifest
 * (src/edition/community/routes.tsx) never imports them.
 */
export const COMMUNITY_MODULE_STUBS: Readonly<Record<string, string>> = communityModuleStubs.stubs;

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** The stub (absolute) that replaces `resolvedId` in this map, or null. */
export function stubFor(
  root: string,
  resolvedId: string,
  stubs: Readonly<Record<string, string>> = COMMUNITY_MODULE_STUBS,
): string | null {
  const file = resolvedId.split('?')[0];
  if (!path.isAbsolute(file)) return null;
  const rel = toPosix(path.relative(root, file));
  const stub = stubs[rel];
  return stub ? path.resolve(root, stub) : null;
}

/** What a specifier may name, as TypeScript's bundler resolution reads it (`./x.js` may be `./x.ts`). */
const CANDIDATE_SUFFIXES = ['', '.ts', '.tsx', '.js', '.jsx', '.json', '/index.ts', '/index.tsx', '/index.js'];

/**
 * The stub for an import that names a mapped original by path, when the original
 * is not there to resolve: the Community tree, where cloud modules are physically
 * absent (community.manifest.json) and only their stubs ship.
 */
export function stubForMissing(
  root: string,
  source: string,
  importer: string,
  stubs: Readonly<Record<string, string>> = COMMUNITY_MODULE_STUBS,
): string | null {
  const spec = source.split('?')[0];
  if (!path.isAbsolute(spec) && !spec.startsWith('./') && !spec.startsWith('../')) return null;
  const base = path.isAbsolute(spec) ? spec : path.resolve(path.dirname(importer.split('?')[0]), spec);
  const stems = [base, base.replace(/\.(m?)jsx?$/, '')];
  for (const stem of stems) {
    for (const suffix of CANDIDATE_SUFFIXES) {
      const stub = stubs[toPosix(path.relative(root, stem + suffix))];
      if (stub) return path.resolve(root, stub);
    }
  }
  return null;
}

/**
 * Swaps the mapped modules, whatever specifier imported them (relative, `@/…`,
 * dynamic), whether or not the original is present: in the Community tree it is
 * not. Fails the build when a stub has moved, so the map cannot silently stop
 * swapping something. (That every original exists is held in the private tree by
 * edition.stubs.test.ts.)
 */
export function editionModules(root: string, stubs: Readonly<Record<string, string>> = COMMUNITY_MODULE_STUBS): Plugin {
  return {
    name: 'runhq-edition-modules',
    enforce: 'pre',
    buildStart() {
      for (const stub of Object.values(stubs)) {
        if (!fs.existsSync(path.resolve(root, stub))) {
          this.error(`edition module map: ${stub} does not exist (build-config/edition.ts)`);
        }
      }
    },
    async resolveId(source, importer, options) {
      if (!importer) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return stubForMissing(root, source, importer, stubs);
      if (resolved.external) return resolved;
      const stub = stubFor(root, resolved.id, stubs);
      // A stub never stands in for itself (it imports the original's types only).
      return stub && toPosix(path.resolve(importer.split('?')[0])) !== toPosix(stub) ? stub : resolved;
    },
  };
}

/**
 * The public files a Community build ships: everything in `public/` but the
 * Cloudflare Pages control files (`_headers`, `_redirects`), which name
 * RunHQ's own hosts and mean nothing to the workspace server that serves it.
 */
export const COMMUNITY_EXCLUDED_PUBLIC_FILES: readonly string[] = ['_headers', '_redirects'];

export function communityPublicFiles(publicDir: string): Plugin {
  return {
    name: 'runhq-community-public-files',
    apply: 'build',
    generateBundle() {
      const walk = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
        );
      for (const file of walk(publicDir)) {
        const rel = toPosix(path.relative(publicDir, file));
        if (COMMUNITY_EXCLUDED_PUBLIC_FILES.includes(rel)) continue;
        this.emitFile({ type: 'asset', fileName: rel, source: fs.readFileSync(file) });
      }
    },
  };
}

/**
 * The export's overlay (community.manifest.json `overlay`), applied in the
 * private tree: each file the export replaces resolves to its Community
 * version (`community/public/<path>`), as does its built copy (`dist/<path>.js`)
 * — the edition registry
 * (`packages/protocol/src/edition.ts`) above all, so a Community build or test
 * run here has Community's tool catalog, as the public tree does. Null in the
 * public tree: it has no manifest, its files already are the replacements.
 */
export function communityOverlay(repoRoot: string): Plugin | null {
  const manifestPath = path.join(repoRoot, 'community.manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  const overlay = (JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { overlay?: { from: string; replaces: string[] } }).overlay;
  if (!overlay) return null;
  const replaced = new Map<string, string>();
  for (const file of overlay.replaces) {
    const replacement = path.resolve(repoRoot, overlay.from, file);
    if (!fs.existsSync(replacement)) throw new Error(`community overlay: ${overlay.from}/${file} does not exist (community.manifest.json)`);
    replaced.set(toPosix(path.resolve(repoRoot, file)), replacement);
    // A workspace package is imported through its build (`src/x.ts` → `dist/x.js`,
    // e.g. @runhq/server-protocol): that copy resolves to the replacement too.
    const built = file.replace(/\/src\/(.*)\.tsx?$/, '/dist/$1.js');
    if (built !== file) replaced.set(toPosix(path.resolve(repoRoot, built)), replacement);
  }
  return {
    name: 'runhq-community-overlay',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) return resolved;
      return replaced.get(toPosix(resolved.id.split('?')[0])) ?? resolved;
    },
  };
}
