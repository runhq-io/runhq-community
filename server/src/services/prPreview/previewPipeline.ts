/**
 * Shared building blocks of the worktree-preview pipeline, used by
 * PreviewSlotService (single interactive PR preview) and the preview-command
 * verifier. Extracted verbatim from PreviewSlotService — behavior-preserving;
 * PreviewSlotService's tests are the regression gate.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runGit } from '../git/gitExec.js';
import { createMemoryScope, formatBytes, type MemoryKill } from '../memoryScope.js';
import { asWorkload } from '../workloadPriority.js';
import { currentIsolation } from '../principals/isolationRegistry.js';
import { jobPrincipal } from '../principals/Principal.js';

export const SETUP_TIMEOUT_MS = 10 * 60_000;
export const SETUP_MARKER_REL = '.runhq/pr-preview-setup-done';

/**
 * A memory-scope name no other run can collide with.
 *
 * The counter alone repeats across restarts, and so does the pid: this server
 * boots with pid 659–666 every time, so `<pid>-<seq>` would happily name the
 * scope of a detached setup that outlived the previous server generation —
 * putting two live runs under one cap, making teardown impossible, and reading
 * the other run's kill counters. A per-process random token removes the whole
 * class (and `createMemoryScope` refuses an occupied scope as a backstop).
 */
const SETUP_SCOPE_TOKEN = randomUUID().replace(/-/g, '').slice(0, 12);
let setupScopeSeq = 0;
function nextSetupScopeName(): string {
  return `preview-setup-${SETUP_SCOPE_TOKEN}-${++setupScopeSeq}`;
}

export interface PreviewStartCommand {
  id: string;
  name?: string;
  command: string;
}

/** The project fields the pipeline reads (structural subset of Project). */
export interface PreviewCommandSource {
  prPreviewStartCommand?: string | null;
  prPreviewStartCommands?: Array<{ id: string; name?: string; command: string }> | null;
  prPreviewSetupCommand?: string | null;
}

/**
 * The dedicated preview start commands for a project: the
 * `prPreviewStartCommands` list (blank entries dropped), falling back to the
 * legacy single `prPreviewStartCommand`. Empty result = preview not configured.
 */
export function resolveStartCommands(project: PreviewCommandSource): PreviewStartCommand[] {
  const startCommands: PreviewStartCommand[] = [];
  const list = Array.isArray(project.prPreviewStartCommands) ? project.prPreviewStartCommands : [];
  for (const entry of list) {
    const command = (entry?.command ?? '').trim();
    if (!command) continue;
    startCommands.push({ id: entry.id || `pr-preview-start-${startCommands.length}`, name: entry.name, command });
  }
  if (startCommands.length === 0) {
    const legacy = (project.prPreviewStartCommand ?? '').trim();
    if (legacy) startCommands.push({ id: 'pr-preview-start', command: legacy });
  }
  return startCommands;
}

/**
 * Setup command + env-copy globs: the project-level `prPreviewSetupCommand`
 * wins; legacy channel-level `previewSetupCommand` is the fallback, and
 * `previewCopyGlobs` come only from channel config.
 */
export function resolveSetupAndGlobs(
  project: PreviewCommandSource,
  channels: Array<{ agentConfig?: unknown }>,
  defaultGlobs: string[],
): { setupCommand: string | null; copyGlobs: string[] } {
  let setupCommand: string | null = (project.prPreviewSetupCommand ?? '').trim() || null;
  let copyGlobs: string[] = defaultGlobs;
  for (const ch of channels) {
    const cfg = ch.agentConfig as { previewSetupCommand?: string | null; previewCopyGlobs?: string[] | null } | null | undefined;
    const setup = (cfg?.previewSetupCommand ?? '').trim();
    const globs = Array.isArray(cfg?.previewCopyGlobs) ? cfg!.previewCopyGlobs! : [];
    if (!setup && globs.length === 0) continue;
    if (setup && !setupCommand) setupCommand = setup; // project field takes precedence
    if (globs.length > 0) copyGlobs = globs;
    break;
  }
  return { setupCommand, copyGlobs };
}

/**
 * The `bash` argv that runs `command` inside the memory scope at `joinPath`.
 *
 * Unconfined, this is the historical `bash -lc <command>`.
 *
 * Confined, it is a **non-login** outer shell that enrols itself and then
 * `exec`s the login shell. Two things force that shape:
 *
 *  - Enrolling the child from the parent after `spawn()` returns leaves a
 *    window — small, but a build can charge hundreds of MB inside it — where
 *    the workload allocates outside the limit.
 *  - `bash -lc` sources `/etc/profile` and the user's login profile BEFORE it
 *    runs the `-c` string (verified, not assumed), so putting the enrol line
 *    at the top of that string still leaves every profile script unconfined.
 *    An outer `bash -c` reads no startup files at all, so the enrolment
 *    genuinely precedes everything; `exec` then keeps the pid — and therefore
 *    the process-group kill in `settle` — pointed at the same process.
 *
 * The enrol write is `|| true`: confinement is a safety net, and a host that
 * refuses the write must still run the user's setup command.
 */
export function setupShellArgv(joinPath: string | null, command: string): string[] {
  if (!joinPath) return ['-lc', command];
  const enrol = `printf '%s\\n' "$$" > ${shellQuote(joinPath)} 2>/dev/null || true`;
  return ['-c', `${enrol}\nexec /bin/bash -lc ${shellQuote(command)}`];
}

/** Marks a run the memory budget stopped. Shared by the writer and the reader below. */
const BUDGET_NOTE_MARK = '[preview memory budget]';

/**
 * The note appended to a run the memory budget stopped, in the two flavours
 * {@link MemoryKill} distinguishes.
 *
 * It has one audience the wording has to serve besides the user: the coder
 * revising the command on the next round reads these logs verbatim, so the
 * note has to say what to DO, not merely what happened.
 */
export function memoryBudgetNote(kind: MemoryKill, limitBytes: number): string {
  if (kind === 'own') {
    return `${BUDGET_NOTE_MARK} setup exceeded its ${formatBytes(limitBytes)} memory budget for this workspace ` +
      'and was stopped. Use a lighter setup command (e.g. install only, no production build) or a larger machine.';
  }
  return `${BUDGET_NOTE_MARK} setup was stopped because this workspace's ${formatBytes(limitBytes)} preview memory ` +
    'budget ran out while another preview was building at the same time — this command did not exceed the budget ' +
    'on its own. Retrying once the other preview finishes will usually work.';
}

/** True ⟺ these boot logs end in a run the memory budget stopped. */
export function isMemoryBudgetFailure(logs: string): boolean {
  return logs.includes(BUDGET_NOTE_MARK);
}

/**
 * Run a setup command as a detached captured child with a 10-min timeout,
 * confined to a bounded memory scope.
 *
 * The confinement exists because an AI-proposed setup
 * command (`npm install … && npm run build …` across a monorepo) drove a
 * swapless 8 GB workspace into global reclaim, and the whole machine — server,
 * tunnel, network — stalled for ~90 s until the cloud declared the workspace
 * offline and auto-heal restarted it. Inside a scope the kernel has a bounded
 * victim: it kills the build, this function reports why, and the workspace
 * never notices. See `server/src/services/memoryScope.ts`.
 */
export function defaultRunSetup(
  command: string,
  cwd: string,
  onData?: (tail: string) => void,
  /**
   * `jobId`: the job whose worktree this is — the setup (its own code: install scripts, builds) runs AS THAT JOB,
   * never as the shared service account. `markDone`: the setup itself writes the
   * once-per-worktree marker (and hides it from git), as the job, inside its own tree — for a private job's tree,
   * which root never writes into by path.
   */
  opts: { jobId?: string; markDone?: boolean } = {},
): Promise<{ ok: boolean; output: string }> {
  if (opts.markDone) {
    command = `( ${command}
) && mkdir -p .runhq && date -u +%Y-%m-%dT%H:%M:%SZ > ${SETUP_MARKER_REL} && { grep -qx '.runhq/' "$(git rev-parse --git-common-dir)/info/exclude" 2>/dev/null || echo '.runhq/' >> "$(git rev-parse --git-common-dir)/info/exclude"; }`;
  }
  return new Promise((resolve) => {
    let settled = false;
    let tail = '';

    const scope = createMemoryScope(nextSetupScopeName());
    // A non-interactive bash sources $BASH_ENV at startup — i.e. BEFORE the
    // enrol line, unconfined, and now once per shell in the wrapper. Nothing
    // in a preview setup wants it; blanking it keeps the enrolment genuinely
    // first and the user's command sourced exactly once.
    const env = { ...process.env, BASH_ENV: '' };
    // Isolated, the setup runs as the job's own uid, which cannot enrol itself in a cgroup:
    // the root-side wrapper joins the scope before dropping privileges, and the inner shell is the plain login shell.
    const isolated = currentIsolation()?.active() === true;
    const launch = asWorkload(
      '/bin/bash',
      isolated ? ['-lc', command] : setupShellArgv(scope.joinPath, command),
      env,
      { cwd, joinCgroups: isolated && scope.joinPath ? [scope.joinPath] : undefined, ...(opts.jobId ? { principal: jobPrincipal(opts.jobId) } : {}) },
    );
    const child = spawn(launch.command, launch.args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: launch.env,
    });

    // The enrol line is deliberately `|| true`, so a host that lets us build a
    // scope but refuses migration into it would run unconfined *silently* —
    // the safety net gone with nothing in the logs to say so. One delayed
    // check, on a timer that cannot hold the loop open, makes that visible.
    if (scope.joinPath && child.pid) {
      const verify = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return; // finished; nothing to warn about
        if (!scope.hasMember(child.pid!)) {
          console.warn(
            `[memoryScope] setup pid ${child.pid} did not join ${scope.joinPath} — this command is running ` +
              'UNCONFINED and a runaway build can stall this machine.',
          );
        }
      }, 500);
      (verify as { unref?: () => void }).unref?.();
    }

    const appendTail = (data: Buffer | string): void => {
      tail = (tail + String(data)).slice(-4000);
      onData?.(tail);
    };
    child.stdout.on('data', appendTail);
    child.stderr.on('data', appendTail);

    const settle = (ok: boolean, extra?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Reap the whole detached process group on every settle path, not just
      // timeout: the shell may exit normally while descendants it backgrounded
      // (e.g. `nohup watcher &`) live on — untracked, against a worktree that
      // is about to be deleted.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* ESRCH — group already gone */ }
      }
      // Read the scope's kill counters BEFORE releasing it (release removes the
      // directory they live in). A bare "exit 137" tells the user, and the
      // coder revising the command on the next round, nothing at all.
      //
      // The two verdicts need different advice, and giving the wrong one is
      // worse than silence: telling a coder to shrink a perfectly reasonable
      // setup command because a *concurrent* preview exhausted the shared
      // budget would send it off simplifying something that was never at fault.
      const kill = !ok && scope.limitBytes !== null ? scope.memoryKill() : null;
      const budgetNote = kill ? `\n${memoryBudgetNote(kill, scope.limitBytes!)}` : '';
      scope.release();
      resolve({ ok, output: (extra ? tail + extra : tail) + budgetNote });
    };

    const timer = setTimeout(() => {
      settle(false, '\n[setup timed out after 600s]');
    }, SETUP_TIMEOUT_MS);

    child.on('close', (code) => settle(code === 0));
    child.on('error', (err) => settle(false, `\n[spawn error: ${err.message}]`));
  });
}

/** True when this worktree has already had its preview setup command run. */
export function defaultSetupAlreadyDone(worktreePath: string): boolean {
  return fs.existsSync(path.join(worktreePath, SETUP_MARKER_REL));
}

/**
 * Record that setup completed for this worktree: write the marker and hide
 * `.runhq/` via the worktree's LOCAL git exclude (never committed, absent from
 * `git status`, shared across all worktrees of the clone). An exclude-write
 * failure is non-fatal — the marker still works, it just becomes visible to git.
 */
export async function defaultRecordSetupDone(worktreePath: string): Promise<void> {
  await fs.promises.mkdir(path.join(worktreePath, '.runhq'), { recursive: true });
  await fs.promises.writeFile(path.join(worktreePath, SETUP_MARKER_REL), `${new Date().toISOString()}\n`);
  try {
    const common = (await runGit(worktreePath, ['rev-parse', '--git-common-dir'])).trim();
    const commonAbs = path.isAbsolute(common) ? common : path.resolve(worktreePath, common);
    const excludePath = path.join(commonAbs, 'info', 'exclude');
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    if (!existing.split('\n').some((l) => l.trim() === '.runhq/')) {
      await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
      await fs.promises.appendFile(excludePath, `${existing.endsWith('\n') || existing === '' ? '' : '\n'}.runhq/\n`);
    }
  } catch (err) {
    console.warn(`[pr-preview] could not update git exclude for ${worktreePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Single-quote-escapes a string for safe embedding in a POSIX shell command.
 * E.g. `foo 'bar'` → `'foo '"'"'bar'"'"''`
 */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}
