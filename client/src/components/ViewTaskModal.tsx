/**
 * ViewTaskModal — the page-level "View Task" dialog.
 *
 * The task detail panel lives inside TodoView, which on desktop only mounts when
 * the project's Todo tab is active. That coupling is why a job's "View Task"
 * link used to navigate to the Todo tab (deselecting the job and yanking the
 * user off the page) just to surface the modal — then closing it had to navigate
 * back via a `fromJob` return param.
 *
 * This standalone modal breaks that coupling, exactly like CreateTodoModal does
 * for "New Task": it is mounted once at the page level (ServerPage) and renders
 * whenever `todoStore.viewTaskRequest` is set. Because TodoModalShell renders
 * through a body portal, the task opens ABOVE whatever tab is active — the job
 * stays mounted behind it and closing simply clears the request, returning the
 * user to exactly where they were. No navigation in either direction.
 *
 * This modal is a full task surface, not a read-only preview: the Deploy tab's
 * "Ticket created" button opens brand-new, UNASSIGNED tickets through it, and a
 * job's Details and Comments open assigned ones. What it shows is
 * {@link useTaskDetail}, the same panel the Jobs tool shows in its main pane.
 */
import React from 'react';
import { TodoModalShell } from './TodoModalShell';
import { useTaskDetail } from './TaskDetail';

export const ViewTaskModal: React.FC<{
  todoId: string;
  isAdmin: boolean;
  onClose: () => void;
}> = ({ todoId, isAdmin, onClose }) => {
  // Starting an agent hands the task off, so the modal closes.
  const { panel, overlays } = useTaskDetail({ todoId, isAdmin, onClose, onStarted: onClose });
  // The task may vanish while open (deleted elsewhere): no empty shell.
  if (!panel) return null;
  return (
    <>
      <TodoModalShell open onClose={onClose}>{panel}</TodoModalShell>
      {overlays}
    </>
  );
};

export default ViewTaskModal;
