/** What a job's Preview control needs to render anything at all. */
export interface JobPreviewTarget {
  projectId?: string | null;
  gitBranch?: string | null;
  previewUrl?: string | null;
}

/**
 * Does this job have a preview affordance? A branch job previews its branch
 * through the workspace's PR-preview slot; a pre-branch legacy job may have
 * published a bare `previewUrl`. With neither, the control renders nothing —
 * and callers that give it a LABELLED row (the job ⋯ menu, on the web and in
 * the app) must know that before drawing the row, rather than be left with an
 * empty "Preview" line. One rule for both clients so it cannot drift.
 */
export function jobPreviewAvailable({ projectId, gitBranch, previewUrl }: JobPreviewTarget): boolean {
  return (!!projectId && !!gitBranch) || !!previewUrl;
}
