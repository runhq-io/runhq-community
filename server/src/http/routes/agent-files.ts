/**
 * Agent file operations (list, read, raw, write, delete, rename, mkdir)
 * and general file operations (files/list, files/read, files/write).
 */
import { Hono, type Context } from 'hono';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'node:crypto';
import archiver from 'archiver';
import { PassThrough, Readable, pipeline } from 'stream';
import { contentDispositionAttachment } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import type { FileService, SearchMatch } from '../../services/FileService.js';
import { canonicalPath, createPathAuthority, type PathAccess, type PathReach, type PathRefusal, type PathView } from '../../services/files/PathAuthority.js';
import { getProjectBaseDir } from '../../config/paths.js';

// MIME types for inline media preview (image, audio, video).
// Used by the raw file endpoints which serve binary content with a proper
// Content-Type so browsers can render <img>/<audio>/<video> tags directly.
const MEDIA_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
  '.mp4': 'video/mp4',
};

/** Per-file cap: a generated bundle is never worth reading to grep it. */
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
/** Total bytes one search may read. */
const MAX_SEARCH_TOTAL_BYTES = 64 * 1024 * 1024;
/**
 * Wall-clock budget for one search. Also the only backstop against a
 * catastrophic `regex=1` pattern: JavaScript has no regex timeout, so a
 * pathological pattern on one long line can still block until that line is
 * done — this bounds everything after it.
 */
const MAX_SEARCH_MILLIS = 10_000;
/**
 * Longest matched line returned per hit. A search result is one row in a
 * sidebar; a minified bundle's single 2MB line would be the whole response and
 * still show ~60 characters. Longer lines come back as a window around the
 * first match (`contentOffset` says where the window starts).
 */
const MAX_SEARCH_LINE_LENGTH = 400;
/** Highlight ranges recorded for one line — bounds a pathological line's payload. */
const MAX_MATCHES_PER_LINE = 100;

/** A search query that is not a usable pattern (an invalid regex). A 400, never a 500. */
export class SearchPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchPatternError';
  }
}

export interface ProjectSearchOptions {
  query: string;
  /** Treat `query` as a regular expression; otherwise it is matched literally. */
  regex?: boolean;
  /** Whole-word: wraps the WHOLE pattern, not each alternative. */
  word?: boolean;
  caseSensitive?: boolean;
  /** Include globs (already expanded — see `parseGlobList`); empty means everything. */
  glob?: string[];
  exclude?: string[];
  /** Match cap; also stops the SCAN, not just the response. Clamped to [1, 1000]. */
  limit?: number;
  /** Record highlight ranges per line (the sidebar draws them; a model does not need them). */
  ranges?: boolean;
  /**
   * Whether the asker may read the file at this absolute path (services/files/PathAuthority.ts): a private job's
   * worktree inside the folder, a link to the server's own files, are never read. Required: every search is
   * somebody's.
   */
  mayRead: (absPath: string) => boolean;
}

/**
 * One search of a project folder — the `/files/search` route's exact
 * semantics, shared with the assistant's `search_code` so both draw the same
 * budgets (bytes, wall clock, matches) and the same pattern rules. `root` is
 * the project's folder; callers derive it from the project, never from input.
 */
export async function searchProjectFolder(
  fileService: FileService,
  root: string,
  opts: ProjectSearchOptions,
): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
  let pattern: string;
  if (opts.regex) {
    try {
      new RegExp(opts.query);
      pattern = opts.query;
    } catch (err) {
      throw new SearchPatternError(`Invalid regular expression: ${(err as Error).message}`);
    }
  } else {
    pattern = opts.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  // Whole-word wraps the WHOLE pattern, not each alternative: `\bfoo|bar\b`
  // would mean "word-start foo, or bar at word-end", which is not what any
  // search box means by it.
  if (opts.word) pattern = `\\b(?:${pattern})\\b`;

  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  // An include that expanded to nothing (only `..`, or blanks) must search
  // everything rather than silently search nothing.
  const globArg = opts.glob?.length ? opts.glob : undefined;
  const all = await fileService.searchFiles('', pattern, {
    scope: 'project',
    root,
    glob: globArg,
    exclude: opts.exclude?.length ? opts.exclude : undefined,
    caseSensitive: opts.caseSensitive === true,
    contextLines: 0,
    ranges: opts.ranges === true,
    maxLineLength: MAX_SEARCH_LINE_LENGTH,
    maxMatchesPerLine: MAX_MATCHES_PER_LINE,
    // Budgets, so one request cannot read a disk into memory or hold the
    // event loop. `maxMatches` stops the SCAN, not just the response.
    maxMatches: limit,
    maxFileBytes: MAX_SEARCH_FILE_BYTES,
    maxTotalBytes: MAX_SEARCH_TOTAL_BYTES,
    maxMillis: MAX_SEARCH_MILLIS,
    deny: (rel) => !opts.mayRead(path.join(root, rel)),
  });
  const stopped = !!(all as typeof all & { stopped?: boolean }).stopped;
  // No `total`: the scan STOPS at the cap, so a total would only ever report
  // the cap back and read as though that were the whole answer.
  return { matches: all.slice(0, limit), truncated: stopped || all.length > limit };
}

/**
 * Expand one include/exclude glob the way a search box is expected to behave.
 *
 * Typed patterns are not `glob` patterns: `*.ts` in VS Code's "files to
 * include" means "every .ts file anywhere", but to `glob` it means "every .ts
 * file in the root directory" — which is why a search narrowed to `*.ts` here
 * used to return nothing at all. The rules, matching VS Code:
 *
 *  - no `/` at all → anywhere in the tree (`*.ts` → `**\/*.ts`)
 *  - a bare name that could be a folder → also everything under it
 *    (`src` → `**\/src` and `**\/src/**`)
 *  - a trailing `/` means a folder (`dist/` → `dist/**`)
 *  - a leading `/` or `./` is root-relative, not literal
 *
 * `..` is dropped rather than rewritten: `glob` resolves it against the search
 * root, so it is the one input that could name a file outside the project.
 * (Nothing outside could be read even so — every match is realpath-checked
 * against the root before it is opened — but a pattern that cannot escape is
 * better than one that is caught escaping.)
 */
export function expandSearchGlob(raw: string): string[] {
  let p = raw.trim().replace(/^\.\//, '').replace(/^\/+/, '');
  if (!p || p.split('/').includes('..')) return [];
  if (p.endsWith('/')) p = `${p}**`;
  if (!p.includes('/')) {
    const anywhere = `**/${p}`;
    // A name with no glob syntax could equally be a file or a folder, and the
    // person typing it knows which — so match both rather than guess.
    return /[*?[\]{}]/.test(p) ? [anywhere] : [anywhere, `${anywhere}/**`];
  }
  return [p];
}

/** Comma-separated globs, as both of the search box's filter fields accept. */
export function parseGlobList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(',').flatMap((part) => expandSearchGlob(part));
}

/**
 * The largest file the editor will read, and therefore the largest one it can
 * hold a hash of. Shared by `/files/read` and the write-time hash below so the
 * two cannot drift: a file the reader refuses must never become something the
 * writer will sit and hash.
 */
const MAX_EDITABLE_FILE_BYTES = 1024 * 1024;

/**
 * Content hash used for the editor's optimistic-concurrency check. Hashing the
 * BYTES (not a decoded string) so a binary or invalid-UTF-8 file compares
 * exactly.
 *
 * ASYNC and size-capped, both deliberately. This runs inside a write request on
 * a single-threaded server that is also carrying SSE keepalives, terminal
 * output and every other API call for this workspace; a synchronous read would
 * stall all of them for its duration. And nothing bounded the file being read:
 * a caller could write a gigabyte without `expectedHash` and then hash it by
 * sending one.
 *
 * Returns null when the file is larger than the editor can have read. That is
 * not "unknown, proceed" — the caller's expectation provably cannot describe
 * this file, so the write is refused rather than allowed through.
 */
async function hashFileContent(absPath: string): Promise<string | null> {
  const stats = await fs.promises.stat(absPath);
  if (stats.size > MAX_EDITABLE_FILE_BYTES) return null;
  return createHash('sha256').update(await fs.promises.readFile(absPath)).digest('hex');
}

/** The largest media file `raw` serves. */
const MAX_RAW_BYTES = 10 * 1024 * 1024;

/**
 * Open a file already authorized by name, re-authorized by what was actually opened (PathView.checkOpened): a link
 * swapped in between cannot redirect the read (O_NOFOLLOW), nor a fifo hang it (O_NONBLOCK). The refusal when the
 * opened file is not the caller's. On success the caller owns `fd` and must close it.
 */
function openAuthorized(view: PathView, real: string): { fd: number; size: number } | { refusal: PathRefusal } {
  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let kept = false;
  try {
    const refusal = view.checkOpened(fd, 'read');
    if (refusal) return { refusal };
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { refusal: { status: 403, code: 'not_a_file', error: 'Only files and folders can be opened here.' } };
    kept = true;
    return { fd, size: st.size };
  } finally {
    if (!kept) fs.closeSync(fd);
  }
}

/** Read a whole file already authorized by name (openAuthorized) — for the endpoints that answer with its content. */
function readAuthorized(view: PathView, real: string, maxBytes: number): { bytes: Buffer<ArrayBuffer> } | { refusal: PathRefusal } | { tooLarge: true } {
  const opened = openAuthorized(view, real);
  if ('refusal' in opened) return opened;
  try {
    if (opened.size > maxBytes) return { tooLarge: true };
    return { bytes: fs.readFileSync(opened.fd) as Buffer<ArrayBuffer> };
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * The bytes of an opened file, read from disk as the client takes them: a download of any size holds one chunk in
 * memory, never the file. Exactly `size` bytes (the size at open — what Content-Length promised), so a file still
 * being written cannot overrun the header. The descriptor closes when the stream ends or the client goes away.
 */
function fileByteStream(fd: number, size: number): fs.ReadStream {
  return fs.createReadStream('', { fd, start: 0, end: Math.max(size - 1, 0), autoClose: true });
}

/**
 * Stream a file already authorized by name as an attachment. No size limit: nothing is buffered.
 */
function downloadResponse(view: PathView, real: string): Response | { refusal: PathRefusal } {
  const opened = openAuthorized(view, real);
  if ('refusal' in opened) return opened;
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': contentDispositionAttachment(path.basename(real)),
    'Content-Length': String(opened.size),
  };
  if (opened.size === 0) {
    fs.closeSync(opened.fd);
    return new Response(null, { headers });
  }
  return new Response(Readable.toWeb(fileByteStream(opened.fd, opened.size)) as ReadableStream<Uint8Array>, { headers });
}

/**
 * Write a file already authorized by name, never through a link (O_NOFOLLOW) nor into a fifo (O_NONBLOCK), and
 * re-authorized by what was opened; a file this call created and then may not keep is removed again.
 */
function writeAuthorized(view: PathView, real: string, bytes: Buffer): PathRefusal | null {
  const existed = fs.existsSync(real);
  const fd = fs.openSync(real, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o644);
  try {
    const refusal = view.checkOpened(fd, 'write');
    if (refusal) {
      if (!existed) fs.rmSync(real, { force: true });
      return refusal;
    }
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, bytes, 0, bytes.length, 0);
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The files a zip of `targets` (already authorized as trees) holds: every entry is checked as it is reached, and a
 * symbolic link is followed only to a file the caller may read (never to a directory: no cycles, no escape). A file
 * inside that is not theirs is left out, as if it were not there.
 */
function zipEntries(view: PathView, targets: { real: string; name: string }[]): { real: string; name: string }[] {
  const entries: { real: string; name: string }[] = [];
  const walk = (dir: string, name: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const entryName = `${name}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        const target = canonicalPath(full);
        if (view.check(target, 'read')) continue;
        if (fs.statSync(target, { throwIfNoEntry: false })?.isFile()) entries.push({ real: target, name: entryName });
        continue;
      }
      if (view.check(full, 'read')) continue;
      if (entry.isDirectory()) walk(full, entryName);
      else if (entry.isFile()) entries.push({ real: full, name: entryName });
    }
  };
  for (const target of targets) {
    if (fs.statSync(target.real).isDirectory()) walk(target.real, target.name);
    else entries.push(target);
  }
  return entries;
}

/**
 * Zip `entries` (zipEntries) as a stream: the archive is written while the client downloads it, one file open at a
 * time, each re-authorized by what was opened (openAuthorized) — so a zip of any size holds a chunk in memory, not
 * the archive. A file that vanished or was swapped for one that is not the caller's since the walk is left out.
 * The client going away stops the archive and closes the open file.
 */
function zipStream(view: PathView, entries: { real: string; name: string }[]): ReadableStream<Uint8Array> {
  const archive = archiver('zip', { zlib: { level: 5 } });
  const out = new PassThrough();
  let current: fs.ReadStream | null = null;
  let gone = false;
  pipeline(archive, out, () => {
    gone = true;
    current?.destroy();
  });
  /** Resolves when archiver has written the entry just appended; false when the download ended first. */
  const written = () =>
    new Promise<boolean>((resolve, reject) => {
      const done = (ok: boolean) => () => {
        archive.off('entry', onEntry);
        out.off('close', onClose);
        archive.off('error', onError);
        resolve(ok);
      };
      const onEntry = done(true);
      const onClose = done(false);
      const onError = (err: Error) => {
        done(false)();
        reject(err);
      };
      archive.once('entry', onEntry);
      out.once('close', onClose);
      archive.once('error', onError);
    });
  void (async () => {
    for (const entry of entries) {
      if (gone) return;
      let opened: ReturnType<typeof openAuthorized>;
      try {
        opened = openAuthorized(view, entry.real);
      } catch {
        continue; // gone since the walk
      }
      if ('refusal' in opened) continue;
      const wait = written();
      if (opened.size === 0) {
        fs.closeSync(opened.fd);
        archive.append(Buffer.alloc(0), { name: entry.name });
      } else {
        current = fileByteStream(opened.fd, opened.size);
        archive.append(current, { name: entry.name });
      }
      if (!(await wait)) return;
      current = null;
    }
    if (!gone) await archive.finalize();
  })().catch((err) => {
    current?.destroy();
    archive.destroy(err instanceof Error ? err : new Error(String(err)));
  });
  return Readable.toWeb(out) as ReadableStream<Uint8Array>;
}

/** A zip of `targets` as an attachment, streamed (zipStream). No size limit. */
function zipResponse(view: PathView, targets: { real: string; name: string }[]): Response {
  return new Response(zipStream(view, zipEntries(view, targets)), {
    headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="files.zip"' },
  });
}

export function createAgentFileRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, fileService, projectService } = deps;
  const { requireAgentPermission, requireServerPermission } = createPermissionHelpers(config, roleService);

  /**
   * Where members may go on this machine (services/files/PathAuthority.ts): every route below asks it about the REAL
   * path it is about to open, and opens that real path.
   */
  const authority = deps.pathAuthority ?? createPathAuthority({
    dataDir: config.dataDir,
    databasePath: config.databasePath,
    homeDir: os.homedir(),
    projectBaseDir: getProjectBaseDir,
    projectFolders: () => projectService?.list(config.serverId).map((p) => p.startingFolder) ?? [],
    worktreeRoot: () => deps.worktreeManager?.worktreeRootDir() ?? path.join(os.homedir(), 'worktrees'),
    jobWorktrees: () => deps.jobService?.listActive(config.serverId).map((j) => j.gitWorktreePath) ?? [],
    privateJobs: () => (deps.jobPrivacy?.privateJobIds() ?? []).map((jobId) => {
      const job = deps.jobService?.get(jobId);
      return { jobId, channelId: job?.channelId ?? null, worktreePath: job?.gitWorktreePath ?? null };
    }),
    privacy: deps.jobPrivacy ?? { canSee: () => true, canAct: () => true },
  });
  /**
   * The whole machine is the owner's and administrators' (they run the workspace); every other member reaches the
   * team's work (services/files/PathAuthority.ts, PathReach).
   */
  const reachOf = (c: Context<{ Variables: Variables }>): PathReach =>
    requireServerPermission(c, 'administrator') === null ? 'machine' : 'work';
  const viewOf = (c: Context<{ Variables: Variables }>): PathView => authority.for(c.get('userId'), reachOf(c));
  const refuse = (c: Context<{ Variables: Variables }>, refusal: PathRefusal) =>
    c.json({ success: false, error: refusal.error, code: refusal.code }, refusal.status);

  const sessionsDir = path.resolve(config.dataDir, 'sessions');
  /**
   * An agent's session directory, or null for an id that is not one name inside `<dataDir>/sessions` (`..`, a
   * path): the id comes from the URL.
   */
  const agentDir = (agentId: string): string | null => {
    const dir = path.resolve(sessionsDir, agentId);
    return path.dirname(dir) === sessionsDir && path.basename(dir) === agentId ? dir : null;
  };
  /** `sub` inside the agent's directory (lexically; the authority judges where it really leads), or null. */
  const insideAgent = (agentDirPath: string, sub: string): string | null => {
    const target = path.resolve(agentDirPath, sub);
    return target === agentDirPath || target.startsWith(agentDirPath + path.sep) ? target : null;
  };

  const api = new Hono<{ Variables: Variables }>();

  // =========================================================================
  // Agent Files (Server)
  // =========================================================================

  // Get agent server path
  api.get('/agents/:id/server', (c) => {
    const agentId = c.req.param('id');
    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    const dir = agentDir(agentId);
    if (!dir) return c.json({ success: false, error: 'Invalid agent' }, 400);
    // Don't require agent to exist - server can be created on demand
    return c.json({ success: true, path: dir });
  });

  /**
   * The agent route's target, authorized: the agent may be talked to, the path stays in its directory, and the real
   * path is the caller's to reach. A Response when it is not.
   */
  const agentTarget = (c: Context<{ Variables: Variables }>, sub: string, access: PathAccess, tree = false): { dir: string; target: string; view: PathView } | Response => {
    const agentId = c.req.param('id')!;
    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    const dir = agentDir(agentId);
    const target = dir ? insideAgent(dir, sub) : null;
    if (!dir || !target) return c.json({ success: false, error: 'Invalid path' }, 400);
    const view = viewOf(c);
    const refusal = tree ? view.checkTree(target, access) : view.check(target, access);
    if (refusal) return refuse(c, refusal);
    return { dir, target: canonicalPath(target), view };
  };

  // List files in agent server
  api.get('/agents/:id/files', (c) => {
    const subPath = c.req.query('path') || '';
    const t = agentTarget(c, subPath, 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.dir)) fs.mkdirSync(t.dir, { recursive: true });
      if (!fs.existsSync(t.target)) return c.json({ success: true, data: [] });
      const entries = fs.readdirSync(t.target, { withFileTypes: true });
      const files = entries.map((entry) => {
        const filePath = path.join(subPath, entry.name);
        const stats = fs.lstatSync(path.join(t.target, entry.name));
        return {
          name: entry.name,
          path: filePath,
          isDirectory: entry.isDirectory(),
          size: entry.isDirectory() ? undefined : stats.size,
          createdAt: stats.birthtime.getTime(),
          updatedAt: stats.mtime.getTime(),
        };
      });
      return c.json({ success: true, data: files });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Read file from agent server
  api.get('/agents/:id/files/read', (c) => {
    const filePath = c.req.query('path');
    if (!filePath) return c.json({ success: false, error: 'Path is required' }, 400);
    const t = agentTarget(c, filePath, 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.target)) return c.json({ success: false, error: 'File not found' }, 404);
      if (fs.statSync(t.target).isDirectory()) return c.json({ success: false, error: 'Cannot read directory' }, 400);
      const read = readAuthorized(t.view, t.target, 1024 * 1024);
      if ('refusal' in read) return refuse(c, read.refusal);
      if ('tooLarge' in read) return c.json({ success: false, error: 'File too large' }, 400);
      return c.json({ success: true, content: read.bytes.toString('utf-8') });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Serve raw binary file from agent server (for images, audio, etc.)
  api.get('/agents/:id/files/raw', (c) => {
    const filePath = c.req.query('path');
    if (!filePath) return c.json({ success: false, error: 'Path is required' }, 400);
    const t = agentTarget(c, filePath, 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.target)) return c.json({ success: false, error: 'File not found' }, 404);
      if (fs.statSync(t.target).isDirectory()) return c.json({ success: false, error: 'Cannot read directory' }, 400);
      const read = readAuthorized(t.view, t.target, MAX_RAW_BYTES);
      if ('refusal' in read) return refuse(c, read.refusal);
      if ('tooLarge' in read) return c.json({ success: false, error: 'File too large' }, 400);
      const contentType = MEDIA_MIME_TYPES[path.extname(t.target).toLowerCase()] || 'application/octet-stream';
      return new Response(read.bytes, {
        headers: { 'Content-Type': contentType, 'Content-Length': String(read.bytes.length), 'Cache-Control': 'private, max-age=3600' },
      });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Download single file from agent server (with Content-Disposition: attachment)
  api.get('/agents/:id/files/download', (c) => {
    const filePath = c.req.query('path');
    if (!filePath) return c.json({ success: false, error: 'Path is required' }, 400);
    const t = agentTarget(c, filePath, 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.target)) return c.json({ success: false, error: 'File not found' }, 404);
      if (fs.statSync(t.target).isDirectory()) {
        return c.json({ success: false, error: 'Cannot download directory directly, use zip endpoint' }, 400);
      }
      const download = downloadResponse(t.view, t.target);
      return download instanceof Response ? download : refuse(c, download.refusal);
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Download multiple files as zip archive from agent server
  api.post('/agents/:id/files/download-zip', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { paths } = body as { paths: string[] };
    if (!paths || !Array.isArray(paths) || paths.length === 0) {
      return c.json({ success: false, error: 'paths array is required' }, 400);
    }
    const targets: { real: string; name: string }[] = [];
    let view: PathView | null = null;
    for (const filePath of paths) {
      if (typeof filePath !== 'string') return c.json({ success: false, error: 'Invalid path' }, 400);
      const t = agentTarget(c, filePath, 'read', true);
      if (t instanceof Response) return t;
      if (!fs.existsSync(t.target)) return c.json({ success: false, error: `File not found: ${filePath}` }, 404);
      view = t.view;
      targets.push({ real: t.target, name: path.basename(filePath) });
    }
    try {
      return zipResponse(view!, targets);
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Write file to agent server
  api.post('/agents/:id/files/write', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { path: filePath, content, encoding } = body;
    if (!filePath) return c.json({ success: false, error: 'Path is required' }, 400);
    if (content === undefined) return c.json({ success: false, error: 'Content is required' }, 400);
    const t = agentTarget(c, filePath, 'write');
    if (t instanceof Response) return t;
    try {
      fs.mkdirSync(path.dirname(t.target), { recursive: true });
      const refusal = writeAuthorized(t.view, t.target, encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf-8'));
      if (refusal) return refuse(c, refusal);
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Delete file or folder from agent server
  api.delete('/agents/:id/files', async (c) => {
    const filePath = c.req.query('path');
    if (!filePath) return c.json({ success: false, error: 'Path is required' }, 400);
    const t = agentTarget(c, filePath, 'write', true);
    if (t instanceof Response) return t;
    if (t.target === canonicalPath(t.dir)) return c.json({ success: false, error: 'Cannot delete server root' }, 400);
    try {
      if (!fs.existsSync(t.target)) return c.json({ success: false, error: 'File not found' }, 404);
      fs.rmSync(t.target, { recursive: true });
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Rename file or folder in agent server
  api.post('/agents/:id/files/rename', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { oldPath, newPath } = body;
    if (!oldPath || !newPath) return c.json({ success: false, error: 'oldPath and newPath are required' }, 400);
    const from = agentTarget(c, oldPath, 'write', true);
    if (from instanceof Response) return from;
    const to = agentTarget(c, newPath, 'write', true);
    if (to instanceof Response) return to;
    try {
      if (!fs.existsSync(from.target)) return c.json({ success: false, error: 'File not found' }, 404);
      fs.mkdirSync(path.dirname(to.target), { recursive: true });
      fs.renameSync(from.target, to.target);
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Create folder in agent server
  api.post('/agents/:id/files/mkdir', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { path: folderPath } = body;
    if (!folderPath) return c.json({ success: false, error: 'Path is required' }, 400);
    const t = agentTarget(c, folderPath, 'write');
    if (t instanceof Response) return t;
    try {
      if (fs.existsSync(t.target)) return c.json({ success: false, error: 'Path already exists' }, 400);
      fs.mkdirSync(t.target, { recursive: true });
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // =========================================================================
  // General File Operations (manage_agent — the team's work for members, the machine for administrators: PathAuthority)
  // =========================================================================

  /**
   * A `/files/*` path, authorized: the caller holds manage_agent and may `access` the real path. Returns the REAL
   * path (every link resolved) — the one the route then opens — or a Response.
   */
  const fileTarget = (c: Context<{ Variables: Variables }>, raw: unknown, access: PathAccess, tree = false): { real: string; view: PathView } | Response => {
    const denied = requireServerPermission(c, 'manage_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    if (typeof raw !== 'string' || !raw) return c.json({ success: false, error: 'Path is required' }, 400);
    const view = viewOf(c);
    const refusal = tree ? view.checkTree(raw, access) : view.check(raw, access);
    if (refusal) return refuse(c, refusal);
    return { real: canonicalPath(raw), view };
  };

  // List files at any directory path on the server
  api.get('/files/list', (c) => {
    const dirPath = c.req.query('path') || '/';
    const t = fileTarget(c, dirPath, 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.real)) return c.json({ success: false, error: 'Directory not found' }, 404);
      if (!fs.statSync(t.real).isDirectory()) return c.json({ success: false, error: 'Path is not a directory' }, 400);
      // A member's listing of a folder above the work shows only the way down to it (PathView.shows).
      const entries = fs.readdirSync(t.real, { withFileTypes: true })
        .filter((entry) => t.view.wholeMachine || t.view.shows(canonicalPath(path.join(t.real, entry.name))));
      const files = entries.map((entry) => {
        // The path as the caller named it (a listing of a linked folder keeps its name); sizes are the entries' own.
        const fullPath = path.join(dirPath, entry.name);
        try {
          const entryStats = fs.lstatSync(path.join(t.real, entry.name));
          return {
            name: entry.name,
            path: fullPath,
            isDirectory: entry.isDirectory(),
            size: entry.isDirectory() ? undefined : entryStats.size,
            createdAt: entryStats.birthtime.getTime(),
            updatedAt: entryStats.mtime.getTime(),
          };
        } catch {
          return { name: entry.name, path: fullPath, isDirectory: entry.isDirectory() };
        }
      });
      return c.json({ success: true, data: files });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // What a path IS — the Files path bar asks before deciding to list a
  // directory or open a file, so a typed file location opens the file.
  api.get('/files/stat', (c) => {
    const targetPath = c.req.query('path');
    const t = fileTarget(c, targetPath, 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.real)) return c.json({ success: false, error: 'Path not found' }, 404);
      const stats = fs.statSync(t.real);
      return c.json({
        success: true,
        data: {
          path: targetPath,
          isDirectory: stats.isDirectory(),
          size: stats.isDirectory() ? undefined : stats.size,
          updatedAt: stats.mtime.getTime(),
        },
      });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  /**
   * The project's folder on disk, or null. Searching is scoped to a PROJECT
   * rather than to a path the caller names, so no request can point the scan at
   * the host filesystem.
   */
  const resolveProjectRoot = (projectId: string | undefined): string | null => {
    if (!projectId) return null;
    return projectService?.get(projectId)?.startingFolder || null;
  };

  /**
   * Cross-file text search under `root` — what an editor's "search across
   * files" needs, and the one file capability the client had no route for
   * (`FileService.searchFiles` existed but was reachable only by agent tools).
   *
   * Gated on `manage_agent` like every other `/files/*` route: this reads file
   * CONTENT, so it must not be reachable at a lower bar than `/files/read`.
   * Every file it reads is one PathAuthority lets the caller read (a private
   * job's worktree inside a project folder, a link planted to the server's
   * files, are skipped as if absent).
   *
   * Two deliberate differences from the agent-tool path:
   *
   *  - **Literal by default.** `searchFiles` compiles the query as a RegExp.
   *    That is fine for a tool call an agent composed; it is not fine for a
   *    box a human types into, where `(a+)+$` is a plausible typo and would
   *    pin a CPU. The query is escaped unless `regex=1` is passed explicitly.
   *  - **Capped.** `searchFiles` returns every match in the tree. A one-letter
   *    query on a large repo would serialize a vast response, so results are
   *    truncated and the client is told they were.
   *
   * Query parameters, all optional except `projectId` and `q`:
   *
   *  - `regex=1`   treat `q` as a pattern rather than as text
   *  - `case=1`    match case exactly (the engine is insensitive by default)
   *  - `word=1`    whole words only — wraps the whole pattern in `\b`
   *  - `glob=`     include globs, comma-separated
   *  - `exclude=`  exclude globs, comma-separated
   *  - `limit=`    cap on the result rows, 1–1000 (default 200)
   *
   * Both glob fields are typed by a person, so they are expanded the way a
   * search box means them rather than the way `glob` reads them — see
   * {@link expandSearchGlob}.
   *
   * Each match carries `ranges`, the offsets of every match WITHIN the returned
   * line, so results can highlight the match instead of the line; a line too
   * long to return whole comes back as a window with `contentOffset` saying
   * where that window starts.
   */
  api.get('/files/search', async (c) => {
    const denied = requireServerPermission(c, 'manage_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    if (!fileService) return c.json({ success: false, error: 'Service not available' }, 503);

    const query = c.req.query('q') ?? '';
    // The root is DERIVED from the project, never taken from the caller. A
    // caller-supplied path meant `root=/` was a valid request: the search would
    // walk and stat the entire host filesystem, and `limit` did not help
    // because it only trimmed the response after the scan.
    const root = resolveProjectRoot(c.req.query('projectId'));
    if (!root) return c.json({ success: false, error: 'Unknown project, or it has no folder' }, 400);
    const view = viewOf(c);
    const rootRefusal = view.check(root, 'read');
    if (rootRefusal) return refuse(c, rootRefusal);
    // A single character matches most of a codebase; the scan cost is real and
    // the result is useless. Two is the shortest query worth running.
    if (query.trim().length < 2) {
      return c.json({ success: false, error: 'Search needs at least 2 characters' }, 400);
    }

    const include = parseGlobList(c.req.query('glob'));
    const exclude = parseGlobList(c.req.query('exclude'));
    const limitRaw = parseInt(c.req.query('limit') ?? '200', 10);
    try {
      const data = await searchProjectFolder(fileService, root, {
        query,
        regex: c.req.query('regex') === '1',
        word: c.req.query('word') === '1',
        caseSensitive: c.req.query('case') === '1',
        glob: include,
        exclude,
        limit: Number.isFinite(limitRaw) ? limitRaw : 200,
        ranges: true,
        mayRead: (abs) => view.check(abs, 'read') === null,
      });
      return c.json({ success: true, data });
    } catch (err) {
      if (err instanceof SearchPatternError) return c.json({ success: false, error: err.message }, 400);
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Search failed' }, 500);
    }
  });

  /**
   * File NAMES under `root` matching a glob — the "go to file" index.
   *
   * Separate from `/files/search` because it never reads a byte of content:
   * a glob + stat is cheap enough to run for the whole tree, which is what an
   * editor's Cmd/Ctrl+P needs and what per-directory listings cannot give
   * without walking everything. Same `manage_agent` gate: a file listing is
   * still information about the project — and the same PathAuthority filter.
   */
  api.get('/files/find', async (c) => {
    const denied = requireServerPermission(c, 'manage_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    if (!fileService) return c.json({ success: false, error: 'Service not available' }, 503);

    const root = resolveProjectRoot(c.req.query('projectId'));
    if (!root) return c.json({ success: false, error: 'Unknown project, or it has no folder' }, 400);
    const view = viewOf(c);
    const rootRefusal = view.check(root, 'read');
    if (rootRefusal) return refuse(c, rootRefusal);
    const glob = c.req.query('glob') || '**/*';
    const limitRaw = parseInt(c.req.query('limit') ?? '5000', 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 20000) : 5000;

    try {
      const all = await fileService.findFiles('', glob, 'project', root, (rel) => view.check(path.join(root, rel), 'read') !== null);
      const paths = all.map((f) => f.path).sort((a, b) => a.localeCompare(b));
      return c.json({
        success: true,
        data: { paths: paths.slice(0, limit), truncated: paths.length > limit },
      });
    } catch (err) {
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Find failed' }, 500);
    }
  });

  // Read file at any path on the server
  api.get('/files/read', (c) => {
    const t = fileTarget(c, c.req.query('path'), 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.real)) return c.json({ success: false, error: 'File not found' }, 404);
      if (fs.statSync(t.real).isDirectory()) return c.json({ success: false, error: 'Cannot read directory' }, 400);
      const read = readAuthorized(t.view, t.real, MAX_EDITABLE_FILE_BYTES);
      if ('refusal' in read) return refuse(c, read.refusal);
      if ('tooLarge' in read) return c.json({ success: false, error: 'File too large (max 1MB)' }, 400);
      // `isBinary` is ADDITIVE — content is returned exactly as before, so
      // existing callers are unaffected. An editor needs it: a UTF-8 decode of
      // a PNG yields replacement characters, and saving that back writes the
      // mojibake over the real bytes and destroys the file.
      const bytes = read.bytes;
      const isBinary = bytes.subarray(0, 8000).includes(0);
      // `hash` is the concurrency token an editor sends back as `expectedHash`.
      // Computed server-side over the BYTES so the client never has to
      // reproduce the digest of a decode it may not round-trip.
      const hash = createHash('sha256').update(bytes).digest('hex');
      return c.json({ success: true, content: bytes.toString('utf-8'), isBinary, hash });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Serve raw binary file from server filesystem (for inline image/audio/video preview)
  api.get('/files/raw', (c) => {
    const t = fileTarget(c, c.req.query('path'), 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.real)) return c.json({ success: false, error: 'File not found' }, 404);
      if (fs.statSync(t.real).isDirectory()) return c.json({ success: false, error: 'Cannot read directory' }, 400);
      const read = readAuthorized(t.view, t.real, MAX_RAW_BYTES);
      if ('refusal' in read) return refuse(c, read.refusal);
      if ('tooLarge' in read) return c.json({ success: false, error: 'File too large' }, 400);
      const contentType = MEDIA_MIME_TYPES[path.extname(t.real).toLowerCase()] || 'application/octet-stream';
      return new Response(read.bytes, {
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(read.bytes.length),
          // private: a shared cache must never keep a member's file for another.
          'Cache-Control': 'private, max-age=3600',
        },
      });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Write file to server filesystem
  api.post('/files/write', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { path: filePath, content, encoding, expectedHash } = body;
    if (content === undefined && filePath) {
      return c.json({ success: false, error: 'Content is required' }, 400);
    }
    const t = fileTarget(c, filePath, 'write');
    if (t instanceof Response) return t;
    if (content === undefined) return c.json({ success: false, error: 'Content is required' }, 400);

    try {
      // Optional optimistic concurrency. `expectedHash` is what the caller
      // believes is on disk; when it doesn't match, someone else wrote the file
      // since the caller read it and this write would silently destroy their
      // work. That is not hypothetical here — agents edit the same working tree
      // a human has open in the editor.
      //
      // Optional on purpose: every existing caller (agent tools, the Files tab)
      // omits it and keeps last-write-wins, so nothing changes for them.
      if (typeof expectedHash === 'string') {
        // `null` means either "no file there" or "too large for the editor to
        // have read"; neither can match a real hash, so both refuse the write.
        const current = fs.existsSync(t.real) ? await hashFileContent(t.real) : null;
        if (current !== expectedHash) {
          return c.json(
            {
              success: false,
              error: 'This file changed on disk since you opened it.',
              code: 'stale_write',
              currentHash: current,
            },
            409,
          );
        }
      }

      fs.mkdirSync(path.dirname(t.real), { recursive: true });
      const written = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf-8');
      const refusal = writeAuthorized(t.view, t.real, written);
      if (refusal) return refuse(c, refusal);
      // The new token, so a caller can keep saving without re-reading.
      return c.json({ success: true, hash: createHash('sha256').update(written).digest('hex') });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Create folder on server filesystem
  api.post('/files/mkdir', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const t = fileTarget(c, body.path, 'write');
    if (t instanceof Response) return t;
    try {
      if (fs.existsSync(t.real)) return c.json({ success: false, error: 'Path already exists' }, 400);
      fs.mkdirSync(t.real, { recursive: true });
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  /**
   * Like fileTarget, for an operation on the ENTRY the caller named (delete, rename): a symbolic link is acted on as
   * itself — judged where it lives, never where it points — and anything else as the tree it is.
   */
  const entryTarget = (c: Context<{ Variables: Variables }>, raw: unknown, access: PathAccess): { real: string; view: PathView } | Response => {
    const named = typeof raw === 'string' && raw ? path.resolve(raw) : raw;
    if (typeof named === 'string' && fs.lstatSync(named, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const parent = fileTarget(c, path.dirname(named), access);
      if (parent instanceof Response) return parent;
      return { real: path.join(parent.real, path.basename(named)), view: parent.view };
    }
    return fileTarget(c, named, access, true);
  };
  const entryExists = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false });

  // Delete file or folder on server filesystem
  api.post('/files/delete', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const t = entryTarget(c, body.path, 'write');
    if (t instanceof Response) return t;
    try {
      if (!entryExists(t.real)) return c.json({ success: false, error: 'Path not found' }, 404);
      fs.rmSync(t.real, { recursive: true });
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Download single file from server filesystem
  api.get('/files/download', (c) => {
    const t = fileTarget(c, c.req.query('path'), 'read');
    if (t instanceof Response) return t;
    try {
      if (!fs.existsSync(t.real)) return c.json({ success: false, error: 'File not found' }, 404);
      if (fs.statSync(t.real).isDirectory()) {
        return c.json({ success: false, error: 'Cannot download directory directly, use zip endpoint' }, 400);
      }
      const download = downloadResponse(t.view, t.real);
      return download instanceof Response ? download : refuse(c, download.refusal);
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Download multiple files as zip from server filesystem
  api.post('/files/download-zip', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { paths } = body as { paths: string[] };
    if (!paths || !Array.isArray(paths) || paths.length === 0) {
      const denied = requireServerPermission(c, 'manage_agent');
      if (denied) return c.json({ success: false, error: denied }, 403);
      return c.json({ success: false, error: 'paths array is required' }, 400);
    }
    const targets: { real: string; name: string }[] = [];
    let view: PathView | null = null;
    for (const filePath of paths) {
      const t = fileTarget(c, filePath, 'read', true);
      if (t instanceof Response) return t;
      if (!fs.existsSync(t.real)) return c.json({ success: false, error: `File not found: ${filePath}` }, 404);
      view = t.view;
      targets.push({ real: t.real, name: path.basename(filePath) });
    }
    try {
      return zipResponse(view!, targets);
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Rename file or folder on server filesystem
  api.post('/files/rename', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { oldPath, newPath } = body;
    if (!oldPath || !newPath) {
      const denied = requireServerPermission(c, 'manage_agent');
      if (denied) return c.json({ success: false, error: denied }, 403);
      return c.json({ success: false, error: 'Both oldPath and newPath are required' }, 400);
    }
    const from = entryTarget(c, oldPath, 'write');
    if (from instanceof Response) return from;
    const to = entryTarget(c, newPath, 'write');
    if (to instanceof Response) return to;
    try {
      if (!entryExists(from.real)) return c.json({ success: false, error: 'Source path not found' }, 404);
      if (entryExists(to.real)) return c.json({ success: false, error: 'Destination path already exists' }, 400);
      fs.mkdirSync(path.dirname(to.real), { recursive: true });
      fs.renameSync(from.real, to.real);
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  return api;
}
