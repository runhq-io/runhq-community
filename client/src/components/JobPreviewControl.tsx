import React from 'react';
import { Eye } from 'lucide-react';
import { PrPreviewButton } from './pr/PrPreviewButton';
import { withPreviewUrl } from '../utils/proxyUrl';

/**
 * "Run this work in a live preview" — the one preview affordance shared by every
 * surface that shows a unit of work: the job header (JobView) and the task
 * detail panel (TodoDetailPanel, i.e. the View Task modal).
 *
 * A branch job's preview IS the PR preview for that branch, so this delegates to
 * the very same {@link PrPreviewButton} the Pull Requests tab mounts — start /
 * stop, live status, logs, and the single-preview-slot takeover notices all come
 * for free, and stay identical everywhere. Only the pre-branch legacy case (a
 * job that published a bare `previewUrl` without a git branch) needs its own
 * affordance, and it lives here so both surfaces get it too.
 *
 * Both preview paths MUST go through `toProxyUrl` (here `withPreviewUrl`, which
 * also signs this browser in where needed): a workspace-local
 * `http://localhost:<port>` resolves only inside the workspace container, so
 * handing it to the browser points the viewer at their own machine.
 */
// The availability rule is shared with the app's job ⋯ menu (`@runhq/ui`).
export { jobPreviewAvailable } from '@runhq/ui';
export type { JobPreviewTarget } from '@runhq/ui';

export const JobPreviewControl: React.FC<{
  /** Project the work belongs to — the preview slot is keyed by (project, branch). */
  projectId?: string | null;
  /** Branch under preview. Absent for non-git jobs, which fall back below. */
  gitBranch?: string | null;
  /** Legacy per-job preview URL (workspace-local), for jobs with no branch. */
  previewUrl?: string | null;
  /**
   * The job this control sits on. A "notify me when the slot frees" watch made
   * from here records it, so the eventual notification deep-links the user
   * back to this job — the place they wanted to preview from.
   */
  jobId?: string | null;
}> = ({ projectId, gitBranch, previewUrl, jobId }) => {
  if (projectId && gitBranch) {
    return <PrPreviewButton projectId={projectId} branch={gitBranch} jobId={jobId ?? null} />;
  }

  if (!previewUrl) return null;

  return (
    <button
      type="button"
      // Opened from a handler, not an <a href>: the proxied URL carries the
      // workspace session token, and putting it in the DOM means "Copy Link
      // Address" hands that credential to whoever the link is pasted to.
      onClick={() => withPreviewUrl(previewUrl, (url) => window.open(url, '_blank', 'noopener,noreferrer'))}
      className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors"
      title="Open preview"
    >
      <Eye className="w-4 h-4" />
    </button>
  );
};

export default JobPreviewControl;
