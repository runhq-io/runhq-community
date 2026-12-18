/**
 * JobLifecycleBadge — "Ending…" / "Deleting…" on a job's row while this client
 * waits for the request to answer.
 *
 * Ending a session tears down its terminals, preview and maybe its worktree;
 * deleting one erases its history. Either can take a while, and the confirm
 * dialog that started it is gone the moment it is answered (see
 * JobConfirmDialog), so without this the row would sit in the list looking
 * untouched until the job vanished or archived itself.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Loader } from 'lucide-react';
import type { JobLifecycleOp } from '@runhq/ui';

/** The words for a lifecycle request in flight (the `sidebar` namespace). */
export function lifecycleOpLabel(op: JobLifecycleOp, t: (key: string) => string): string {
  return op === 'ending' ? t('jobEnding') : t('jobDeleting');
}

export const JobLifecycleBadge: React.FC<{ op: JobLifecycleOp }> = ({ op }) => {
  const { t } = useTranslation('sidebar');
  return (
    <span
      className="shrink-0 inline-flex items-center gap-1 text-[11px] text-rose-300"
      data-testid="job-lifecycle-badge"
      role="status"
    >
      <Loader className="w-3 h-3 animate-spin" aria-hidden />
      {lifecycleOpLabel(op, t)}
    </span>
  );
};
