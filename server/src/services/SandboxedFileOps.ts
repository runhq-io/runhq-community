import { spawnSync } from 'node:child_process';
import type { SandboxSpawnService, ProjectSandboxState } from './SandboxSpawnService.js';
import { getSafeProcessEnv } from '../utils/safeEnv.js';

/**
 * Option B — run a confined (untrusted/widget) job's FILE TOOLS inside the SAME
 * bwrap confinement as the interactive PTY, instead of denying them (Option A)
 * or running them unsandboxed in the Node server process (the TOCTOU-racy path
 * `WorktreeAccessGuard` used to guard).
 *
 * Each op spawns `bwrap … -- node -e <HELPER>` with the job's strict
 * `ProjectSandboxState` (via `SandboxSpawnService.wrapCommand`), so the helper
 * sees EXACTLY the PTY's mounted view: only the project folder + worktree bound,
 * `.env` masked with /dev/null, `.git` control files RO, every sibling project
 * and host path ABSENT from the namespace. Symlink escapes and check/open TOCTOU
 * are impossible by construction — an out-of-view target simply does not exist
 * in the mount namespace (bubblewrap's guarantee), so there is nothing to race.
 *
 * The request/response is structured JSON over stdin/stdout — never a shell
 * string, so there is no interpolation/injection surface. The helper is a
 * CONSTANT passed via `node -e` (not user data) and uses ONLY Node built-ins
 * (node_modules is not bound in the sandbox), so `find`/`search` are hand-rolled.
 *
 * One-shot per op (a fresh bwrap per call). Simpler and correct; a persistent
 * per-job helper is a latency optimization noted in the design doc, not needed
 * for correctness.
 *
 * Path clamping (helper `safe()`/`openInside()`) keeps every op inside the
 * project root even though /proc, /dev and the base OS still exist in the
 * namespace. Single-file content ops (read/write/append) validate the OPENED fd
 * via /proc/self/fd (check-after-open — TOCTOU-safe by construction). list/find/
 * search use a lexical+realpath pre-clamp plus a walk that never follows symlinks
 * (lstat-skip); its residual check-then-use race can only surface non-secret
 * directory metadata — the actual secret boundaries (server env scrubbed via
 * getSafeProcessEnv, .env masked to /dev/null, siblings/host absent) are all
 * race-free mount/env-level guarantees, and the untrusted agent already has the
 * same namespace read access through its bwrap PTY shell. So the clamp is
 * defense-in-depth / semantic hygiene, not the confidentiality boundary.
 */

export interface FileOpEntry {
  name: string;
  isDir: boolean;
}
export interface FindMatch {
  path: string;
  size: number;
}
export interface SearchMatch {
  file: string;
  line: number;
  content: string;
}

export type SandboxParamsResolver = (
  projectId: string | null | undefined,
  jobId: string | null | undefined,
) => { state: ProjectSandboxState; worktreePath?: string } | null;

export interface SandboxedFileOpsDeps {
  sandboxSpawnService: SandboxSpawnService;
  /** Same closure the TerminalSessionManager uses (server.ts getSandboxParams). */
  getSandboxParams: SandboxParamsResolver;
}

interface HelperRequest {
  op: 'read' | 'write' | 'append' | 'delete' | 'list' | 'find' | 'search';
  path: string;
  content?: string;
  pattern?: string;
  query?: string;
  opts?: { maxBytes?: number; recursive?: boolean; maxResults?: number };
}

/**
 * The confined helper. Runs INSIDE bwrap with cwd = the bound worktree. Reads a
 * JSON HelperRequest from stdin, performs the op on paths RELATIVE to cwd, and
 * writes a JSON response to stdout. Node built-ins only. Bounded walks skip
 * `node_modules` (cost) but NOT `.git` (masked/handled by the sandbox itself).
 */
const HELPER_SRC = String.raw`
const fs = require('fs'), path = require('path');
const MAXB_DEFAULT = 16 * 1024 * 1024, MAXFILES = 20000, MAXRESULTS_DEFAULT = 1000;
// The confined view's project root (cwd = bound worktree). Canonicalize once so
// symlink checks compare against the real mount point.
const BASE = fs.realpathSync(process.cwd());
function inside(abs) { return abs === BASE || abs.startsWith(BASE + path.sep); }
// Clamp every requested path to BASE. Defense-in-depth over bwrap: the sandbox
// namespace still contains /proc, /dev and the base OS, so a "project file" tool
// must not read (or write) outside the project even though those paths exist.
// Rejects absolute paths, ".." escapes, AND symlink escapes (the realpath of the
// nearest existing ancestor must also be inside BASE — catches a symlink whose
// target leaves the project, e.g. -> /proc/self/environ).
function safe(rel) {
  const abs = path.resolve(BASE, rel);
  if (!inside(abs)) throw new Error('path escapes project root: ' + rel);
  let probe = abs;
  for (;;) {
    let rp;
    try { rp = fs.realpathSync(probe); } catch (e) {
      const parent = path.dirname(probe);
      if (parent === probe) break; // hit fs root without an existing ancestor
      probe = parent; continue;
    }
    if (!inside(rp)) throw new Error('path escapes project root (symlink): ' + rel);
    break;
  }
  return abs;
}
// TOCTOU-safe open: open the fd first (which follows symlinks/parent dirs as they
// exist AT open time), then validate the fd's real path via /proc/self/fd. Because
// the check is on the already-opened inode (the fd is pinned), a concurrent process
// swapping a dir for a symlink cannot redirect us after the check — unlike the
// lexical safe() pre-check, which is inherently check-then-use. Mirrors the repo's
// FileService.openVerified pattern. Used for the single-file content ops.
function openInside(p, flags, mode) {
  const fd = fs.openSync(p, flags, mode);
  try {
    const real = fs.readlinkSync('/proc/self/fd/' + fd);
    if (real !== BASE && !real.startsWith(BASE + path.sep)) {
      throw new Error('path escapes project root (post-open): ' + p);
    }
  } catch (e) { try { fs.closeSync(fd); } catch (_) {} throw e; }
  return fd;
}
let raw = ''; process.stdin.setEncoding('utf8');
process.stdin.on('data', d => raw += d).on('end', () => {
  let req; try { req = JSON.parse(raw); } catch (e) { return out({ ok: false, error: 'bad request json' }); }
  let p; try { p = safe(req.path == null ? '.' : String(req.path)); } catch (e) { return out({ ok: false, error: String((e && e.message) || e) }); }
  const opts = req.opts || {};
  const maxBytes = opts.maxBytes || MAXB_DEFAULT;
  const maxResults = opts.maxResults || MAXRESULTS_DEFAULT;
  try {
    switch (req.op) {
      case 'read': {
        const fd = openInside(p, 'r');
        try {
          const buf = fs.readFileSync(fd);
          const truncated = buf.length > maxBytes;
          return out({ ok: true, content: (truncated ? buf.subarray(0, maxBytes) : buf).toString('utf8'), truncated });
        } finally { fs.closeSync(fd); }
      }
      case 'write': {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const c = String(req.content == null ? '' : req.content);
        // Open NON-truncating, validate the fd is inside BASE, THEN truncate+write.
        // A raced symlinked parent can thus never cause us to truncate a file
        // OUTSIDE BASE (mirrors pathSandbox.openVerified). writeFileSync(fd)
        // performs the full write (loops on short writes), unlike writeSync.
        const fd = openInside(p, fs.constants.O_WRONLY | fs.constants.O_CREAT, 0o666);
        try { fs.ftruncateSync(fd, 0); fs.writeFileSync(fd, c); } finally { fs.closeSync(fd); }
        return out({ ok: true, bytes: Buffer.byteLength(c) });
      }
      case 'append': {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const c = String(req.content == null ? '' : req.content);
        // O_APPEND (flag 'a') never truncates; validate the fd, then full-write.
        const fd = openInside(p, 'a');
        try { fs.writeFileSync(fd, c); } finally { fs.closeSync(fd); }
        return out({ ok: true, bytes: Buffer.byteLength(c) });
      }
      case 'delete': {
        fs.rmSync(p, { force: true, recursive: !!opts.recursive });
        return out({ ok: true });
      }
      case 'list': {
        const ents = fs.readdirSync(p, { withFileTypes: true });
        return out({ ok: true, entries: ents.map(e => ({ name: e.name, isDir: e.isDirectory() })) });
      }
      case 'find': {
        const re = globToRegExp(String(req.pattern || '*'));
        const files = []; let seen = 0;
        walk(p, (rel, st) => {
          if (++seen > MAXFILES) return false;
          if (!st.isDirectory() && re.test(rel)) files.push({ path: rel, size: st.size });
          return files.length < maxResults;
        });
        return out({ ok: true, files });
      }
      case 'search': {
        const re = new RegExp(String(req.query || ''), 'g');
        const matches = []; let seen = 0;
        walk(p, (rel, st) => {
          if (++seen > MAXFILES) return false;
          if (st.isDirectory() || st.size > maxBytes) return true;
          let text; try { text = fs.readFileSync(path.join(p, rel), 'utf8'); } catch (e) { return true; }
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            re.lastIndex = 0;
            if (re.test(lines[i])) {
              matches.push({ file: rel, line: i + 1, content: lines[i].slice(0, 400) });
              if (matches.length >= maxResults) return false;
            }
          }
          return true;
        });
        return out({ ok: true, matches });
      }
      default: return out({ ok: false, error: 'unknown op: ' + req.op });
    }
  } catch (e) { return out({ ok: false, error: String((e && e.message) || e) }); }
});
function out(o) { process.stdout.write(JSON.stringify(o)); }
// Recursive walk relative to base; cb(relPath, stat) => continue?. Skips node_modules.
function walk(base, cb) {
  const stack = ['.'];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel === '.' ? base : path.join(base, rel);
    let ents; try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (e.name === 'node_modules') continue;
      const childRel = rel === '.' ? e.name : rel + '/' + e.name;
      let st; try { st = fs.lstatSync(path.join(base, childRel)); } catch (e) { continue; }
      if (st.isSymbolicLink()) continue; // never follow symlinks in a walk
      if (cb(childRel, st) === false) return;
      if (st.isDirectory()) stack.push(childRel);
    }
  }
}
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else if ('.+^\${}()|[]\\'.indexOf(c) !== -1) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}
`;

export class SandboxConfinementUnavailableError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'SandboxConfinementUnavailableError';
  }
}

export class SandboxedFileOps {
  constructor(private deps: SandboxedFileOpsDeps) {}

  private run(projectId: string | null | undefined, jobId: string | null | undefined, req: HelperRequest): any {
    const params = this.deps.getSandboxParams(projectId, jobId);
    // Fail CLOSED: a confined file op MUST run inside the sandbox. No params (or
    // no strict state / no bindable folder) means we can't confine — refuse
    // rather than fall back to unsandboxed host fs.
    if (!params || !params.state.strict) {
      throw new SandboxConfinementUnavailableError('sandboxed file op requires a strict (confined) sandbox state');
    }
    let wrapped;
    try {
      wrapped = this.deps.sandboxSpawnService.wrapCommand({
        state: params.state,
        command: 'node',
        commandArgs: ['-e', HELPER_SRC],
        cwd: params.worktreePath ?? params.state.projectFolder,
        worktreePath: params.worktreePath,
      });
    } catch (err) {
      throw new SandboxConfinementUnavailableError(`cannot build confinement: ${(err as Error).message}`);
    }
    const res = spawnSync(wrapped.command, wrapped.args, {
      input: JSON.stringify(req),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
      // Scrub the child env with the whitelist. bwrap does NOT --clearenv (it only
      // --setenvs HOME/PATH), so without this the helper would inherit the server's
      // full env — and since /proc is mounted, a confined job reading
      // /proc/self/environ would exfiltrate SERVER_TOKEN, ANTHROPIC_API_KEY, etc.
      // Mirrors the PTY path (TerminalSessionManager uses stripServerSecrets); the
      // stricter whitelist is right here since this is the untrusted-job path.
      env: getSafeProcessEnv(),
    });
    if (res.error) throw new Error(`sandboxed file op failed to spawn: ${res.error.message}`);
    let parsed: any;
    try {
      parsed = JSON.parse(res.stdout || '');
    } catch {
      throw new Error(`sandboxed file op returned no/invalid response (exit ${res.status}): ${(res.stderr || res.stdout || '').slice(0, 300)}`);
    }
    if (!parsed.ok) throw new Error(parsed.error || 'sandboxed file op failed');
    return parsed;
  }

  read(projectId: string | null | undefined, jobId: string | null | undefined, path: string): { content: string; truncated: boolean } {
    const r = this.run(projectId, jobId, { op: 'read', path });
    return { content: r.content, truncated: !!r.truncated };
  }
  write(projectId: string | null | undefined, jobId: string | null | undefined, path: string, content: string): { bytes: number } {
    return { bytes: this.run(projectId, jobId, { op: 'write', path, content }).bytes };
  }
  append(projectId: string | null | undefined, jobId: string | null | undefined, path: string, content: string): { bytes: number } {
    return { bytes: this.run(projectId, jobId, { op: 'append', path, content }).bytes };
  }
  delete(projectId: string | null | undefined, jobId: string | null | undefined, path: string, recursive = false): void {
    this.run(projectId, jobId, { op: 'delete', path, opts: { recursive } });
  }
  list(projectId: string | null | undefined, jobId: string | null | undefined, path: string): FileOpEntry[] {
    return this.run(projectId, jobId, { op: 'list', path }).entries;
  }
  find(projectId: string | null | undefined, jobId: string | null | undefined, pattern: string, path = '.'): FindMatch[] {
    return this.run(projectId, jobId, { op: 'find', path, pattern }).files;
  }
  search(projectId: string | null | undefined, jobId: string | null | undefined, query: string, path = '.'): SearchMatch[] {
    return this.run(projectId, jobId, { op: 'search', path, query }).matches;
  }
}
