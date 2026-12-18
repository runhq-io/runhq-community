/**
 * Multi-selection in the Jobs list — the click rules every file manager and
 * mail client share, so a hand that knows them knows this list:
 *
 *   - click            → opens the job; any multi-selection is dropped and the
 *                        clicked row becomes the anchor for a later Shift-click
 *   - Ctrl/⌘-click     → adds or removes one row, without opening it. The job
 *                        that is open counts as already selected the first
 *                        time, so "open one, Ctrl-click another" selects both
 *   - Shift-click      → selects every row on screen from the anchor to the
 *                        clicked one (replacing the selection; with Ctrl/⌘ as
 *                        well, adding to it). The anchor stays put, so a
 *                        second Shift-click re-draws the range from it
 *
 * Ranges run over the rows ON SCREEN, in their on-screen order (`visible`): a
 * row folded into a collapsed group or hidden by a filter is not between two
 * rows you can see, and must not be swept up by a range drawn across them.
 */

export interface JobSelection {
  /** The selected rows. Empty: no multi-selection; the open job alone is "selected". */
  readonly ids: ReadonlySet<string>;
  /** Where the next Shift-click range starts from. */
  readonly anchor: string | null;
}

export const EMPTY_JOB_SELECTION: JobSelection = { ids: new Set(), anchor: null };

export interface JobClickModifiers {
  /** Shift held. */
  range: boolean;
  /** Ctrl (or ⌘ on a Mac) held. */
  toggle: boolean;
}

/** Ctrl on Windows/Linux, ⌘ on a Mac — the platform's "one more" modifier. */
export function clickModifiers(e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): JobClickModifiers {
  return { range: e.shiftKey, toggle: e.ctrlKey || e.metaKey };
}

export interface JobClickResult {
  selection: JobSelection;
  /** A plain click: open the clicked job. A modified click only selects. */
  open: boolean;
}

/**
 * The selection after a click on `jobId`.
 *
 * @param openJobId the job open beside the list, if it is one of `visible`
 * @param visible   the job rows on screen, top to bottom
 */
export function clickJob(
  current: JobSelection,
  jobId: string,
  mods: JobClickModifiers,
  openJobId: string | null,
  visible: readonly string[],
): JobClickResult {
  if (!mods.range && !mods.toggle) {
    return { selection: { ids: new Set(), anchor: jobId }, open: true };
  }
  const openOnScreen = openJobId != null && visible.includes(openJobId) ? openJobId : null;
  // What a modified click builds on: the selection, or — before there is one —
  // the open job, which is what the list was showing as selected.
  const base = current.ids.size > 0 ? current.ids : new Set(openOnScreen ? [openOnScreen] : []);

  if (mods.range) {
    const anchor = current.anchor != null && visible.includes(current.anchor) ? current.anchor : openOnScreen ?? jobId;
    const from = visible.indexOf(anchor);
    const to = visible.indexOf(jobId);
    const range = from === -1 || to === -1
      ? [jobId]
      : visible.slice(Math.min(from, to), Math.max(from, to) + 1);
    const ids = new Set(mods.toggle ? [...base, ...range] : range);
    return { selection: { ids, anchor }, open: false };
  }

  const ids = new Set(base);
  if (ids.has(jobId)) ids.delete(jobId); else ids.add(jobId);
  return { selection: { ids, anchor: jobId }, open: false };
}

/**
 * The selected rows still on screen, in on-screen order. A selected row that
 * left the list (archived, deleted, filtered away) is no longer acted on.
 */
export function selectedOnScreen(selection: JobSelection, visible: readonly string[]): string[] {
  if (selection.ids.size === 0) return [];
  return visible.filter((id) => selection.ids.has(id));
}
