import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { hostGitArgs, hostGitEnv, isNetworkGit } from './hostGitPolicy.js';
import { currentIsolation } from '../principals/isolationRegistry.js';

const execFileAsync = promisify(execFile);

const MAX_BUFFER = 64 * 1024 * 1024; // diffs/logs can be large

/**
 * How the server runs `git <args>` in `cwd`. Unisolated: root, hardened (`hostGitArgs`/`hostGitEnv`) as always. With
 * Isolate jobs on, a tree jobs can write is never root's to run git in — hardening cannot neutralise every directive
 * repo config can hold (a `filter.<any>.clean`, a `remote.<n>.uploadpack`), and every job can write a shared repo's
 * config — so git runs as the account that owns the tree.
 */
export async function gitInvocation(cwd: string, args: string[], envOverlay?: NodeJS.ProcessEnv): Promise<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> {
  const inv = gitInvocationSync(cwd, args, envOverlay);
  const isolation = currentIsolation();
  if (inv.principal && isNetworkGit(args) && isolation?.ready) await isolation.ready(inv.principal);
  return inv;
}

export function gitInvocationSync(cwd: string, args: string[], envOverlay?: NodeJS.ProcessEnv): { command: string; args: string[]; env: NodeJS.ProcessEnv; principal?: import('../principals/Principal.js').Principal } {
  const env = { ...hostGitEnv(), ...envOverlay };
  const isolation = currentIsolation();
  if (isolation?.active()) {
    const launch = isolation.git(cwd, args, env);
    if (launch) return launch;
  } else {
    isolation?.noteRootGit?.(cwd); // root git in a job-writable tree taints the boot
  }
  return { command: 'git', args: hostGitArgs(args), env };
}

/** Synchronous {@link runGitExit}, for the few callers that cannot await. Never throws on a non-zero exit. */
export function runGitSync(cwd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): { code: number; stdout: string; stderr: string } {
  const inv = gitInvocationSync(cwd, args, opts?.env);
  try {
    const stdout = execFileSync(inv.command, inv.args, { cwd, env: inv.env, maxBuffer: MAX_BUFFER, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: opts?.timeoutMs ?? 30_000 });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string; stderr?: string; message?: string };
    return { code: typeof e.status === 'number' ? e.status : 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? e.message ?? '') };
  }
}

/** Thrown when a git invocation exits non-zero. Carries stderr for diagnostics. */
export class GitError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
    this.name = 'GitError';
  }
}

/**
 * Run `git <args>` in `cwd`. Uses execFile (NOT a shell), so arguments —
 * including commit messages, refs, and paths — are passed literally and are
 * never subject to shell interpretation. Returns stdout.
 */
export async function runGit(
  cwd: string,
  args: string[],
  /**
   * `timeoutMs` bounds a command that can stall on the NETWORK (a fetch whose
   * transport connected and then hung). Unbounded, such a command holds
   * whatever serialises behind it for as long as the socket lives. On expiry
   * git is killed and a GitError is thrown whose stderr names the timeout.
   */
  opts?: { timeoutMs?: number },
): Promise<string> {
  try {
    const inv = await gitInvocation(cwd, args);
    const { stdout } = await execFileAsync(inv.command, inv.args, {
      cwd,
      env: inv.env,
      maxBuffer: MAX_BUFFER,
      ...(opts?.timeoutMs ? { timeout: opts.timeoutMs, killSignal: 'SIGKILL' as const } : {}),
    });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message?: string; killed?: boolean; signal?: string | null };
    const detail = e?.killed && opts?.timeoutMs
      ? `timed out after ${opts.timeoutMs}ms${e.stderr ? `: ${e.stderr}` : ''}`
      : String(e?.stderr ?? e?.message ?? err);
    throw new GitError(`git ${args.join(' ')} failed`, detail);
  }
}

/**
 * Like {@link runGit} but returns stdout as raw BYTES.
 *
 * Paths on disk are byte strings, not text: a filename may hold bytes that are
 * not valid UTF-8. Decoding those to a JS string replaces them with U+FFFD, and
 * a path reconstructed from that string no longer names the file that exists —
 * an `fs.lstat` on it misses, and a caller checking "does this path collide with
 * something local?" wrongly concludes it doesn't. Callers that touch the
 * filesystem with git's output must keep the bytes intact (Buffers as fs paths
 * round-trip exactly); callers that only display it can decode.
 */
export async function runGitBytes(cwd: string, args: string[]): Promise<Buffer> {
  try {
    const inv = await gitInvocation(cwd, args);
    const { stdout } = await execFileAsync(inv.command, inv.args, {
      cwd,
      env: inv.env,
      encoding: 'buffer',
      maxBuffer: MAX_BUFFER,
    });
    return stdout as unknown as Buffer;
  } catch (err) {
    const e = err as { stderr?: Buffer | string; message?: string };
    throw new GitError(`git ${args.join(' ')} failed`, String(e?.stderr ?? e?.message ?? err));
  }
}

/**
 * Like {@link runGit} but returns the exit code instead of throwing on a
 * non-zero exit. For commands where a non-zero exit is a meaningful RESULT, not
 * an error — e.g. `git merge-tree --write-tree` exits 1 to signal a conflict, or
 * `git diff --quiet` exits 1 to signal a difference. Still throws only if git
 * itself can't be spawned (no numeric exit code).
 */
export async function runGitExit(
  cwd: string,
  args: string[],
  /** `env` is worth overriding when the caller CLASSIFIES stderr: git translates
   *  its messages to the process locale, so a matcher written against English
   *  silently stops matching on a localized machine. Pass a C locale for those. */
  opts?: { env?: NodeJS.ProcessEnv },
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    // Base env is the HARDENED, scrubbed env; `opts.env` (callers that force a C
    // locale for stderr matching) overlays ONLY its own keys on top — it must be
    // just the locale vars, not a full `process.env` spread, or it would re-add the
    // ambient GIT_*/SSH_* vars `hostGitEnv` deliberately removes.
    const inv = await gitInvocation(cwd, args, opts?.env);
    const { stdout, stderr } = await execFileAsync(inv.command, inv.args, {
      cwd,
      env: inv.env,
      maxBuffer: MAX_BUFFER,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    // execFile rejects on non-zero exit, surfacing the code + captured streams.
    if (typeof e?.code === 'number') {
      return { code: e.code, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
    }
    throw new GitError(`git ${args.join(' ')} failed to run`, String(e?.stderr ?? err));
  }
}
