/**
 * CreateTodoModal — the page-level "New Task" dialog.
 *
 * The new-task form lives inside TodoView, which on desktop only mounts when
 * the project's Todo tab is active. That coupling is why the Ctrl+Shift+K
 * shortcut used to force-switch you to the Todo tab just to surface the modal.
 *
 * This standalone modal breaks that coupling: it is mounted once at the page
 * level (ServerPage), exactly like QuickTaskModal does for "New Job", and
 * renders whenever `todoStore.createTaskRequest` is set. Because TodoModalShell
 * renders through a body portal, it appears above whatever tab is active — so
 * the shortcut just opens it and the user stays where they are.
 *
 * Post-create there is NO navigation in either path:
 *   - Create only        → stay put (close the modal, no navigation).
 *   - Create & Assign    → a job is started for the task, but the user stays
 *                          where they are — the modal closes and the job runs
 *                          in the background.
 *
 * Everything the form needs (createTodo, createJob, the agent list, the
 * channel's default visibility) is read from the shared stores by channelId,
 * so no TodoView state is required.
 */
import React, { useCallback, useMemo, useState } from 'react';
import type { TodoAttachment, TodoVisibility } from '@runhq/server-protocol';
import {
  useJobStore,
  useProjectStore,
  useChannelStore,
} from '@runhq/ui';
import { useTodoStore } from '../stores/todoStore';
import { TodoModalShell } from './TodoModalShell';
import { CreateTodoPanel } from './CreateTodoPanel';
import { DiscardCreateTodoConfirm } from './DiscardCreateTodoConfirm';
import { useProjectGithubLinked } from '../hooks/useProjectGithubLinked';
import { openProjectGithubSettings } from '../lib/openProjectGithubSettings';
import { inferAgentTask } from './TodoView.helpers';
import { discardFormDraft } from '../stores/formDraftSync';

export const CreateTodoModal: React.FC<{
  channelId: string;
  initialDescription?: string;
  isAdmin: boolean;
  onClose: () => void;
}> = ({ channelId, initialDescription = '', isAdmin, onClose }) => {
  const channel = useChannelStore((s) => s.channels.get(channelId));
  const projects = useProjectStore((s) => s.projects);

  const [dirty, setDirty] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);

  const projectId = channel?.projectId || channel?.categoryId || '';
  const projectName = useMemo(
    () => (projectId ? projects.get(projectId)?.name : undefined),
    [projectId, projects],
  );
  const defaultVisibility: TodoVisibility = channel?.todoConfig?.defaultVisibility ?? 'private';

  // A worktree needs a working folder to branch from — that's the only hard
  // requirement (the PR step is a GitHub-only bonus the server adds when the
  // repo is connected, and gracefully skips otherwise). So gate the checkbox on
  // the project having a startingFolder, not on a GitHub link. Projects with no
  // working folder (nothing to branch) don't show it.
  const worktreeAvailable = !!projects.get(projectId)?.startingFolder;
  // The isolated-branch checkbox is only useful when the repo is connected to
  // GitHub (that's where the PR for review goes). Surface the connection state
  // so the panel can disable + explain the option when it isn't. `undefined`
  // while loading keeps the checkbox enabled to avoid a disabled flash.
  const { linked: githubLinked, loading: githubLoading } = useProjectGithubLinked(projectId);
  const githubConnected = githubLoading ? undefined : githubLinked;

  // ESC / X route here so an in-progress draft prompts a confirmation instead
  // of being dropped — same gate as TodoView. A backdrop click only closes an
  // empty form: with a draft it is an accident, not a request to discard.
  const requestClose = useCallback(() => {
    if (dirty) {
      setDiscardOpen(true);
      return;
    }
    onClose();
  }, [dirty, onClose]);

  const handleCreate = useCallback(
    async (
      title: string | undefined,
      description?: string,
      attachments?: TodoAttachment[],
      visibility?: TodoVisibility,
      useWorktree?: boolean,
    ) => {
      const newTodoId = await useTodoStore.getState().createTodo({
        channelId, title, description, attachments, visibility, useWorktree,
      });
      // Not created (e.g. the workspace is unreachable): the form stays open
      // with what was typed.
      if (!newTodoId) return false;
      // Plain create → stay where you are.
      onClose();
      return true;
    },
    [channelId, onClose],
  );

  const handleCreateAndAssign = useCallback(
    async (
      title: string | undefined,
      description?: string,
      attachments?: TodoAttachment[],
      visibility?: TodoVisibility,
      useWorktree?: boolean,
    ) => {
      const todoStore = useTodoStore.getState();
      const newTodoId = await todoStore.createTodo({
        channelId, title, description, attachments, visibility, useWorktree,
      });

      // Not created (e.g. the workspace is unreachable): the form stays open
      // with what was typed.
      if (!newTodoId) return false;
      // The form is done the moment the task exists. Assignment (if any)
      // happens below in the background — not awaited, so the form's draft is
      // cleared now rather than once a slow job start (worktree setup) settles.
      onClose();

      const { command } = inferAgentTask(title, description);

      // Regular task → start a job immediately, but keep the user where they
      // are — no jump to the new job. The job's creation is what advances the
      // ticket to `in_progress`; the server owns that transition (see
      // server/src/services/ticketWorkStart.ts).
      void (async () => {
        await useJobStore.getState().createJob({
          projectId,
          todoId: newTodoId,
          createBranch: !!useWorktree,
          command,
        });
        await todoStore.fetchTodos({ channelId, lean: true });
      })().catch((err) => console.error('[CreateTodoModal] Failed to start the assigned job:', err));
      return true;
    },
    [channelId, projectId, onClose],
  );

  if (!channel) return null;

  return (
    <>
      <TodoModalShell open fitContent onClose={requestClose} backdropCloses={!dirty}>
        <CreateTodoPanel
          onClose={requestClose}
          onCreate={handleCreate}
          onCreateAndAssign={isAdmin ? handleCreateAndAssign : undefined}
          initialDescription={initialDescription}
          projectName={projectName}
          projectId={projectId}
          defaultVisibility={defaultVisibility}
          worktreeAvailable={worktreeAvailable}
          githubConnected={githubConnected}
          onConnectGithub={() => { openProjectGithubSettings(projectId); onClose(); }}
          onDirtyChange={setDirty}
        />
      </TodoModalShell>
      {discardOpen && (
        <DiscardCreateTodoConfirm
          onCancel={() => setDiscardOpen(false)}
          onConfirm={() => { discardFormDraft('todo'); onClose(); }}
        />
      )}
    </>
  );
};

export default CreateTodoModal;
