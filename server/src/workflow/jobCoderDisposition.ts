/**
 * What a run of a job's workflow will do with the job's coder: resume the
 * conversation it already holds, or start one.
 *
 * The run decides this per terminal node, at run time, in
 * `TerminalNodeExecutor.resolveCoder` — the session pinned to the task, looked
 * up with the node's working directory as the hint. This answers the same
 * question BEFORE the run, from the same inputs, so a Run control can say
 * "Resume" only when a press will in fact resume: a label decided any other
 * way (a marker file, "has this job run before?", the job's status) is exactly
 * the kind of guess `migrateClaudeStartOrResume.ts` had to undo.
 *
 * The graph is read whole rather than walked from a trigger: a job's coder is
 * one node, and whichever entry point fires, a coder that can resume will.
 */

import type { WorkflowDefinition, JobCoderDisposition } from '@runhq/server-protocol';
import type { CoderKind, CoderSessionRef } from './executors/liveCoderDelivery.js';
import { coderWorkingDir } from './executors/terminal.js';
import { coderNodesOf } from './coderNodes.js';

export type { JobCoderDisposition };

/** The slice of a job the answer depends on — what `$job` carries into a run. */
export interface JobCoderDispositionJob {
  id: string;
  todoId?: string | null;
  gitWorktreePath?: string | null;
  projectPath?: string | undefined;
  coderLaunchMode?: 'chat' | 'terminal';
}

/**
 * Resolves the session a coder of `kind` can resume for the task, or null to
 * start. `launchMode` is the job's: a chat-owned claude resumes over the
 * owner's transcripts only (see wireWorkflowSubsystem), so the answer for a
 * chat job must come from that store, not the terminal's.
 */
export type JobCoderSessionResolver = (
  kind: CoderKind,
  ref: CoderSessionRef,
  launchMode: 'chat' | 'terminal',
) => string | null;

/** The conversation a job's coder holds: which coder, and its session (a Claude session id, a Codex thread id). */
export interface JobCoderConversation {
  kind: CoderKind;
  sessionId: string;
}

/**
 * The conversation a job's coder already holds — the one a run resumes — or
 * null when none of its coder nodes holds one (a run would start). The same
 * lookup the run makes, so a job's past conversation is found (to read it once
 * the job has ended) exactly where its next run would resume it.
 */
export function jobCoderConversation(
  definition: WorkflowDefinition,
  job: JobCoderDispositionJob,
  resolve: JobCoderSessionResolver,
): JobCoderConversation | null {
  // Same fallback as the run context: a job with no ticket is its own task.
  const taskId = job.todoId ?? job.id;
  const launchMode = job.coderLaunchMode ?? 'terminal';
  const jobCtx = {
    gitWorktreePath: job.gitWorktreePath ?? undefined,
    projectPath: job.projectPath,
  };
  for (const node of coderNodesOf(definition)) {
    const kind = node.data.liveCoder.kind;
    const cwd = coderWorkingDir(node.data.cwd, jobCtx);
    const sessionId = resolve(kind, { taskId, cwd }, launchMode);
    if (sessionId !== null) return { kind, sessionId };
  }
  return null;
}

export function jobCoderDisposition(
  definition: WorkflowDefinition,
  job: JobCoderDispositionJob,
  resolve: JobCoderSessionResolver,
): JobCoderDisposition | null {
  const coderNodes = coderNodesOf(definition);
  if (coderNodes.length === 0) return null;
  const held = jobCoderConversation(definition, job, resolve);
  if (held) return { kind: held.kind, resumes: true };
  return { kind: coderNodes[0]!.data.liveCoder.kind, resumes: false };
}
