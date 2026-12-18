/**
 * The single answer to "which directory does Claude Code run in for this
 * channel?".
 *
 * It has to be one answer, not one per call site: the directory decides which
 * transcripts a session list shows, which conversation `--resume` reopens, and
 * where a spawned process actually works. If the route that lists sessions and
 * the route that spawns them disagreed by even a trailing path segment, the
 * chat surface would offer conversations it cannot resume.
 *
 * ## Paths are canonicalized, because the CLI canonicalizes them
 *
 * The CLI names a conversation's directory after the working directory the OS
 * reports, which is always the resolved path — verified by running `claude`
 * inside a symlinked directory and watching it file the transcript under the
 * real one. Workspaces have `/root` symlinked to `/app/data/home`, so a job
 * stored as `/root/worktrees/x` has its conversations under
 * `-app-data-home-worktrees-x`. Handing the un-resolved path to the catalog
 * looks in a directory that does not exist and finds no conversations at all —
 * which is the bug this resolution prevents.
 *
 * ## A job runs in its worktree, not the project folder
 *
 * A job channel's terminals spawn in the job's git worktree — that is what
 * `TerminalSessionManager` does with `params.worktreePath`, and it is why a
 * job's terminal shows `/root/worktrees/ticket-xyz` rather than the project
 * root. The chat surface has to agree, or opening it beside that terminal would
 * list the *project's* conversations while the terminal is having a completely
 * different one two tabs over.
 */

import * as fs from 'fs';
import * as path from 'path';
import { canonicalizeCwd } from './transcriptPaths.js';
import type { CoderConfinement, CoderSandbox } from '../coderSandbox.js';
import type { CallSource } from '../coderUsageAttribution.js';

// The canonical form lives with the transcript addressing it exists for; the
// resolver's callers keep importing it from here.
export { canonicalizeCwd };

export interface ClaudeCwdJob {
  id?: string;
  projectId?: string | null;
  /** The job's git worktree — where its terminals actually run. */
  gitWorktreePath?: string | null;
  /** True for widget-origin jobs, which run confined. */
  untrusted?: boolean;
  /**
   * The task id the job's coder is named after (`claude --name task:<todoId>`)
   * — how the job's own conversation is recognised among the worktree's.
   */
  todoId?: string | null;
}

export interface ClaudeCwdDeps {
  config: { dataDir: string };
  channelService: {
    get(id: string): { projectId?: string | null; agentConfig?: { startingFolder?: string | null } | null } | null | undefined;
  };
  projectService?: { get(id: string): { startingFolder?: string | null } | null | undefined };
  jobService?: { listByChannel(channelId: string): Array<ClaudeCwdJob> | undefined };
  /**
   * The sandbox a project/job's coder processes run in — the one its
   * terminals run in. See {@link coderChatPlacement}.
   */
  coderSandbox?: Pick<CoderSandbox, 'confinementFor'>;
}

/** The job backing a channel, if it has one. */
export function backingJobFor(deps: ClaudeCwdDeps, agentId: string): ClaudeCwdJob | null {
  return deps.jobService?.listByChannel(agentId)?.[0] ?? null;
}

/**
 * Resolve the working directory for a channel's Claude Code sessions, creating
 * the per-channel fallback directory when nothing else applies.
 *
 * Precedence: the backing job's worktree (so a job's chat and its terminals are
 * in the same place), then the project's folder, then the agent's configured
 * folder, then the channel's own session directory.
 */
export function resolveClaudeCwd(deps: ClaudeCwdDeps, agentId: string, job?: ClaudeCwdJob | null): string {
  const { config, channelService, projectService } = deps;
  const channel = channelService.get(agentId);
  // The job the caller names wins over "the channel's first": a channel can
  // hold several jobs, each in its own worktree, and a chat opened from one
  // job's terminal pane must run where THAT job runs. `null` says "no job".
  const backingJob = job === undefined ? backingJobFor(deps, agentId) : job;

  // A job's own worktree wins outright: it is where that job's terminals run,
  // and therefore where its conversations live.
  const worktree = backingJob?.gitWorktreePath;
  if (worktree && fs.existsSync(worktree)) return canonicalizeCwd(worktree);

  const projectId = channel?.projectId || backingJob?.projectId;
  const project = projectId ? projectService?.get(projectId) : null;

  const fallback = path.resolve(config.dataDir, 'sessions', agentId);
  const cwd = project?.startingFolder || channel?.agentConfig?.startingFolder || fallback;

  if (cwd === fallback && !fs.existsSync(fallback)) {
    fs.mkdirSync(fallback, { recursive: true });
  }
  return canonicalizeCwd(cwd);
}

/** The CLI's session name for a job's coder — what `--name task:<id>` sets. */
export function jobSessionName(job: ClaudeCwdJob | null): string | null {
  return job?.todoId ? `task:${job.todoId}` : null;
}

/**
 * Where this channel's coder chat process runs: in its job/project's sandbox
 * (`confinement`), as the account itself (`confinement: null`), or nowhere
 * (`unavailable`, the reason).
 *
 * A confined job's terminal is a bwrap sandbox with a per-agent HOME; its chat
 * runs in that same sandbox, under that same HOME (coderSandbox.ts), so the two
 * surfaces see one list of conversations and hand them back and forth. The
 * decision is the terminals' own — per project+job, from the sandbox settings,
 * not only the job's `untrusted` flag: a trusted job in a project with the
 * sandbox on runs confined too.
 *
 * Fail-closed floor: an untrusted job on a server with no sandbox wired gets no
 * chat at all, never an unconfined one. With a sandbox wired, its answer is
 * final — an untrusted job it does not confine (Worktree Rules off: `strict`
 * is `untrusted && rulesEnabled`, see server.ts getSandboxParams) has an
 * unconfined terminal too, and a chat confined where its terminal is not
 * would protect nothing.
 *
 * `env` is what the process runs with on top of the server's own: what the
 * job's terminal shell gets (`RUNHQ_JOB_ID`, `RUNHQ_READY_TOKEN`, the owner's
 * commit identity — see coderJobEnv.ts) for the job the placement was decided
 * by, plus the channel's `RUNHQ_AGENT_ID`. It rides on the placement because
 * every chat spawn reads one: a pane re-opening the job's conversation, an
 * effort change re-attaching it, a terminal take-over. When only the job's
 * launch passed it, the conversation's next process came up unlinked and
 * `runhq ready-for-review` failed with "This terminal is not linked to a
 * RunHQ job" mid-job.
 *
 * `callSource` is what the chat's model calls are attributed to: the job's,
 * or a chat with no job (coderUsageAttribution.ts).
 */
export type CoderChatPlacement =
  | { confinement: CoderConfinement | null; env: Record<string, string>; callSource: Extract<CallSource, 'job' | 'chat'> }
  | { unavailable: string };

/** What deciding a placement reads. */
export type CoderPlacementDeps = Partial<Pick<ClaudeCwdDeps, 'channelService' | 'jobService' | 'coderSandbox'>> & {
  /** The job-scoped env a job's terminal gets — see coderJobEnv.ts. */
  jobEnv?: (jobId: string) => Record<string, string>;
};

export function coderChatPlacement(
  deps: CoderPlacementDeps,
  agentId: string,
  paneJob?: ClaudeCwdJob | null,
): CoderChatPlacement {
  const job = paneJob === undefined ? deps.jobService?.listByChannel(agentId)?.[0] ?? null : paneJob;
  const channel = deps.channelService?.get(agentId);
  const projectId = channel?.projectId || job?.projectId;
  if (!deps.coderSandbox && job?.untrusted) {
    return { unavailable: 'Claude Code chat is not available for this job: it must run confined, and this server cannot confine it' };
  }
  const confinement = deps.coderSandbox ? deps.coderSandbox.confinementFor(agentId, projectId, job?.id) : null;
  const jobEnv = job?.id ? deps.jobEnv?.(job.id) ?? {} : {};
  return { confinement, env: { ...jobEnv, RUNHQ_AGENT_ID: agentId }, callSource: job ? 'job' : 'chat' };
}

/**
 * Where a chat that takes over a TERMINAL's conversation runs: wherever that
 * terminal's own coder ran — decided by the terminal's job, never by whichever
 * job a multi-job channel happens to list first.
 */
export function terminalCoderPlacement(
  deps: CoderPlacementDeps & { jobs?: { get(id: string): ClaudeCwdJob | null | undefined } },
  terminal: { agentId: string; jobId?: string | null },
): CoderChatPlacement {
  const job = terminal.jobId ? deps.jobs?.get(terminal.jobId) ?? null : null;
  // A job terminal whose job cannot be read must not fall through to "no job":
  // for an untrusted one that would be an unconfined chat.
  if (terminal.jobId && !job) return { unavailable: 'Claude Code chat is not available: this terminal\'s job could not be found' };
  return coderChatPlacement(deps, terminal.agentId, job);
}
