/**
 * TaskContextMenu — the right-click menu for a job with no agent run (a row in
 * Pending, or a task row in Archived). The counterpart of `JobContextMenu`,
 * drawn the same way (portal, clamped to the viewport, `CtxBtn` items), and
 * offering what the task pane's [⋯] menu offers for the same rows:
 *
 *   - Archive / Unarchive → admins (same gate as the task pane)
 *   - Delete              → the task's creator, `manage_todos`, or an admin —
 *                           the server's own rule (`DELETE /api/todos/:id`);
 *                           confirmed through the shared `JobConfirmDialog`
 *
 * With nothing the viewer may do, the host never opens it.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { deleteTaskConfirm, useAuthStore, useHasPermission, useIsAdmin, type JobConfirm } from '@runhq/ui';
import { Archive, ArchiveRestore, Trash2 } from 'lucide-react';
import { useTodoStore } from '../../stores/todoStore';
import { CtxBtn } from '../sidebar/JobContextMenu';
import { JobConfirmDialog } from '../sidebar/JobConfirmDialog';

export interface TaskContextMenuTarget {
  x: number;
  y: number;
  todoId: string;
}

export interface TaskRowRights { me: string | null; admin: boolean; manageTodos: boolean }

/** The viewer's rights over task rows, read once per list. */
export function useTaskRowRights(): TaskRowRights {
  const me = useAuthStore((s) => s.user?.id) ?? null;
  const admin = useIsAdmin();
  const manageTodos = useHasPermission('manage_todos');
  return { me, admin, manageTodos };
}

/** What those rights allow on one task: the items the menu draws. */
export function taskRowActions(rights: TaskRowRights, createdBy: string | null | undefined): { archive: boolean; remove: boolean } {
  return {
    archive: rights.admin,
    remove: rights.admin || rights.manageTodos || (!!rights.me && createdBy === rights.me),
  };
}

export const TaskContextMenu: React.FC<{ target: TaskContextMenuTarget; onClose: () => void }> = ({ target, onClose }) => {
  const { t } = useTranslation('sidebar');
  const task = useTodoStore((s) => s.todos.get(target.todoId));
  const may = taskRowActions(useTaskRowRights(), task?.createdBy);
  const [confirm, setConfirm] = useState<JobConfirm | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: target.x, top: target.y });
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const margin = 8;
    setPos({
      left: target.x + width + margin > window.innerWidth ? Math.max(margin, window.innerWidth - width - margin) : target.x,
      top: target.y + height + margin > window.innerHeight ? Math.max(margin, window.innerHeight - height - margin) : target.y,
    });
  }, [target.x, target.y, target.todoId]);

  // Gone while the menu was open (deleted elsewhere): nothing left to act on.
  const gone = !task && !confirm;
  useEffect(() => { if (gone) onClose(); }, [gone, onClose]);

  return createPortal(
    <>
      {!confirm && task && (
        <>
          <div className="fixed inset-0 z-50" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
          <div
            ref={menuRef}
            role="menu"
            className="fixed bg-slate-800 rounded-xl shadow-xl border border-slate-700 py-1.5 z-50 min-w-[11rem]"
            style={{ left: pos.left, top: pos.top }}
          >
            {may.archive && (task.isArchived ? (
              <CtxBtn
                icon={<ArchiveRestore className="w-3.5 h-3.5" />}
                label="Unarchive"
                onClick={() => { void useTodoStore.getState().updateTodo(task.id, { isArchived: false }); onClose(); }}
              />
            ) : (
              <CtxBtn
                icon={<Archive className="w-3.5 h-3.5" />}
                label="Archive"
                onClick={() => { void useTodoStore.getState().updateTodo(task.id, { isArchived: true }); onClose(); }}
              />
            ))}
            {may.remove && (
              <CtxBtn
                icon={<Trash2 className="w-3.5 h-3.5" />}
                label="Delete"
                danger
                onClick={() => setConfirm(deleteTaskConfirm(task.id, t))}
              />
            )}
          </div>
        </>
      )}
      {confirm && <JobConfirmDialog confirm={confirm} onDone={onClose} />}
    </>,
    document.body,
  );
};
