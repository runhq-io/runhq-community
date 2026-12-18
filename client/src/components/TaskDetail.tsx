/**
 * Everything a job's details need, for wherever they are shown: over the page
 * (ViewTaskModal) or as the main pane of the Jobs tool (a job not started yet).
 * Read from the shared stores by id, and sharing `useAssignAgentFlow`, so both
 * surfaces are the same panel and behave identically.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { isTerminalStatus } from '@runhq/server-protocol';
import {
  useAgentEntityList,
  useConnectionStore,
  useJobStore,
  useProjectStore,
} from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';
import { TodoDetailPanel } from './TodoDetailPanel';
import { TerminateJobPrompt, isJobSessionLive } from './TerminateJobPrompt';
import { todoStatusMeta, type DeployEnvLite } from './TodoView.constants';
import { useServerMemberMap } from '../hooks/useServerMemberMap';
import { useAssignAgentFlow, type JobStartOptions } from '../hooks/useAssignAgentFlow';
import { useServerHomeNav } from '../pages/useServerHomeNav';

export interface TaskDetail {
  /** Null until the row exists (a task older than hydration is fetched), or once it is gone. */
  panel: React.ReactNode;
  /** The dialogs the panel raises; they belong outside any modal shell around it. */
  overlays: React.ReactNode;
}

export function useTaskDetail({ todoId, isAdmin, onClose, onStarted, onSelectTodo }: {
  todoId: string;
  isAdmin: boolean;
  onClose: () => void;
  /** An agent was handed the task. */
  onStarted?: () => void;
  onSelectTodo?: (todoId: string) => void;
}): TaskDetail {
  const todo = useTodoStore((s) => s.todos.get(todoId));
  const updateTodo = useTodoStore((s) => s.updateTodo);
  const ensureTodoBody = useTodoStore((s) => s.ensureTodoBody);
  useEffect(() => { if (!todo) void ensureTodoBody(todoId); }, [todo, todoId, ensureTodoBody]);
  const requestViewTask = useTodoStore((s) => s.requestViewTask);
  const allTodos = useTodoStore((s) => s.todos);
  const endJob = useJobStore((s) => s.endJob);

  const wsId = useConnectionStore((s) => s.serverId);
  const homeNav = useServerHomeNav(wsId ?? undefined);
  const agents = useAgentEntityList();
  const projects = useProjectStore((s) => s.projects);

  const projectId = todo?.projectId ?? '';
  const environments = useMemo(
    () => (projects.get(projectId)?.deployConfig?.environments ?? []) as DeployEnvLite[],
    [projects, projectId],
  );

  const memberMap = useServerMemberMap(wsId);
  const memberNameMap = useMemo(
    () => new Map(Array.from(memberMap, ([id, v]) => [id, v.name])),
    [memberMap],
  );

  // Mark the status first, then — only when the task has a live job and the new
  // status is terminal — ask whether to also close that job.
  const [terminateJobPrompt, setTerminateJobPrompt] =
    useState<{ jobId: string; statusLabel: string } | null>(null);
  const handleStatusChange = useCallback(
    (id: string, newStatus: string) => {
      updateTodo(id, { status: newStatus });
      const t = useTodoStore.getState().getTodo(id);
      if (t?.jobId && isTerminalStatus(newStatus) && isJobSessionLive(useJobStore.getState().jobs.get(t.jobId))) {
        setTerminateJobPrompt({ jobId: t.jobId, statusLabel: todoStatusMeta(newStatus, environments).label });
      }
    },
    [updateTodo, environments],
  );

  const { startJob, unassignAgent } = useAssignAgentFlow({
    projectId,
    onAssigned: onStarted,
  });

  const handleAssign = useCallback(
    (id: string, opts?: JobStartOptions) => {
      const t = useTodoStore.getState().getTodo(id);
      if (t) startJob(t, opts);
    },
    [startJob],
  );

  const findTodoByCanonicalId = useCallback(
    (canonicalTaskId: string) =>
      Array.from(allTodos.values()).find((t) => t.canonicalTaskId === canonicalTaskId),
    [allTodos],
  );

  return {
    panel: todo ? (
      <TodoDetailPanel
        todo={todo}
        agents={agents}
        isAdmin={isAdmin}
        memberNameMap={memberNameMap}
        onClose={onClose}
        onSelectJob={(jobId) => {
          if (projectId) homeNav?.onOpenJobById(projectId, jobId);
          onClose();
        }}
        onAssign={isAdmin ? handleAssign : undefined}
        onUnassign={isAdmin ? unassignAgent : undefined}
        onStatusChange={handleStatusChange}
        onSelectTodo={onSelectTodo ?? ((id) => requestViewTask(id))}
        findTodoByCanonicalId={findTodoByCanonicalId}
      />
    ) : null,
    overlays: (
      <>
        {terminateJobPrompt && (
          <TerminateJobPrompt
            statusLabel={terminateJobPrompt.statusLabel}
            onKeepRunning={() => setTerminateJobPrompt(null)}
            onCloseJob={() => { void endJob(terminateJobPrompt.jobId); setTerminateJobPrompt(null); }}
          />
        )}
      </>
    ),
  };
}
