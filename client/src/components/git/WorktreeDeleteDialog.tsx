import React, { useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { RepoWorktreeTask } from '@runhq/server-protocol';
import { formatBytes } from '../../utils/formatBytes';
import { ButtonSpinner, DANGER_BUTTON, Dialog, DialogError, SECONDARY_BUTTON } from '../dialog/Dialog';

/** What the dialog needs of a worktree — the Git tab's row and the Storage survey's row both have it. */
export interface DeletableWorktree {
  branch: string;
  task: RepoWorktreeTask | null;
  sizeBytes: number | null;
}

/**
 * Confirmation dialog for permanently deleting one or more worktrees. Lists what
 * will be removed (task title + branch) and the combined disk size reclaimed,
 * and warns that the local branch and any unpushed commits go too. It owns its
 * in-flight state; the parent closes it on full success and feeds an `error` to
 * keep it open (with the reason) when a delete is refused or partially fails.
 *
 * Shared by the Git tab's worktree list and the Storage section, so the
 * product warns about the same loss in the same words wherever a worktree is
 * discarded by hand.
 */
export const WorktreeDeleteDialog: React.FC<{
  worktrees: DeletableWorktree[];
  totalBytes: number;
  hasUnknownSize: boolean;
  error: string | null;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}> = ({ worktrees, totalBytes, hasUnknownSize, error, onConfirm, onCancel }) => {
  const [isDeleting, setIsDeleting] = useState(false);
  const count = worktrees.length;
  const one = count === 1;
  const sizeLabel = `${formatBytes(totalBytes)}${hasUnknownSize ? '+' : ''}`;
  const handleDelete = async () => {
    setIsDeleting(true);
    try {
      await onConfirm();
    } finally {
      setIsDeleting(false);
    }
  };
  return (
    <Dialog
      title={`Delete ${count} worktree${one ? '' : 's'}?`}
      onClose={onCancel}
      busy={isDeleting}
      footer={
        <>
          <button type="button" onClick={onCancel} disabled={isDeleting} className={SECONDARY_BUTTON}>Cancel</button>
          <button type="button" onClick={() => void handleDelete()} disabled={isDeleting} className={DANGER_BUTTON}>
            {isDeleting ? <ButtonSpinner /> : <Trash2 className="h-3.5 w-3.5" aria-hidden />}
            {isDeleting ? 'Deleting…' : `Delete ${one ? 'worktree' : `${count} worktrees`}`}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm leading-relaxed text-slate-300">
          Removes {one ? 'it and its local branch' : 'them and their local branches'} from the workspace, freeing
          about <span className="font-medium text-slate-100">{sizeLabel}</span>. Unpushed commits are lost — this
          can’t be undone.
        </p>
        <ul className="max-h-48 divide-y divide-slate-700/60 overflow-y-auto rounded-lg border border-slate-700/70">
          {worktrees.map((w) => (
            <li key={w.branch} className="flex items-center gap-3 px-3.5 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-slate-200">{w.task ? w.task.title : w.branch}</span>
                {w.task && <span className="block truncate font-mono text-xs text-slate-400">{w.branch}</span>}
              </span>
              {w.sizeBytes != null && (
                <span className="shrink-0 text-xs tabular-nums text-slate-400">{formatBytes(w.sizeBytes)}</span>
              )}
            </li>
          ))}
        </ul>
        {error && <DialogError>{error}</DialogError>}
      </div>
    </Dialog>
  );
};
