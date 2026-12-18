/**
 * Durable, per-job memory of the right-side tab the user last *explicitly*
 * chose (Graph, a terminal, Browser, SSH, ...). This is what makes the job UI
 * honor "show the last viewed tab" across browser sessions: a job the user has
 * never customized opens on the chat+graph default, while a job where they
 * explicitly switched tabs reopens on that tab.
 *
 * Only user-gesture selections are written here — programmatic reconciliation
 * (initial default, redirect-when-instance-missing, on-close fallback) must
 * NOT call setJobTab, or the system would overwrite the user's intent with its
 * own defaults.
 *
 * Backed by an expiring-localStorage convention: durable across sessions, but
 * abandoned jobs age out instead of accumulating forever.
 */

import { getExpiring, setExpiring } from './expiringStorage';
import { asCoderPaneView, type CoderPaneView } from '@runhq/ui';

export type { CoderPaneView };

const keyFor = (jobId: string) => `runhq:job-tab:${jobId}`;

/**
 * The view this person asked for on this job's coder pane, from its [⋯] menu or
 * by handing the conversation to the terminal. Without one the job opens on
 * Formatted. A new key: what the old one holds are clicks on the View switch
 * this replaced, which must not leave a job opening on the terminal.
 */
const paneViewKeyFor = (jobId: string) => `runhq:job-coder-pane:${jobId}`;

export function setJobCoderPaneView(jobId: string, view: CoderPaneView): void {
  setExpiring(localStorage, paneViewKeyFor(jobId), view);
}

export function getJobCoderPaneView(jobId: string): CoderPaneView | null {
  return asCoderPaneView(getExpiring(localStorage, paneViewKeyFor(jobId)));
}

/** Persist the tab the user explicitly selected for this job. */
export function setJobTab(jobId: string, tabId: string): void {
  setExpiring(localStorage, keyFor(jobId), tabId);
}

/**
 * The tab the user last explicitly chose for this job, or null if they never
 * customized it (caller should then apply the chat+graph default).
 *
 * A stored Files tab is treated as "no preference": Files is not rendered in
 * the job UI, so restoring it would leave a blank pane.
 */
export function getJobTab(jobId: string, agentId: string): string | null {
  const stored = getExpiring(localStorage, keyFor(jobId));
  if (!stored) return null;
  if (stored === `${agentId}_files`) return null;
  return stored;
}

// ---------------------------------------------------------------------------
// Per-job graph-panel visibility.
//
// The workflow graph is not a tool tab — it is a toggle at the right of the
// tool tab bar that overlays the tool pane when on. Whether it is shown is its
// own per-job UI state, persisted with the same expiring-localStorage
// convention as the last-tab memory above so the choice survives reloads while
// abandoned jobs age out.
//
// Defaults to HIDDEN. Opening every job onto the canvas spent the largest
// surface in the product on an editor most people never run: while a job is
// queued that pane is the natural place to say the job has not started, and
// once it is working it belongs to the work itself (terminal, coder chat). The
// graph is a click away on the tool tab bar and, once summoned, is remembered
// per job — so storing `'1'` (not absence) is what records an explicit show.
// ---------------------------------------------------------------------------

const graphKeyFor = (jobId: string) => `runhq:job-graph:${jobId}`;

/**
 * The user's explicit graph preference for this job:
 *   true  = explicitly toggled ON  (stored '1')
 *   false = explicitly toggled OFF (stored '0')
 *   null  = never expressed a preference (default)
 *
 * The null vs true distinction matters: an opened tool auto-dismisses the
 * *default* graph, but must NOT override an explicit "show graph" (true).
 */
export function getJobGraphPref(jobId: string): boolean | null {
  const v = getExpiring(localStorage, graphKeyFor(jobId));
  if (v === '1') return true;
  if (v === '0') return false;
  return null;
}

/**
 * Whether the graph panel should be shown for this job. True only when the user
 * explicitly asked for it (stored `'1'`); a never-customized job opens without
 * it.
 */
export function getJobGraphVisible(jobId: string): boolean {
  return getJobGraphPref(jobId) === true;
}

/** Remember whether the graph panel is shown for this job. */
export function setJobGraphVisible(jobId: string, visible: boolean): void {
  setExpiring(localStorage, graphKeyFor(jobId), visible ? '1' : '0');
}
