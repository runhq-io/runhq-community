/**
 * A job with no live session, as its pane shows it: the conversation it had.
 *
 * The job's chat is a live surface on its coder terminal, and an ended job —
 * End Session, the deployed-jobs sweep, an archive — has no terminal. Its pane
 * used to be blank, for everyone: no conversation, no Resume, nothing saying
 * why ("she couldn't see her own job"). The conversation is still on disk, so
 * it is read from there (`jobTranscriptSource`) and drawn by the same viewport
 * as the live chat, read-only; where the composer would be, one line says the
 * session has ended, beside the Resume that continues this very conversation.
 *
 * Why it ended — an archive and its reason — is the job header's to say (its
 * archived notice, with Unarchive); this does not repeat it.
 */
import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Lock, Play, Loader2 } from 'lucide-react';
import type { Job } from '@runhq/server-protocol';
import { jobTranscriptInstanceId, jobTranscriptSource, mayInstructJob, useAuthStore, useMayManageJob, type JobTranscriptResult } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { PRIMARY_BUTTON } from './users/crmControls';

/** Continuing the job — its workflow's Run control. */
export interface JobPastConversationRun {
  /** A press resumes the conversation the job's coder holds (labelled Resume), rather than starting one (Run). */
  resumes: boolean;
  onRun: () => void;
  busy: boolean;
  disabledReason?: string | undefined;
  error?: string | undefined;
}

export const JobPastConversation: React.FC<{
  job: Job;
  /** Undefined while the job's workflow has published no Run control (still loading, or none to fire). */
  run?: JobPastConversationRun | undefined;
}> = ({ job, run }) => {
  const { t } = useTranslation('jobs');
  const [read, setRead] = useState<JobTranscriptResult | null>(null);
  const me = useAuthStore((s) => s.user?.id) ?? null;
  // Resuming instructs the job: its own people or `manage_jobs`, and never another member's browser job.
  const mayManage = useMayManageJob(job) && mayInstructJob(job, me);
  const source = useMemo(
    () => (window.server?.jobs ? jobTranscriptSource(window.server.jobs, job.id, setRead) : undefined),
    [job.id],
  );

  const resume = run && mayManage ? (
    <button
      type="button"
      onClick={run.onRun}
      disabled={run.busy || !!run.disabledReason}
      title={run.disabledReason}
      className={`${PRIMARY_BUTTON} shrink-0 gap-1.5`}
    >
      {run.busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
      {run.busy ? t('runningJob') : run.resumes ? t('resumeJob') : t('runJob')}
    </button>
  ) : null;

  const footer = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]" data-testid="job-session-ended">
      <span className="min-w-0 flex-1 text-slate-300">{t('sessionEnded')}</span>
      {run?.error && <span role="alert" className="text-rose-300">{run.error}</span>}
      {resume}
    </div>
  );

  // Refused: say so and why, rather than an empty pane that reads as "nothing here".
  if (read && !read.success && read.refused) {
    return (
      <div className="h-full flex items-center justify-center p-6" data-testid="job-content-refused">
        <div className="flex max-w-md items-start gap-2 text-[13px] text-slate-300">
          <Lock className="w-4 h-4 shrink-0 mt-0.5 text-slate-400" aria-hidden />
          <span>{t('onlyOwnJobs')}</span>
        </div>
      </div>
    );
  }

  // Nothing on disk: the job's coder never held a conversation (or it was pruned).
  if (read?.success && read.coder === null) {
    return (
      <div className="h-full flex flex-col" data-testid="job-no-conversation">
        <div className="flex-1 flex items-center justify-center p-6 text-[13px] text-slate-400">
          {t('noConversation')}
        </div>
        <div className="shrink-0 border-t border-slate-700/60 bg-slate-800/40 px-4 py-2.5">{footer}</div>
      </div>
    );
  }

  if (!source) return null;
  return (
    <ClaudeCodeViewport
      instanceId={jobTranscriptInstanceId(job.id)}
      isActive
      ownerId={job.channelId ?? undefined}
      jobId={job.id}
      source={source}
      footer={footer}
    />
  );
};
