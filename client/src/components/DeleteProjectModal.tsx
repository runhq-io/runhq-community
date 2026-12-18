import React, { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Trash2 } from 'lucide-react';
import { ButtonSpinner, DANGER_BUTTON, Dialog, DialogError, SECONDARY_BUTTON, TypeToConfirm } from './dialog/Dialog';

interface DeleteProjectModalProps {
  projectName: string;
  /**
   * Perform the delete. Resolving means the project is gone (the caller closes
   * the modal); rejecting surfaces the error inline and keeps the modal open,
   * so a server-side rejection (name mismatch, missing permission) is visible
   * instead of looking like a successful delete.
   */
  onConfirm: (confirmedName: string) => Promise<void>;
  onCancel: () => void;
}

/**
 * Type-the-name confirmation for deleting a project.
 *
 * Deleting a project is irreversible and removes its channels, jobs and todos
 * with it, so it gets the same friction as deleting a server
 * ({@link DeleteServerModal}) rather than a one-click confirm: the user must
 * reproduce the project's name. The server enforces the same rule
 * (`DELETE /api/tanks/:id` requires a matching `name`), so this dialog is the
 * humane half of the contract, not the whole of it.
 *
 * Shared by every project-delete entry point — the server-settings Projects
 * list, the project Danger Zone, the dashboard tile and the sidebar context
 * menu — so the friction cannot be bypassed by taking a different route.
 */
export const DeleteProjectModal: React.FC<DeleteProjectModalProps> = ({
  projectName,
  onConfirm,
  onCancel,
}) => {
  const { t } = useTranslation('projects');
  const [confirmInput, setConfirmInput] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Mirror the server's comparison exactly (trim both sides, case-sensitive)
  // so the button never enables on input the server would reject.
  const canDelete = confirmInput.trim() === projectName.trim();

  const handleDelete = async () => {
    if (!canDelete || isDeleting) return;
    setIsDeleting(true);
    setError(null);
    try {
      await onConfirm(confirmInput.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : t('deleteFailed', 'Failed to delete project'));
      setIsDeleting(false);
    }
  };

  return (
    <Dialog
      title={t('deleteProject')}
      onClose={onCancel}
      busy={isDeleting}
      role="alertdialog"
      layer="raised"
      onSubmit={() => void handleDelete()}
      footer={
        <>
          <button type="button" onClick={onCancel} disabled={isDeleting} className={SECONDARY_BUTTON}>
            {t('cancel')}
          </button>
          <button type="submit" disabled={isDeleting || !canDelete} className={DANGER_BUTTON}>
            {isDeleting ? <ButtonSpinner /> : <Trash2 className="h-3.5 w-3.5" aria-hidden />}
            {isDeleting ? t('deleting') : t('deleteProject')}
          </button>
        </>
      }
    >
      <div className="space-y-5">
        <p className="text-sm leading-relaxed text-slate-300">{t('deleteConfirmation', { name: projectName })}</p>
        <TypeToConfirm
          prompt={<Trans i18nKey="deleteTypePrompt" ns="projects" values={{ name: projectName }} components={{ strong: <strong /> }} />}
          label={t('deleteTypePromptLabel', 'Project name')}
          expected={projectName}
          value={confirmInput}
          onChange={setConfirmInput}
          disabled={isDeleting}
        />
        {error && <DialogError>{error}</DialogError>}
      </div>
    </Dialog>
  );
};
