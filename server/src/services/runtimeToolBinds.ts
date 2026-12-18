import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CLOUD_PROJECT_BASE_DIR } from '../config/paths.js';

// Dirs too broad to ever bind directly, exact match only — children of these
// (e.g. `/root/.local/bin`) are still fine to bind, only the bare root isn't.
// This is a static floor; it does NOT know about the project base dir, which
// is why `isRefusedBindDir` below layers a dynamic rule on top of it.
const SYSTEM_ROOTS = new Set([
  '/', '/root', '/home', '/etc', '/var', '/tmp', '/usr', '/bin', '/sbin',
  '/lib', '/lib64', '/opt', '/app', '/app/data',
]);

// Fallback project base dir for callers that don't pass one (tests / other
// back-compat call sites): getProjectBaseDir()'s own last default. Real call
// sites (server.ts) always pass the live value, so this never drives a server.
const DEFAULT_PROJECT_BASE_DIR = CLOUD_PROJECT_BASE_DIR;

/**
 * A candidate bind dir `d` is refused if it's an exact-match system root, OR
 * if it is the project base dir itself, OR an ancestor of it. Binding an
 * ancestor of the project base dir would re-expose every sibling project
 * (and their .env/secrets) underneath the sandbox's deny-masks, since those
 * masks are only applied within a single project's own bind. This tracks
 * `getProjectBaseDir()` dynamically instead of a hardcoded constant, so it
 * stays correct if `PROJECT_BASE_DIR` is ever overridden away from the
 * default `/app/data/home` layout.
 */
function isRefusedBindDir(d: string, projectBaseDir: string): boolean {
  if (SYSTEM_ROOTS.has(d)) return true;
  if (d === projectBaseDir) return true;
  if (projectBaseDir.startsWith(d + path.sep)) return true; // d is an ancestor of the base
  return false;
}

/**
 * Resolves a tool name to its absolute path on PATH, the way a shell's
 * `command -v` would. Injectable so tests can drive a controlled PATH /
 * fake lookup without shelling out to the real `command -v`.
 */
export type ToolResolver = (tool: string) => string | null;

/** Default resolver: shells out to `command -v <tool>` via bash. */
export const resolveToolPath: ToolResolver = (tool) => {
  const which = spawnSync('command', ['-v', tool], { shell: '/bin/bash', encoding: 'utf8' });
  const out = (which.status === 0 ? which.stdout.trim().split('\n')[0] : '').trim();
  return out || null;
};

/**
 * Given an absolute path, returns the nearest "package root" ancestor
 * directory it lives under — `node_modules/<pkg>` or
 * `node_modules/@scope/<pkg>` — or null if the path isn't inside a
 * node_modules tree at all.
 *
 * Node CLIs commonly ship a `bin/` entry script that does its own
 * `require.resolve('<sibling-package>/...')` at runtime, where the sibling
 * lives in the *package's own* `node_modules/` — a directory that sits next
 * to `bin/`, not inside it (e.g. `@openai/codex`'s bin script resolves
 * `@openai/codex-linux-x64` from `.../@openai/codex/node_modules/`). Binding
 * only the immediate hop directory (`.../@openai/codex/bin`) misses that
 * sibling entirely. Binding the package root instead covers `bin/`, `dist/`,
 * and the package's own `node_modules/` in one shot.
 */
function packageRootOf(p: string): string | null {
  const parts = p.split(path.sep);
  const nmIdx = parts.lastIndexOf('node_modules');
  if (nmIdx === -1 || nmIdx + 1 >= parts.length) return null;
  const scoped = parts[nmIdx + 1].startsWith('@');
  const end = nmIdx + (scoped ? 3 : 2); // node_modules/@scope/pkg  OR  node_modules/pkg
  if (end > parts.length) return null;
  return parts.slice(0, end).join(path.sep);
}

/**
 * Resolve the directories that must be bind-mounted (read-only) so the given
 * CLI tools resolve inside a bwrap sandbox. Follows each tool's symlink chain,
 * collecting the directory of every hop plus the final real target's dir (or
 * the dir itself if the target is a directory, e.g. claude's versioned install).
 * For any hop that resolves into a node_modules package tree, also collects
 * that package's root directory (see `packageRootOf`) so Node CLIs that
 * `require.resolve()` a sibling dependency out of their own `node_modules/`
 * (e.g. codex's native optional dependency) keep working inside the sandbox.
 *
 * System-root and project-base-ancestor dirs are always excluded (see
 * `isRefusedBindDir`) — binding them would expose sibling projects or the
 * whole shared home, defeating the point of the sandbox. Nested dirs are
 * collapsed to their containing (already-collected) superset.
 *
 * `opts.extraDirs` additionally binds fixed, deterministic dirs regardless
 * of whether they exist on disk yet (see the option's doc) — join the same
 * guardrail + dedup + collapse pipeline as the tool-resolved dirs.
 */
export interface ResolveRuntimeToolBindsOptions {
  /** Live project base dir (getProjectBaseDir()) to derive the ancestor-refusal rule from. */
  projectBaseDir?: string;
  /** Injectable tool resolver, for tests. */
  resolver?: ToolResolver;
  /**
   * Extra directories to bind unconditionally, bypassing the existence check
   * applied to tool-resolved dirs. Use for deterministic paths that are
   * created LATER in the boot sequence (e.g. the runhq helper bin dir, which
   * is populated inside the `httpServer.listen` callback, well after this
   * function runs during service construction) — since `bwrap` binds these
   * with `--ro-bind-try`, a not-yet-existing dir is a harmless no-op at build
   * time and will simply start resolving once the real dir shows up. Still
   * subject to the same `isRefusedBindDir` guardrail (system roots /
   * project-base-dir ancestors) and to the final dedup + nested-collapse
   * pass, same as tool-resolved dirs.
   */
  extraDirs?: string[];
}

export function resolveRuntimeToolBinds(
  tools: string[],
  // Accepts either the options object, or (back-compat) a bare ToolResolver
  // function the way earlier callers/tests invoked this.
  opts?: ResolveRuntimeToolBindsOptions | ToolResolver,
): string[] {
  const normalizedOpts: ResolveRuntimeToolBindsOptions =
    typeof opts === 'function' ? { resolver: opts } : (opts ?? {});
  const resolve = normalizedOpts.resolver ?? resolveToolPath;
  const projectBaseDir = normalizedOpts.projectBaseDir ?? DEFAULT_PROJECT_BASE_DIR;

  const dirs = new Set<string>();
  const addDirOf = (p: string) => {
    let d: string;
    try {
      d = fs.statSync(p).isDirectory() ? p : path.dirname(p);
    } catch {
      d = path.dirname(p);
    }
    if (d && path.isAbsolute(d) && !isRefusedBindDir(d, projectBaseDir)) dirs.add(d);
  };
  const addIfExistingDir = (d: string | null) => {
    if (!d || !path.isAbsolute(d) || isRefusedBindDir(d, projectBaseDir)) return;
    try {
      if (fs.statSync(d).isDirectory()) dirs.add(d);
    } catch {
      // doesn't exist on disk; nothing to bind.
    }
  };

  for (const tool of tools) {
    let cur = resolve(tool);
    if (!cur || !path.isAbsolute(cur)) continue;
    // Walk the symlink chain, collecting each hop's dir.
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      addDirOf(cur);
      addIfExistingDir(packageRootOf(cur));
      let target: string | null = null;
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) target = fs.readlinkSync(cur);
      } catch {
        target = null;
      }
      if (!target) break;
      cur = path.isAbsolute(target) ? target : path.resolve(path.dirname(cur), target);
    }
  }

  // Keep only existing dirs; drop any nested under another collected dir (superset wins).
  const existing = [...dirs].filter((d) => {
    try {
      return fs.existsSync(d);
    } catch {
      return false;
    }
  });

  // extraDirs bypass the existence filter (by design — see the option's
  // doc), but still go through the refusal guardrail, then join the
  // tool-resolved set for a single dedup + nested-collapse pass below.
  const extra = (normalizedOpts.extraDirs ?? []).filter(
    (d) => path.isAbsolute(d) && !isRefusedBindDir(d, projectBaseDir),
  );
  const union = [...new Set([...existing, ...extra])];

  return union.filter((d) => !union.some((o) => o !== d && d.startsWith(o + path.sep)));
}
