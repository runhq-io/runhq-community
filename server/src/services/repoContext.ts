/**
 * Reading a project's folder into a bounded text snapshot a model can be shown.
 *
 * Extracted from `ProjectSetupService`, which grew this machinery for the
 * Preview and Deploy wands, when the Analytics wand needed the same thing for a
 * different question. The primitives are here; WHICH files each wand asks for
 * stays with the wand, because "what is worth reading" is the interesting part
 * of each one and the least sharable.
 *
 * Every read is bounded three ways — a per-file cap, a total budget, and a cap
 * on how many entries a listing may hold — so one enormous file, or a repo with
 * a hundred thousand of them, cannot dominate a prompt or stall a request. All
 * reads are of fixed relative names under a folder the caller has already
 * resolved, so there is no path-traversal surface.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Per-file cap so one giant file can't dominate the prompt budget. */
export const MAX_FILE_CHARS = 8_000;
/** Total cap across all gathered files. */
export const MAX_CONTEXT_CHARS = 120_000;
/** Cap on the shallow top-level directory listing. */
export const MAX_DIR_ENTRIES = 250;

/**
 * Directories never worth reading, whatever the question is — build output,
 * dependencies, VCS and caches.
 *
 * Exported because every walk over a project's tree needs the same answer, and
 * the two that existed before this (the source-tree walk here, and
 * ProjectSetupService's framework-marker walk) had drifted into two lists that
 * disagreed about `tmp` and `bower_components`.
 */
export const SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', 'coverage',
  '__pycache__', '.venv', 'venv', '.gradle', '.idea', '.vscode',
  'tmp', 'temp', 'bower_components',
]);

/**
 * One file, as a fenced block, or null when it is missing, unreadable, or not a
 * file at all. Truncation is SAID rather than hidden — a model shown half a
 * config without being told will happily reason about the half it cannot see.
 */
export function readFileBlock(folder: string, rel: string, budget: number): { text: string } | null {
  const abs = path.join(folder, rel);
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return null;
    let content = fs.readFileSync(abs, 'utf8');
    let truncated = false;
    const cap = Math.min(MAX_FILE_CHARS, budget);
    if (content.length > cap) {
      content = content.slice(0, cap);
      truncated = true;
    }
    const header = `## File: ${rel}${truncated ? ' (truncated)' : ''}`;
    return { text: `${header}\n\`\`\`\n${content}\n\`\`\`` };
  } catch {
    // Missing / binary / unreadable — skip silently.
    return null;
  }
}

/** The folder's immediate contents, directories marked with a trailing slash. */
export function topLevelListing(folder: string): string | null {
  try {
    const entries = fs.readdirSync(folder, { withFileTypes: true })
      .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
      .slice(0, MAX_DIR_ENTRIES)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
    return entries.length ? entries.join('\n') : null;
  } catch {
    return null;
  }
}

/** Lockfiles → the package manager their presence implies. */
const LOCKFILE_HINTS: Array<{ file: string; manager: string }> = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'bun.lockb', manager: 'bun' },
  { file: 'package-lock.json', manager: 'npm' },
];

export function detectPackageManager(folder: string): string | null {
  for (const { file, manager } of LOCKFILE_HINTS) {
    try {
      if (fs.existsSync(path.join(folder, file))) return `${manager} (found ${file})`;
    } catch { /* unreadable — skip */ }
  }
  return null;
}

/**
 * Read as many of `files` as the budget allows, in order, skipping case
 * variants of a name already read. Returns the blocks and what is left of the
 * budget, so a caller can spend the remainder on something else.
 */
export function gatherFiles(
  folder: string,
  files: readonly string[],
  budget: number,
): { blocks: string[]; remaining: number } {
  const blocks: string[] = [];
  const seen = new Set<string>();
  let remaining = budget;
  for (const rel of files) {
    if (remaining <= 0) break;
    const lower = rel.toLowerCase();
    if (seen.has(lower)) continue;
    const block = readFileBlock(folder, rel, remaining);
    if (block) {
      seen.add(lower);
      blocks.push(block.text);
      remaining -= block.text.length;
    }
  }
  return { blocks, remaining };
}

/** How many GitHub Actions workflow files are inlined (deploy hints live there). */
export const MAX_WORKFLOW_FILES = 4;

export function readWorkflows(folder: string, budget: number): string | null {
  const dir = path.join(folder, '.github', 'workflows');
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.(ya?ml)$/i.test(f)).sort().slice(0, MAX_WORKFLOW_FILES);
  } catch {
    return null;
  }
  if (!files.length) return null;

  const { blocks } = gatherFiles(
    folder,
    files.map((f) => path.join('.github', 'workflows', f)),
    budget,
  );
  return blocks.length ? blocks.join('\n\n') : null;
}

// ── walking the source tree ────────────────────────────────────────────────

export interface TreeOptions {
  /** How deep to descend. 1 is the folder itself. */
  maxDepth: number;
  /** How many paths to return before stopping. */
  maxEntries: number;
}

/**
 * Source paths under `folder`, breadth-first, relative and sorted.
 *
 * Breadth-first on purpose: a repo's shape lives near the top, and a
 * depth-first walk spends the whole entry budget inside the first package it
 * finds. Build output and dependencies are skipped — they describe what a
 * toolchain produced, never what the product does.
 */
export function sourceTree(folder: string, opts: TreeOptions): string[] {
  const out: string[] = [];
  let queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: folder, rel: '', depth: 0 }];

  while (queue.length > 0 && out.length < opts.maxEntries) {
    const next: typeof queue = [];
    for (const dir of queue) {
      if (out.length >= opts.maxEntries) break;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= opts.maxEntries) break;
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        if (SKIP_DIRS.has(entry.name)) continue;
        const rel = dir.rel ? `${dir.rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          out.push(`${rel}/`);
          if (dir.depth + 1 < opts.maxDepth) {
            next.push({ abs: path.join(dir.abs, entry.name), rel, depth: dir.depth + 1 });
          }
        } else {
          out.push(rel);
        }
      }
    }
    queue = next;
  }

  return out;
}

export interface GrepOptions extends TreeOptions {
  /** Only files whose name matches this are opened. */
  filePattern: RegExp;
  /** How many matching LINES to collect before stopping. */
  maxMatches: number;
}

export interface GrepHit {
  /** Path relative to the folder. */
  file: string;
  /** 1-based, as an editor counts. */
  line: number;
  text: string;
}

/**
 * Lines matching `pattern` in the project's source files.
 *
 * Bounded by the same three caps as everything else here, and additionally by
 * `maxMatches`: the point is to show a model a handful of real call sites, not
 * to be a search engine. A file that cannot be read as UTF-8 is skipped rather
 * than reported — a binary that happens to contain the bytes is not a call
 * site.
 */
export function grepSource(folder: string, pattern: RegExp, opts: GrepOptions): GrepHit[] {
  const hits: GrepHit[] = [];
  for (const rel of sourceTree(folder, opts)) {
    if (hits.length >= opts.maxMatches) break;
    if (rel.endsWith('/') || !opts.filePattern.test(rel)) continue;
    let content: string;
    try {
      const abs = path.join(folder, rel);
      if (fs.statSync(abs).size > MAX_FILE_CHARS * 8) continue;
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\u0000')) continue;
    const lines = content.split('\n');
    for (let i = 0; i < lines.length && hits.length < opts.maxMatches; i += 1) {
      // A fresh lastIndex per line: a /g/ pattern reused across lines skips
      // matches, which would silently drop call sites.
      pattern.lastIndex = 0;
      if (pattern.test(lines[i]!)) {
        hits.push({ file: rel, line: i + 1, text: lines[i]!.trim().slice(0, 300) });
      }
    }
  }
  return hits;
}
