import { globSync } from 'glob';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DenyMask {
  /** Absolute path (inside a bound root) to overlay with /dev/null or tmpfs. */
  path: string;
  kind: 'file' | 'dir';
}

/**
 * Map a glob match to the concrete mask target that will actually exist inside
 * the sandbox, or `null` when it must contribute no mask.
 *
 * The match's path is `realpathSync`-resolved — following symlinks in the LEAF
 * *and* every intermediate parent component — then checked against the REAL
 * (also realpath'd) form of each bound root. This is the load-bearing safety
 * step:
 *
 * - A deny-glob-matched symlink (`.env.production -> config/prod.env`) can't be
 *   masked at the link node itself (bwrap resolves bind targets through
 *   symlinks) and must NOT be skipped (skipping leaves the secret readable via
 *   the link) — we mask its resolved in-root target instead.
 * - A match that resolves OUTSIDE every bound root — whether via the leaf
 *   (`.env -> /etc/passwd`) or an intermediate symlinked parent
 *   (`.env.production -> alias/prod.env` where `alias -> /outside`) — points at
 *   a path that is never bound in the sandbox, so it is already unreachable and
 *   contributes no mask. Returning `null` here (rather than a lexically-in-root
 *   path) avoids handing bwrap a bind target that doesn't exist in its mount
 *   namespace, which would fail the spawn with a runtime error instead of the
 *   clean refusal path.
 *
 * The accepted real target is mapped BACK into the bound-root path space
 * (`<boundRoot>/<rel>`), because that identity-bound path — not the host-
 * canonical one, which may live under a differently-named prefix if the root
 * itself has a symlinked ancestor — is what exists as a mount target inside the
 * sandbox. `rootPairs` is ordered most-specific-real-root-first at the call
 * site so a nested bound root wins.
 */
function canonicalMaskTarget(
  match: string,
  rootPairs: ReadonlyArray<{ bound: string; real: string }>,
): DenyMask | null {
  let real: string;
  try {
    real = fs.realpathSync(match); // resolves leaf + parent symlinks; throws on dangling/loop
  } catch {
    return null; // dangling / symlink loop → unreachable in the sandbox
  }
  const owner = rootPairs.find((rp) => real === rp.real || real.startsWith(rp.real + path.sep));
  if (!owner) return null; // outside every bound root → never bound → no mask
  const rel = path.relative(owner.real, real);
  const boundPath = rel ? path.join(owner.bound, rel) : owner.bound;
  let st: fs.Stats;
  try {
    st = fs.statSync(real); // `real` is canonical (not a symlink) → follow is safe
  } catch {
    return null;
  }
  return { path: boundPath, kind: st.isDirectory() ? 'dir' : 'file' };
}

/**
 * Resolve deny-glob patterns to concrete mask targets that exist inside the
 * given bound roots. Used to build `--ro-bind /dev/null <file>` (files) and
 * `--tmpfs <dir>` (dirs) overlays for a strict sandbox spawn.
 *
 * Safety: every match is realpath-resolved and clamped to the REAL form of a
 * bound root (`canonicalMaskTarget` — defeats leaf- and parent-symlink escapes
 * and masks a symlinked secret's in-root target), and node_modules/.git are
 * ignored for bounded cost. Only existing paths yield a mask (bwrap requires the
 * mount target to exist and match type).
 */
export function resolveDenyMasks(roots: string[], globs: string[]): DenyMask[] {
  const byPath = new Map<string, DenyMask>();

  // Normalize away trailing separators (e.g. a startingFolder configured as
  // "/tmp/proj/"), dedup, and pair each bound (lexical) root with its realpath
  // for canonical containment + map-back. A strict non-worktree run binds both
  // projectFolder and the worktree, so a symlink target is clamped against
  // every bound root. Most-specific real root first so a nested bound root wins
  // the map-back. A root that can't be realpath'd (doesn't exist on disk) is
  // dropped — nothing under it is bound anyway.
  const rootPairs: Array<{ bound: string; real: string }> = [];
  for (const bound of new Set(roots.filter((r) => r && path.isAbsolute(r)).map((r) => path.resolve(r)))) {
    try {
      rootPairs.push({ bound, real: fs.realpathSync(bound) });
    } catch {
      // root not on disk → skip
    }
  }
  rootPairs.sort((a, b) => b.real.length - a.real.length);
  if (rootPairs.length === 0) return [];

  for (const { bound: root } of rootPairs) {
    for (const pattern of globs) {
      let matches: string[] = [];
      try {
        matches = globSync(pattern, {
          cwd: root,
          dot: true,
          nodir: false,
          follow: false,
          absolute: true,
          ignore: ['**/node_modules/**', '**/.git/**'],
        });
      } catch {
        continue;
      }
      for (const m of matches) {
        const target = canonicalMaskTarget(m, rootPairs);
        if (target) byPath.set(target.path, target);
      }
    }
  }

  // A masked directory (tmpfs) already hides everything under it — drop
  // redundant nested file masks.
  const dirs = [...byPath.values()].filter((m) => m.kind === 'dir').map((m) => m.path);
  const result: DenyMask[] = [];
  for (const m of byPath.values()) {
    if (m.kind === 'file' && dirs.some((d) => m.path.startsWith(d + path.sep))) continue;
    result.push(m);
  }
  return result;
}

/**
 * Mask targets for absolute HOST deny paths (sandbox/hostDenyPaths.ts: `~/.ssh`,
 * keychains, browser profiles, the RunHQ data dir) that lie inside one of the
 * bound roots — the only way such a path can be visible in a bubblewrap
 * sandbox, which binds nothing else of the host's HOME or data dir.
 *
 * Same canonicalisation as the deny globs: the deny path is realpath'd and
 * mapped back into the bound root's path space, so a root reached through a
 * symlinked ancestor is masked where the sandbox actually sees it, and a deny
 * path that resolves outside every root (or does not exist) yields nothing.
 * A deny path that CONTAINS a bound root is not masked here — the root is a
 * deliberate bind, and the rest of the deny path is simply not bound.
 */
export function resolveHostDenyMasks(roots: string[], denyPaths: readonly string[]): DenyMask[] {
  const rootPairs: Array<{ bound: string; real: string }> = [];
  for (const bound of new Set(roots.filter((r) => r && path.isAbsolute(r)).map((r) => path.resolve(r)))) {
    try {
      rootPairs.push({ bound, real: fs.realpathSync(bound) });
    } catch {
      // root not on disk → nothing bound there
    }
  }
  rootPairs.sort((a, b) => b.real.length - a.real.length);
  if (rootPairs.length === 0) return [];

  const byPath = new Map<string, DenyMask>();
  for (const deny of denyPaths) {
    if (!path.isAbsolute(deny)) continue;
    const target = canonicalMaskTarget(path.resolve(deny), rootPairs);
    // A deny path that IS a bound root is the caller's own decision to bind it
    // (filtered out before binding) — never mask a whole root away.
    if (target && !rootPairs.some((rp) => rp.bound === target.path)) byPath.set(target.path, target);
  }
  const dirs = [...byPath.values()].filter((m) => m.kind === 'dir').map((m) => m.path);
  return [...byPath.values()]
    .filter((m) => !dirs.some((d) => d !== m.path && m.path.startsWith(d + path.sep)))
    .sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
}
