/**
 * File Service
 *
 * Manages file operations for sessions.
 * Each session has an isolated directory under sessions/{sessionId}.
 */

import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { glob } from 'glob';
import { assertRealpathWithin, openVerified } from '../workflow/security/pathSandbox.js';

/**
 * Re-check invoked with the REAL path of an already-open file handle (post-open,
 * so it's immune to a symlink swap between name-check and I/O). Throws to deny.
 * `ServerToolExecutor` passes the WorktreeAccessGuard deny-check here.
 */
export type OpenedPathVerifier = (realPath: string) => void;

export interface FileInfo {
  name: string;
  path: string;
  isDirectory: boolean;
  size?: number;
}

export interface FileMatch {
  path: string;
  size: number;
}

export interface SearchMatch {
  file: string;
  line: number;
  content: string;
  context?: string[];
  /**
   * Where each match sits INSIDE `content`, so a caller can highlight the
   * matched text rather than the whole line (what an editor's search results
   * show). Offsets are relative to `content`, which may be a window into a very
   * long line — see `contentOffset`.
   *
   * An empty array means the line matched only with zero-length matches (`x?`,
   * `^`): there is a match to report but nothing to highlight.
   */
  ranges?: Array<{ start: number; end: number }>;
  /**
   * Index in the original line at which `content` starts. Non-zero only when
   * the line was longer than `maxLineLength` and had to be windowed — a
   * minified bundle is one 2MB line, and shipping it whole to draw a 12px
   * result row is not a trade anyone would make.
   */
  contentOffset?: number;
}

export interface FileServiceConfig {
  dataDir: string;
  projectDir?: string;
}

/** How much of a file to sniff for NUL before deciding it is binary. */
const BINARY_SNIFF_BYTES = 8192;

/** Trim a context line to the same budget as a matched one. */
function clampLine(line: string, maxLineLength?: number): string {
  return maxLineLength !== undefined && line.length > maxLineLength ? line.slice(0, maxLineLength) : line;
}

/**
 * Every match of `regex` on one line, plus the slice of the line worth
 * returning.
 *
 * Returns null when the line does not match at all. An empty `ranges` with a
 * non-null result means either that the caller did not ask for ranges, or that
 * the line matched only zero-length (`^`, `x?`) — the old `.test()` said
 * "match" there, so it still does; there is simply nothing to highlight.
 *
 * `opts.ranges` is off by default and costs real work when on: without it this
 * stops at the first match, exactly as the `.test()` it replaced did.
 */
export function matchLine(
  line: string,
  regex: RegExp,
  opts: { ranges?: boolean; maxMatchesPerLine?: number; maxLineLength?: number } = {},
): { content: string; ranges: Array<{ start: number; end: number }>; contentOffset: number } | null {
  const { maxLineLength } = opts;
  const wantRanges = opts.ranges === true;
  const maxMatchesPerLine = opts.maxMatchesPerLine ?? 1000;
  // See the `g`-flag note in searchFiles: each line starts from a known
  // position so no line's result can depend on another's.
  regex.lastIndex = 0;
  const ranges: Array<{ start: number; end: number }> = [];
  let matchedAtAll = false;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(line)) !== null) {
    matchedAtAll = true;
    if (m[0].length === 0) {
      // A zero-length match never advances lastIndex on its own — without this
      // the loop spins forever on `x?`.
      regex.lastIndex++;
      continue;
    }
    ranges.push({ start: m.index, end: m.index + m[0].length });
    // One match is enough to say the line matched, and enough to anchor the
    // window below. Only a caller that will HIGHLIGHT them needs the rest.
    if (!wantRanges || ranges.length >= maxMatchesPerLine) break;
  }
  if (!matchedAtAll) return null;

  if (maxLineLength === undefined || line.length <= maxLineLength) {
    return { content: line, ranges: wantRanges ? ranges : [], contentOffset: 0 };
  }

  // A long line comes back as a window around its first match rather than
  // truncated at char 0: the match is the only part anyone is looking for, and
  // in a minified bundle it is nowhere near the start.
  const anchor = ranges[0]?.start ?? 0;
  const start = Math.max(0, Math.min(anchor - Math.floor(maxLineLength / 4), line.length - maxLineLength));
  const end = start + maxLineLength;
  const windowed: Array<{ start: number; end: number }> = [];
  for (const r of ranges) {
    if (r.end <= start || r.start >= end) continue;
    // A match straddling the window edge is clamped, not dropped: half a
    // highlight is honest, a missing one is not.
    windowed.push({ start: Math.max(r.start, start) - start, end: Math.min(r.end, end) - start });
  }
  return { content: line.slice(start, end), ranges: wantRanges ? windowed : [], contentOffset: start };
}

export class FileService {
  private config: FileServiceConfig;

  constructor(config: FileServiceConfig) {
    this.config = config;
  }

  // =========================================================================
  // Agent Server Operations
  // =========================================================================

  /**
   * Get the session folder path.
   */
  getSessionPath(sessionId: string): string {
    return path.resolve(this.config.dataDir, 'sessions', sessionId);
  }

  /**
   * @deprecated Use getSessionPath instead
   */
  getServerPath(agentId: string): string {
    return this.getSessionPath(agentId);
  }

  /**
   * Ensure the session directory exists.
   */
  private async ensureSessionDir(sessionId: string): Promise<string> {
    const sessionPath = this.getSessionPath(sessionId);
    await fs.mkdir(sessionPath, { recursive: true });
    return sessionPath;
  }

  /**
   * Resolve and validate a path within the agent's session directory.
   *
   * This resolver is confined to the agent's OWN session dir
   * (`<dataDir>/sessions/<agentId>`) — the guard below rejects anything that
   * escapes it. That directory is the agent's private scratch space (image
   * pastes, todo/context files, uploads); it is explicitly bind-mounted into
   * the bwrap sandbox for spawned processes (see
   * `SandboxSpawnService.buildBwrapInvocation` / `TerminalSessionManager`), so
   * it is an always-permitted location by design.
   *
   * A project's sandbox allowlist governs access to OTHER projects' folders and
   * host paths — none of which this resolver can ever reach (they are all
   * outside the session dir and rejected here). Project-file operations use
   * {@link resolveProjectPath}, which confines to the project folder. There is
   * therefore no allowlist check here: it could only ever produce false
   * denials of the agent's own session-dir writes (which is exactly what broke
   * image paste in sandboxed projects).
   */
  resolvePath(agentId: string, filePath: string): string {
    const agentPath = this.getSessionPath(agentId);
    const resolved = path.resolve(agentPath, filePath);
    const resolvedAgentDir = path.resolve(agentPath);

    // Security: ensure path is within the agent's session dir
    if (resolved !== resolvedAgentDir && !resolved.startsWith(resolvedAgentDir + path.sep)) {
      throw new Error('Invalid path: outside server');
    }

    // Second layer, same rationale as {@link resolveProjectPath}: the session
    // dir is bind-mounted WRITABLE into the (bwrap-confined) agent's own
    // sandbox, so the agent itself can plant a symlink inside it — the
    // lexical clamp above only catches `..`-escapes, not `ln -s /elsewhere
    // link` followed by `read_file('link/secret')`/`write_file('link/x', …)`.
    // Only check once the session dir actually exists: assertRealpathWithin
    // requires an existing root, and a fresh (not-yet-created) session dir
    // can't contain a planted symlink anyway.
    if (fsSync.existsSync(resolvedAgentDir)) {
      try {
        assertRealpathWithin(resolvedAgentDir, resolved);
      } catch {
        throw new Error('Invalid path: outside server');
      }
    }

    return resolved;
  }

  /**
   * Resolve and validate a path within the project directory.
   *
   * Used by project-file operations (readProjectFile, writeProjectFile, etc.)
   * which are not agent-scoped. The project folder itself is always inside
   * any project's sandbox allowlist by definition (it is the projectFolder),
   * so no additional sandbox check applies here.
   *
   * `root`, when provided, overrides the base directory the path is
   * confined to (Task 19/P1: `ServerToolExecutor` passes the JOB's own
   * worktree/startingFolder here so a project-file tool can't reach a
   * SIBLING project under the shared `dataDir` — see
   * `WorktreeAccessGuard.jobRoot`). When omitted, falls back to the legacy
   * `getProjectPath()` default so every non-tool caller is unaffected.
   */
  private resolveProjectPath(filePath: string, root?: string): string {
    const projectPath = this.getProjectPath(root);
    const resolved = path.resolve(projectPath, filePath);
    const resolvedProjectDir = path.resolve(projectPath);

    if (resolved !== resolvedProjectDir && !resolved.startsWith(resolvedProjectDir + path.sep)) {
      throw new Error('Invalid path: outside project');
    }

    // Second layer: the lexical clamp above only catches `..`-escapes. It
    // can't see that a path component inside the project is a symlink whose
    // REAL target lives outside the project dir — fs.readFile/writeFile
    // follow symlinks, so an untrusted agent could `ln -s /elsewhere link`
    // inside its own project and then read/write `link/secret` to escape
    // to a sibling project. Verify the real (symlink-resolved) location —
    // or its deepest existing ancestor, for not-yet-created files — stays
    // inside the project dir. Re-thrown with the same "outside project"
    // message as the lexical guard above: callers only need to know the
    // path was rejected as escaping the project, not which of the two
    // containment layers caught it.
    try {
      assertRealpathWithin(resolvedProjectDir, resolved);
    } catch {
      throw new Error('Invalid path: outside project');
    }

    return resolved;
  }

  /**
   * Write a file to the agent's server.
   */
  async writeFile(agentId: string, filePath: string, content: string, append?: boolean): Promise<void> {
    await this.ensureSessionDir(agentId);
    const fullPath = this.resolvePath(agentId, filePath);

    // Ensure parent directory exists
    await fs.mkdir(path.dirname(fullPath), { recursive: true });

    // Check-after-open (TOCTOU): resolvePath verified the NAME, but the session
    // dir is agent-writable, so a swapped symlink could redirect this write out
    // of the session dir before the fs op. Open (non-truncating) then re-verify
    // the fd's real path stays inside the session dir; truncate/write after.
    const sessionDir = this.getSessionPath(agentId);
    const flags = append
      ? fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_APPEND
      : fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT;
    const fh = await openVerified(fullPath, flags, sessionDir);
    try {
      if (!append) await fh.truncate(0);
      if (append) await fh.appendFile(content, 'utf-8');
      else await fh.writeFile(content, 'utf-8');
    } finally {
      await fh.close();
    }
  }

  /**
   * Write binary data (base64 encoded) to the agent's server.
   * Returns the absolute path of the written file.
   */
  async writeBinaryFile(agentId: string, filePath: string, base64Content: string): Promise<string> {
    await this.ensureSessionDir(agentId);
    const fullPath = this.resolvePath(agentId, filePath);

    // Ensure parent directory exists
    await fs.mkdir(path.dirname(fullPath), { recursive: true });

    // Decode base64 and write as binary
    const buffer = Buffer.from(base64Content, 'base64');
    await fs.writeFile(fullPath, buffer);

    return fullPath;
  }

  /**
   * Read a file from the agent's server.
   */
  async readFile(agentId: string, filePath: string): Promise<string> {
    const fullPath = this.resolvePath(agentId, filePath);
    // Check-after-open: re-verify the opened inode stays inside the session dir,
    // immune to a symlink swap between the name check and the read.
    const fh = await openVerified(fullPath, 'r', this.getSessionPath(agentId));
    try {
      return await fh.readFile('utf-8');
    } finally {
      await fh.close();
    }
  }

  /**
   * List files in the agent's server.
   */
  async listFiles(agentId: string, subPath?: string): Promise<FileInfo[]> {
    const sessionPath = await this.ensureSessionDir(agentId);
    const targetPath = subPath ? this.resolvePath(agentId, subPath) : sessionPath;

    try {
      const entries = await fs.readdir(targetPath, { withFileTypes: true });
      const files: FileInfo[] = [];

      for (const entry of entries) {
        const filePath = subPath ? path.join(subPath, entry.name) : entry.name;
        const fullPath = path.join(targetPath, entry.name);

        // An entry that is itself a symlink (or sits under one) may resolve
        // outside targetPath. Skip it entirely — readdir's dirent type
        // reflects the symlink, not its target, so listing it would still
        // disclose the target's existence/size via the stat below even
        // without ever reading its content.
        try {
          assertRealpathWithin(targetPath, fullPath);
        } catch {
          continue;
        }

        let size: number | undefined;
        if (!entry.isDirectory()) {
          try {
            const stats = await fs.stat(fullPath);
            size = stats.size;
          } catch {
            // Ignore stat errors
          }
        }

        files.push({
          name: entry.name,
          path: filePath,
          isDirectory: entry.isDirectory(),
          size,
        });
      }

      return files;
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  /**
   * Delete a file from the agent's server.
   */
  async deleteFile(agentId: string, filePath: string): Promise<void> {
    const fullPath = this.resolvePath(agentId, filePath);

    await fs.unlink(fullPath);
  }

  /**
   * Find files by glob pattern.
   *
   * `root`, when provided (project scope only), overrides the base
   * directory searched — see {@link resolveProjectPath} for why.
   */
  async findFiles(
    agentId: string,
    pattern: string | string[],
    scope: 'server' | 'project',
    root?: string,
    deny?: (relPath: string) => boolean,
    /**
     * Extra ignore globs on top of the always-on ones. Search's "files to
     * exclude" — applied while WALKING, so an excluded tree is never stat'd,
     * let alone read.
     */
    excludeGlobs?: string[]
  ): Promise<FileMatch[]> {
    const basePath = scope === 'server'
      ? this.getSessionPath(agentId)
      : (root ?? (this.config.projectDir || this.config.dataDir));

    // Ensure base path exists
    if (!fsSync.existsSync(basePath)) {
      return [];
    }

    try {
      const matches = await glob(pattern, {
        cwd: basePath,
        nodir: true,
        ignore: ['node_modules/**', '.git/**', '*.log', ...(excludeGlobs ?? [])],
      });

      const results: FileMatch[] = [];
      for (const match of matches) {
        // Deny-glob guard (search-oracle fix pass): drop denied entries
        // (e.g. `.env`) BEFORE they are ever `fs.stat`'d — the caller-supplied
        // `deny` predicate (backed by WorktreeAccessGuard.isDenied for
        // untrusted project-scope callers) must run ahead of any disk touch.
        // The previous behavior — stat/read every match, then filter denied
        // entries out of the returned array afterward in ServerToolExecutor —
        // still let a denied file's content/existence perturb the read path
        // (searchFiles' shared regex state, timing) even though it never
        // appeared in the final result. Filtering before the read closes that
        // entirely, not just the visible symptom.
        if (deny?.(match)) continue;
        try {
          const fullPath = path.join(basePath, match);
          // glob's `follow: false` (the default) only stops it from
          // TRAVERSING symlinked directories — a match that is itself a
          // symlinked FILE (or sits under a symlinked dir reached via a
          // non-glob path segment) still resolves through fs.stat/readFile,
          // which follow symlinks. Reject any match whose real location
          // escapes basePath before it's ever read, closing the same
          // symlink-escape as resolveProjectPath. This applies regardless of
          // scope: server-scope basePath is the agent's own session dir, and
          // an agent can plant a symlink there just as easily as in a
          // project dir, so containment must hold for both.
          assertRealpathWithin(basePath, fullPath);
          const stats = await fs.stat(fullPath);
          results.push({
            path: match,
            size: stats.size,
          });
        } catch {
          // Skip files that can't be stat'd (or escape the sandbox via symlink)
        }
      }

      return results;
    } catch {
      return [];
    }
  }

  /**
   * Search for text in files.
   *
   * `options.root`, when provided (project scope only), overrides the base
   * directory searched — see {@link resolveProjectPath} for why.
   */
  async searchFiles(
    agentId: string,
    pattern: string,
    options: {
      glob?: string | string[];
      /** Globs whose files are never read — search's "files to exclude". */
      exclude?: string[];
      scope: 'server' | 'project';
      contextLines?: number;
      root?: string;
      deny?: (relPath: string) => boolean;
      /**
       * Match case exactly. Defaults to FALSE — the historical behaviour of
       * this engine, which every agent-tool caller was written against.
       */
      caseSensitive?: boolean;
      /**
       * Report WHERE on each line the matches are, so a caller can highlight
       * them. Off by default: an agent tool's result is read by a model, and
       * offsets it will never render are noise it pays for by the token.
       */
      ranges?: boolean;
      /** Cap on the ranges recorded for a single line (a minified line can match thousands of times). */
      maxMatchesPerLine?: number;
      /**
       * Cap on the `content` returned per hit. Longer lines come back as a
       * window centred on the first match, with `contentOffset` saying where
       * that window starts.
       */
      maxLineLength?: number;
      /**
       * Budgets. All optional, so the agent-tool callers that predate them are
       * unchanged; the HTTP route passes them because a caller-driven search
       * must not be able to read a whole disk into memory.
       *
       * `maxMatches` also stops the SCAN, not just the response: slicing the
       * results afterwards still paid for reading every file.
       */
      maxMatches?: number;
      /** Skip any single file larger than this (generated bundles, dumps). */
      maxFileBytes?: number;
      /** Stop once this many bytes have been read in total. */
      maxTotalBytes?: number;
      /** Stop once this many milliseconds have elapsed. */
      maxMillis?: number;
    }
  ): Promise<SearchMatch[]> {
    const basePath = options.scope === 'server'
      ? this.getSessionPath(agentId)
      : (options.root ?? (this.config.projectDir || this.config.dataDir));

    // Ensure base path exists
    if (!fsSync.existsSync(basePath)) {
      return [];
    }

    // Find files to search. `deny` is threaded through so a denied file
    // (e.g. `.env`) is dropped from the candidate list before findFiles ever
    // stats it, not just before searchFiles reads it below (belt + braces —
    // see the per-file `deny` re-check right before `fs.readFile`).
    const hasInclude = Array.isArray(options.glob) ? options.glob.length > 0 : !!options.glob;
    const filePattern = hasInclude ? options.glob! : '**/*';
    const files = await this.findFiles(
      agentId,
      filePattern,
      options.scope,
      options.root,
      options.deny,
      options.exclude,
    );

    const contextLines = options.contextLines ?? 2;
    const results: SearchMatch[] = [];
    const startedAt = Date.now();
    let bytesRead = 0;
    // Whether a budget cut the scan short — the caller needs to know its
    // results are partial rather than complete-and-empty.
    let stopped = false;
    // Search-oracle fix (P1): a single `g`-flagged RegExp reused via
    // `.test()` across every line of every file is STATEFUL — `.test()`
    // advances `lastIndex` on a match, so whether line N of file B matches
    // depends on how many matches came before it in file A. Concretely: a
    // denied `.env` is read+searched here (before the caller filters it out
    // of the returned array), so a match inside `.env` perturbs `lastIndex`
    // and can flip whether an unrelated allowed file's matching line is
    // returned — an untrusted agent can use "does probe.txt appear in my
    // results?" as a yes/no oracle for guessed `.env` substrings. `.test()`
    // only needs a per-line boolean here (no `.exec` loop, no need for
    // `lastIndex`), so the `g` flag is pure liability: dropping it makes
    // every `.test()` call search from position 0, independent of any prior
    // file/line. This also fixes a latent correctness bug for ALLOWED files
    // (a match late in one file could suppress a real match early in the
    // next).
    // `g` is required to enumerate every match on a line (search results
    // highlight the matched text, not the whole line), and `g` is exactly what
    // made this engine a cross-file oracle before: a `g`-flagged regex reused
    // across lines carries `lastIndex` from one line into the next, so whether
    // line N of file B matched depended on what matched in file A — including
    // in a denied `.env` that was read but filtered out of the results.
    //
    // The fix is not to drop `g` (that costs the ranges) but to make every
    // line's scan start from a known state: `lastIndex` is reset to 0 before
    // each line below, so no line's result can depend on any other line's.
    const regex = new RegExp(pattern, options.caseSensitive ? 'g' : 'gi');
    const lineOptions = {
      ranges: options.ranges,
      maxMatchesPerLine: options.maxMatchesPerLine,
      maxLineLength: options.maxLineLength,
    };

    for (const file of files) {
      if (options.maxMatches !== undefined && results.length >= options.maxMatches) { stopped = true; break; }
      if (options.maxTotalBytes !== undefined && bytesRead >= options.maxTotalBytes) { stopped = true; break; }
      if (options.maxMillis !== undefined && Date.now() - startedAt > options.maxMillis) { stopped = true; break; }
      // A single generated file can be hundreds of megabytes; reading it to
      // regex-match it is never worth it and can exhaust memory on its own.
      // `file` is a FileMatch (not the FileInfo used by listDirectory, whose
      // `size` is optional) — findFiles stats every entry and drops the ones it
      // cannot stat, so `size` is always a number here and this cap cannot be
      // silently skipped by an absent field.
      if (options.maxFileBytes !== undefined && file.size > options.maxFileBytes) continue;
      // Belt-and-suspenders (search-oracle fix pass): even though findFiles
      // already excludes denied matches via `deny` above, re-check here
      // before the actual `fs.readFile` — the same defense-in-depth posture
      // as the existing `assertRealpathWithin` re-check below, so a denied
      // file's content can never reach the regex (state or otherwise), no
      // matter how the file list was assembled.
      if (options.deny?.(file.path)) continue;
      try {
        const fullPath = path.join(basePath, file.path);
        // Defense in depth: findFiles already drops symlink-escaping matches
        // for both scopes, but re-check immediately before the content read
        // (the actual dangerous fs op) rather than relying solely on the
        // earlier pass.
        assertRealpathWithin(basePath, fullPath);
        const content = await fs.readFile(fullPath, 'utf-8');
        bytesRead += content.length;
        // A PNG read as UTF-8 is a string, and a string can match — which is
        // how an image ends up in text-search results as a row of mojibake.
        // A NUL byte in the head is the same cheap sniff `git` uses.
        if (content.slice(0, BINARY_SNIFF_BYTES).includes('\u0000')) continue;
        const lines = content.split('\n');

        for (let i = 0; i < lines.length; i++) {
          if (options.maxMatches !== undefined && results.length >= options.maxMatches) { stopped = true; break; }
          const hit = matchLine(lines[i], regex, lineOptions);
          if (hit) {
            // Get context
            const context: string[] = [];
            for (let j = Math.max(0, i - contextLines); j <= Math.min(lines.length - 1, i + contextLines); j++) {
              if (j !== i) {
                context.push(clampLine(lines[j], options.maxLineLength));
              }
            }

            results.push({
              file: file.path,
              line: i + 1,
              content: hit.content,
              // Omitted entirely unless asked for, so an agent tool's result
              // keeps the shape it has always had.
              ...(options.ranges ? { ranges: hit.ranges } : {}),
              // Only carried when non-zero: an offset of 0 is the normal case
              // and every consumer would have to ignore it otherwise.
              ...(hit.contentOffset ? { contentOffset: hit.contentOffset } : {}),
              context: context.length > 0 ? context : undefined,
            });
          }
        }
      } catch {
        // Skip files that can't be read
      }
      if (stopped) break;
    }

    // `stopped` rides along on the array so the shape stays SearchMatch[] for
    // every existing caller; the route reads it to report truncation honestly.
    (results as SearchMatch[] & { stopped?: boolean }).stopped = stopped;
    return results;
  }

  // =========================================================================
  // Project File Operations
  // =========================================================================

  /**
   * Get the project directory path.
   *
   * `root`, when provided, overrides the legacy `config.projectDir ||
   * config.dataDir` default — see {@link resolveProjectPath} for why.
   */
  getProjectPath(root?: string): string {
    return root ?? (this.config.projectDir || this.config.dataDir);
  }

  /**
   * Read a file from the project directory.
   */
  async readProjectFile(filePath: string, root?: string, verify?: OpenedPathVerifier): Promise<string> {
    const fullPath = this.resolveProjectPath(filePath, root);
    // Check-after-OPEN closes a TOCTOU: `resolveProjectPath` realpath-checks the
    // NAME, but between that and the read an untrusted agent's PTY can swap
    // `probe` → `ln -s .env probe`, so a name-based read would follow the
    // symlink to the real (unmasked) secret. Open first — pinning the inode —
    // then re-verify the ACTUAL opened file (its /proc/self/fd realpath) before
    // reading. A post-open swap can no longer change what the fd points at.
    const fh = await fs.open(fullPath, 'r');
    try {
      await this.assertOpenedFdAllowed(fh, root, verify);
      return await fh.readFile('utf-8');
    } finally {
      await fh.close();
    }
  }

  /**
   * Re-verify an already-OPEN file handle: resolve the fd's real path (the
   * inode it's actually bound to, immune to a post-open symlink swap) and
   * re-run containment + the caller's deny check on THAT path. Best-effort on
   * the fd realpath — `/proc/self/fd` is Linux-only; off Linux we fall back to
   * the pre-open checks in `resolveProjectPath` (the confined runtime is Linux).
   */
  private async assertOpenedFdAllowed(
    fh: fs.FileHandle,
    root: string | undefined,
    verify?: OpenedPathVerifier,
  ): Promise<void> {
    let real: string;
    try {
      real = await fs.realpath(`/proc/self/fd/${fh.fd}`);
    } catch {
      return; // no procfs (non-Linux) — pre-open checks stand
    }
    // Canonical-vs-canonical: realpath the root too, else a root reached through
    // a symlinked component never prefix-matches the canonical fd realpath and
    // falsely denies.
    let projectDir: string;
    try {
      projectDir = await fs.realpath(this.getProjectPath(root));
    } catch {
      projectDir = path.resolve(this.getProjectPath(root));
    }
    if (real !== projectDir && !real.startsWith(projectDir + path.sep)) {
      throw new Error('Invalid path: outside project');
    }
    verify?.(real);
  }

  /**
   * List files in the project directory.
   */
  async listProjectFiles(subPath?: string, root?: string): Promise<FileInfo[]> {
    const projectPath = this.getProjectPath(root);
    const targetPath = subPath ? this.resolveProjectPath(subPath, root) : projectPath;

    try {
      await fs.mkdir(projectPath, { recursive: true });

      const entries = await fs.readdir(targetPath, { withFileTypes: true });
      const files: FileInfo[] = [];

      for (const entry of entries) {
        const filePath = subPath ? path.join(subPath, entry.name) : entry.name;
        const fullPath = path.join(targetPath, entry.name);

        // An entry that is itself a symlink (or sits under one) may resolve
        // outside targetPath. Skip it entirely — readdir's dirent type
        // reflects the symlink, not its target, so listing it would still
        // disclose the target's existence/size via the stat below even
        // without ever reading its content. Mirrors the listFiles filter.
        try {
          assertRealpathWithin(targetPath, fullPath);
        } catch {
          continue;
        }

        let size: number | undefined;
        if (!entry.isDirectory()) {
          try {
            const stats = await fs.stat(fullPath);
            size = stats.size;
          } catch {
            // Ignore stat errors
          }
        }

        files.push({
          name: entry.name,
          path: filePath,
          isDirectory: entry.isDirectory(),
          size,
        });
      }

      return files;
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        return [];
      }
      throw err;
    }
  }

  /**
   * Write a file to the project directory.
   */
  async writeProjectFile(filePath: string, content: string, root?: string, verify?: OpenedPathVerifier): Promise<void> {
    const fullPath = this.resolveProjectPath(filePath, root);

    // Ensure parent directory exists
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    // Open O_RDWR|O_CREAT — NOT `w` (which truncates on open, clobbering a
    // swapped symlink target BEFORE we can re-check it). Verify the opened
    // inode first (see readProjectFile / assertOpenedFdAllowed — closes the
    // TOCTOU that could redirect a write onto `.git/config` etc.), then
    // truncate + write only once it's confirmed allowed.
    const fh = await fs.open(fullPath, fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT, 0o644);
    try {
      await this.assertOpenedFdAllowed(fh, root, verify);
      await fh.truncate(0);
      await fh.writeFile(content, 'utf-8');
    } finally {
      await fh.close();
    }
  }

  /**
   * Append content to a file in the project directory.
   */
  async appendToProjectFile(filePath: string, content: string, root?: string, verify?: OpenedPathVerifier): Promise<void> {
    const fullPath = this.resolveProjectPath(filePath, root);

    // Ensure parent directory exists
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    const fh = await fs.open(fullPath, fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_APPEND, 0o644);
    try {
      await this.assertOpenedFdAllowed(fh, root, verify);
      await fh.appendFile(content, 'utf-8');
    } finally {
      await fh.close();
    }
  }

  // =========================================================================
  // Chat Attachment Operations
  // =========================================================================

  /**
   * Save a chat attachment (image) to disk.
   * Returns the relative ref path for storing in DB.
   */
  async saveChatAttachment(messageId: string, filename: string, buffer: Buffer): Promise<string> {
    const dir = path.join(this.config.dataDir, 'chat-attachments', messageId);
    await fs.mkdir(dir, { recursive: true });
    const fullPath = path.join(dir, filename);
    await fs.writeFile(fullPath, buffer);
    return `chat-attachments/${messageId}/${filename}`;
  }

  /**
   * Read a chat attachment from disk.
   */
  async readChatAttachment(ref: string): Promise<Buffer | null> {
    const fullPath = path.join(this.config.dataDir, ref);
    try {
      return await fs.readFile(fullPath);
    } catch {
      return null;
    }
  }

  // =========================================================================
  // Agent Todo Operations
  // =========================================================================

  /**
   * Get the path to an agent's todo file.
   */
  private getTodoPath(agentId: string): string {
    // Routed through resolvePath (not a bare path.join) so a planted symlink
    // AT todo.md — pointing outside the session dir, or dangling — is
    // rejected by the realpath containment there instead of being followed.
    return this.resolvePath(agentId, 'todo.md');
  }

  /**
   * Read an agent's todo file.
   */
  async readAgentTodo(agentId: string): Promise<string | null> {
    try {
      // getTodoPath is included in the try: it now throws when todo.md is a
      // symlink escaping the session dir, and callers throughout the agent
      // loop (ToolLoopRunner, agentLoopFactory, AgentSummaryService, …) await
      // this unguarded expecting a nullable result, not an exception.
      const todoPath = this.getTodoPath(agentId);
      return await fs.readFile(todoPath, 'utf-8');
    } catch {
      return null;
    }
  }

  /**
   * Write an agent's entire todo file.
   */
  async writeAgentTodo(agentId: string, content: string): Promise<void> {
    await this.ensureSessionDir(agentId);
    const todoPath = this.getTodoPath(agentId);
    await fs.writeFile(todoPath, content, 'utf-8');
  }

  /**
   * Append a task to an agent's todo file under ## Current.
   */
  async appendToAgentTodo(agentId: string, task: string): Promise<void> {
    await this.ensureSessionDir(agentId);
    const todoPath = this.getTodoPath(agentId);

    let content = '';
    try {
      content = await fs.readFile(todoPath, 'utf-8');
    } catch {
      // File doesn't exist, create with default structure
      content = `# Tasks\n\n## Current\n(no tasks yet)\n\n## Done\n(no completed tasks)\n`;
    }

    // Replace "(no tasks yet)" placeholder if present
    if (content.includes('(no tasks yet)')) {
      content = content.replace('(no tasks yet)', `- [ ] ${task}`);
    } else {
      // Insert after "## Current" line
      const currentIdx = content.indexOf('## Current');
      if (currentIdx !== -1) {
        const insertAt = content.indexOf('\n', currentIdx) + 1;
        content = content.slice(0, insertAt) + `- [ ] ${task}\n` + content.slice(insertAt);
      } else {
        content += `\n- [ ] ${task}\n`;
      }
    }

    await fs.writeFile(todoPath, content, 'utf-8');
  }

  /**
   * Count incomplete tasks in an agent's todo.
   */
  async countAgentTodos(agentId: string): Promise<number> {
    const content = await this.readAgentTodo(agentId);
    if (!content) return 0;
    const matches = content.match(/- \[ \]/g);
    return matches ? matches.length : 0;
  }

  // =========================================================================
  // Agent Context (Memory) Operations
  // =========================================================================

  /**
   * Get the path to an agent's context file.
   */
  private getContextPath(agentId: string): string {
    // Routed through resolvePath — see {@link getTodoPath} for why a bare
    // path.join isn't enough (a planted symlink at context.md would be
    // followed instead of rejected).
    return this.resolvePath(agentId, 'context.md');
  }

  /**
   * Append to an agent's context file.
   */
  async appendToAgentContext(
    agentId: string,
    section: 'corrections' | 'procedures' | 'facts',
    content: string,
    critical?: boolean
  ): Promise<void> {
    const contextPath = this.getContextPath(agentId);
    await this.ensureSessionDir(agentId);

    // Read existing content
    let existing = '';
    try {
      existing = await fs.readFile(contextPath, 'utf-8');
    } catch {
      // File doesn't exist yet
    }

    // Generic section parser: preserves ALL ## sections, not just the 3 known ones.
    // This prevents data destruction when context.md has been written by compression
    // (which uses Purpose/Key Information/Completed Work/etc. sections).
    const lines = existing.split('\n');
    let preamble: string[] = [];
    const sections: { heading: string; lines: string[] }[] = [];
    let currentIdx = -1;

    for (const line of lines) {
      if (line.startsWith('## ')) {
        sections.push({ heading: line, lines: [] });
        currentIdx = sections.length - 1;
      } else if (currentIdx === -1) {
        preamble.push(line);
      } else {
        sections[currentIdx].lines.push(line);
      }
    }

    // Map section parameter to heading text (case-insensitive lookup)
    const sectionHeadingMap: Record<string, string> = {
      corrections: 'Corrections',
      procedures: 'Procedures',
      facts: 'Facts',
    };
    const targetHeading = sectionHeadingMap[section] || section;

    // Find matching section (case-insensitive)
    let targetSection = sections.find(
      s => s.heading.replace(/^##\s+/, '').trim().toLowerCase() === targetHeading.toLowerCase()
    );

    // Create section if it doesn't exist
    if (!targetSection) {
      targetSection = { heading: `## ${targetHeading}`, lines: [] };
      sections.push(targetSection);
    }

    // Add new content
    const prefix = critical ? '[CRITICAL] ' : '';
    targetSection.lines.push(`- ${prefix}${content}`);

    // Serialize back: preamble + all sections in original order
    const outputParts: string[] = [];

    // Preamble (everything before first ## heading)
    const preambleText = preamble.join('\n').trimEnd();
    if (preambleText) {
      outputParts.push(preambleText);
    } else if (sections.length > 0 && !preambleText) {
      // No preamble existed - add default header
      outputParts.push('# Agent Context');
    }

    for (const sec of sections) {
      outputParts.push('');
      outputParts.push(sec.heading);
      outputParts.push(sec.lines.join('\n'));
    }

    const output = outputParts.join('\n') + '\n';
    await fs.writeFile(contextPath, output, 'utf-8');
  }

  /**
   * Remove content from an agent's context file.
   */
  async removeFromAgentContext(agentId: string, content: string): Promise<boolean> {
    const contextPath = this.getContextPath(agentId);

    try {
      const existing = await fs.readFile(contextPath, 'utf-8');
      const lines = existing.split('\n');
      const filtered = lines.filter(line => !line.toLowerCase().includes(content.toLowerCase()));

      if (filtered.length === lines.length) {
        return false; // Nothing removed
      }

      await fs.writeFile(contextPath, filtered.join('\n'), 'utf-8');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read an agent's context file.
   */
  async readAgentContext(agentId: string): Promise<string | null> {
    try {
      // See readAgentTodo: getContextPath is inside the try for the same
      // reason — it now throws on a symlink-escaping context.md, and callers
      // await this unguarded expecting null, not an exception.
      const contextPath = this.getContextPath(agentId);
      return await fs.readFile(contextPath, 'utf-8');
    } catch {
      return null;
    }
  }
}
