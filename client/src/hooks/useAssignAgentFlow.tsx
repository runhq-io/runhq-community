/**
 * useAssignAgentFlow — the one place that knows how to start a task's job.
 *
 * Nobody picks an agent (the workspace's job agent runs every job, resolved by
 * the server) and the rest has answers already: the task itself is the brief,
 * and the isolated branch follows the "Run on an isolated branch" default where
 * the project can branch. So "Start job" starts it, and the task's channel is
 * refetched so that shows without waiting for a socket round-trip.
 *
 * The coder (Claude Code or Codex, and its model) is the caller's pick when it
 * makes one (the task header's Start job menu), else the one New job would open
 * on — the person's last pick — so a one-click start never silently runs a
 * different coder than the person last chose.
 *
 * Every surface that can start a task's job shares this, so they can't drift.
 */
import { useCallback, useMemo, useRef } from 'react';
import type { NewJobCoderChoice, Todo } from '@runhq/server-protocol';
import { rememberedCoderPick, useJobStore, useProjectStore } from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';
import { useProjectGithubLinked } from './useProjectGithubLinked';
import { useDefaultTaskUseWorktree } from './useDefaultTaskUseWorktree';
import { openProjectGithubSettings } from '../lib/openProjectGithubSettings';

/** How a task's job starts beyond its agent: with the member's own browser; only they instruct it. */
export interface JobStartOptions {
  remoteBrowser?: boolean;
  /** The coder and model to run. Omitted: the person's remembered pick (New job's). */
  coder?: NewJobCoderChoice;
}

export interface AssignAgentFlow {
  /** The project has a working folder, so an isolated branch is possible. */
  worktreeAvailable: boolean;
  /** `undefined` while loading: doesn't veto the branch, to avoid a flash. */
  githubConnected: boolean | undefined;
  connectGithub: () => void;
  /** Start a job on a task with an explicit branch choice and brief (used by "create and start"). */
  startTaskJob: (todoId: string, branch: boolean, command?: string, opts?: JobStartOptions) => Promise<void>;
  unassignAgent: (todoId: string, jobId?: string, terminateJob?: boolean) => Promise<void>;
  /** Start a task's job, straight away. */
  startJob: (todo: Todo, opts?: JobStartOptions) => void;
}

export function useAssignAgentFlow({
  projectId,
  fallbackChannelId,
  onAssigned,
}: {
  projectId: string;
  /** Channel to refetch when the task itself no longer resolves one. */
  fallbackChannelId?: string;
  /** Fired once a job is started, so the caller can drop its modals. */
  onAssigned?: () => void;
}): AssignAgentFlow {
  const createJob = useJobStore((s) => s.createJob);
  const deleteJob = useJobStore((s) => s.deleteJob);
  const updateTodo = useTodoStore((s) => s.updateTodo);
  const fetchTodos = useTodoStore((s) => s.fetchTodos);
  const projects = useProjectStore((s) => s.projects);

  const worktreeAvailable = useMemo(
    () => !!projects.get(projectId)?.startingFolder,
    [projects, projectId],
  );
  const { linked, loading } = useProjectGithubLinked(projectId);
  const githubConnected = loading ? undefined : linked;
  const connectGithub = useCallback(() => openProjectGithubSettings(projectId), [projectId]);
  const worktreeDefaultOn = useDefaultTaskUseWorktree();

  // Pull the task's own channel so the assignment shows immediately.
  const refetchTaskChannel = useCallback(
    async (todoId: string) => {
      const t = useTodoStore.getState().getTodo(todoId);
      const channelId = t?.channelId ?? fallbackChannelId;
      if (channelId) await fetchTodos({ channelId, lean: true });
    },
    [fetchTodos, fallbackChannelId],
  );

  // Tasks whose start is in flight. A press while one is (a double click, or
  // presses queued behind a frozen UI) is the same start, not another job; the
  // server opens the task's existing job either way (POST /jobs).
  const starting = useRef(new Set<string>());

  const startTaskJob = useCallback(
    async (todoId: string, branch: boolean, command?: string, opts?: JobStartOptions) => {
      if (starting.current.has(todoId)) return;
      starting.current.add(todoId);
      try {
        // Creating the job starts the agent. The advance to `in_progress` is the
        // server's to make: the job emits `job:change`, which `ticketWorkStart`
        // turns into the status write.
        //
        // There is no deferred branch here any more: a task used to be able to be
        // `scheduled`/`delayed`, in which case assigning only recorded the agent
        // and the workspace's own cron tick started the job later. Recurring work
        // is an AGENT CHAT automation now — it is held in the cloud and wakes this
        // machine, which a tick on a suspended box could never do.
        const coder = opts?.coder ?? await rememberedCoderPick();
        await createJob({
          projectId,
          todoId,
          createBranch: branch,
          command,
          ...(opts?.remoteBrowser ? { remoteBrowser: true } : {}),
          ...(coder ? { coder } : {}),
        });
        await refetchTaskChannel(todoId);
      } finally {
        starting.current.delete(todoId);
      }
    },
    [createJob, projectId, refetchTaskChannel],
  );

  const unassignAgent = useCallback(
    async (todoId: string, jobId?: string, terminateJob = true) => {
      if (jobId && terminateJob) await deleteJob(jobId);
      await updateTodo(todoId, { assignedAgentId: null, jobId: null, status: 'pending' });
      await refetchTaskChannel(todoId);
    },
    [deleteJob, updateTodo, refetchTaskChannel],
  );

  const startJob = useCallback(
    (todo: Todo, opts: JobStartOptions = {}) => {
      const branch = worktreeAvailable && githubConnected !== false && worktreeDefaultOn;
      void startTaskJob(todo.id, branch, undefined, opts);
      onAssigned?.();
    },
    [worktreeAvailable, githubConnected, worktreeDefaultOn, startTaskJob, onAssigned],
  );

  return { worktreeAvailable, githubConnected, connectGithub, startTaskJob, unassignAgent, startJob };
}
