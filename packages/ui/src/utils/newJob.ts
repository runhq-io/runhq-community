/**
 * The "New job" dialog's decisions, shared by the web's QuickTaskModal and the
 * app's New job dialog so the two start the same job from the same form:
 * what the filed task is called, whether it gets an
 * isolated branch, and the `jobs.create` payload. Pure — the forms own their
 * state and their stores.
 */
import type { TaskPlacement } from '@runhq/server-protocol';

/** The filed task's title: the seed's, else the description's first line (80 chars), else "Untitled". */
export function newJobTaskTitle(description: string, seedTitle?: string | null): string {
  const firstLine = description.trim().split('\n')[0] ?? '';
  const derived = firstLine.length > 80 ? firstLine.slice(0, 77) + '…' : firstLine;
  return seedTitle || derived || 'Untitled';
}

/** A project's todo channel, by the same predicate every todo surface uses. */
export function findTodoChannel<C extends { type?: string | null; name?: string | null }>(channels: readonly C[]): C | undefined {
  return channels.find((ch) => ch.type === 'todo' || ((!ch.type || ch.type === 'chat') && ch.name === 'todo'));
}

/**
 * Where a ticket filed for `projectId` goes: the project's ticket list when
 * this client holds it, else the project itself — the workspace then files it
 * in the project's list (making one if the project has none). Filing never
 * waits on this client knowing the list.
 */
export function ticketPlacement<C extends { id: string; type?: string | null; name?: string | null }>(
  projectId: string,
  channels: readonly C[],
): TaskPlacement {
  const list = findTodoChannel(channels);
  return list ? { channelId: list.id, projectId } : { projectId };
}

/**
 * Whether the job runs on an isolated branch. Only meaningful for a job filed
 * as a task on a project with a working folder; until the person touches the
 * checkbox (`choice` null) it follows the server's default, and it is forced
 * off while the project's repo is known NOT to be on GitHub (`branchAllowed`).
 */
export function resolveNewJobWorktree({
  choice,
  worktreeAvailable,
  defaultOn,
  branchAllowed,
}: {
  choice: boolean | null;
  worktreeAvailable: boolean;
  defaultOn: boolean;
  branchAllowed: boolean;
}): { useWorktree: boolean; effective: boolean } {
  const useWorktree = choice ?? (worktreeAvailable && defaultOn);
  return { useWorktree, effective: worktreeAvailable && branchAllowed && useWorktree };
}

export interface NewJobPayload {
  projectId: string;
  todoId?: string;
  command?: string;
  createBranch?: boolean;
  remoteBrowser?: boolean;
}

/**
 * The `jobs.create` payload.
 *
 * The description goes as `command` ONLY when there is no backing task: a job
 * without one would otherwise start with an empty objective. With a task, its
 * description already is the seed, and a `command` would repeat it as a
 * "## Command" block. `createBranch` only with a task. No agent: the server runs
 * every job on the workspace's job agent.
 */
export function buildNewJobPayload({
  projectId,
  todoId,
  description,
  createBranch,
  remoteBrowser,
}: {
  projectId: string;
  todoId: string | null | undefined;
  description: string;
  createBranch: boolean;
  remoteBrowser: boolean;
}): NewJobPayload {
  const trimmed = description.trim();
  return {
    projectId,
    ...(todoId ? { todoId } : {}),
    ...(!todoId && trimmed ? { command: trimmed } : {}),
    ...(todoId && createBranch ? { createBranch: true } : {}),
    ...(remoteBrowser ? { remoteBrowser: true } : {}),
  };
}
