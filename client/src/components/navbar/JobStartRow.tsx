/**
 * JobStartRow — a job this client is starting, in the Jobs list before the
 * job exists (see @runhq/ui jobStarts).
 *
 * The New job dialog closes the moment Start is pressed; this row is what the
 * list shows meanwhile: the task title and "Starting…". When the job exists
 * its real row replaces this one. A start that failed stays, saying why, with
 * Retry — and Edit (back into the dialog) while no task has been filed for it.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Loader, X } from 'lucide-react';
import { dismissJobStart, editJobStart, retryJobStart, type JobStart } from '@runhq/ui';
import { RUNHQ_FONT_SIZE } from '../../constants';

export const JobStartRow: React.FC<{ start: JobStart }> = ({ start }) => {
  const { t } = useTranslation('sidebar');
  if (start.state === 'starting') {
    return (
      <li data-testid="job-start-row" aria-busy className="mx-1.5 flex items-center gap-2 px-2.5 py-1.5 rounded-md text-slate-300">
        <Loader className="w-3.5 h-3.5 shrink-0 animate-spin text-slate-400" aria-hidden />
        <span className="truncate flex-1 opacity-70" style={{ fontSize: RUNHQ_FONT_SIZE }}>{start.title}</span>
        <span role="status" className="shrink-0 text-[11px] text-slate-400">{t('jobStarting')}</span>
      </li>
    );
  }
  return (
    <li data-testid="job-start-row" className="mx-1.5 px-2.5 py-1.5 rounded-md bg-rose-950/40">
      <div className="flex items-center gap-2">
        <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-300" aria-hidden />
        <span className="truncate flex-1 text-slate-200" style={{ fontSize: RUNHQ_FONT_SIZE }}>{start.title}</span>
        <button
          type="button"
          onClick={() => dismissJobStart(start.key)}
          aria-label={t('jobStartDismiss')}
          title={t('jobStartDismiss')}
          className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      <p role="alert" className="mt-0.5 pl-[22px] text-xs text-rose-300">{start.error}</p>
      <div className="mt-1 flex items-center gap-1.5 pl-[22px]">
        <button
          type="button"
          onClick={() => retryJobStart(start.key)}
          className="h-6 rounded-md bg-slate-700 px-2 text-xs font-medium text-slate-100 hover:bg-slate-600"
        >
          {t('jobStartRetry')}
        </button>
        {start.editable && (
          <button
            type="button"
            onClick={() => editJobStart(start.key)}
            className="h-6 rounded-md px-2 text-xs font-medium text-slate-300 hover:bg-slate-700 hover:text-slate-100"
          >
            {t('jobStartEdit')}
          </button>
        )}
      </div>
    </li>
  );
};
