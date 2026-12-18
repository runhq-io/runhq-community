import { formatCompactDuration } from '../utils/relativeTime';

/**
 * The words a queued job is described with, in one place.
 *
 * "Queued" is the one job status that is not something the agent is visibly
 * doing — it is the absence of that — so it cannot be carried by a glyph the
 * way "working" or "needs help" can. Every surface therefore spells it out, and
 * they all spell it out the same way: what the job is waiting on, how long it
 * has waited, and that nobody needs to do anything about it.
 *
 * The reason itself comes from the server (`waitingSummary` in
 * JobAdmissionController), written in the same call that marks the job queued so
 * it always describes the wait rather than the work that preceded it.
 */

/** Used when the server sent no reason — an older server, or a race. */
export const QUEUED_REASON_FALLBACK = 'Waiting for the server to free up';

/** The one thing a person watching a queued job needs to be told. */
export const QUEUED_REASSURANCE = 'It will start on its own.';

/**
 * What the job is waiting on, as a sentence fragment with no trailing stop, so
 * callers can punctuate it themselves.
 */
export function queuedReason(statusSummary: string | null | undefined): string {
  return statusSummary || QUEUED_REASON_FALLBACK;
}

/**
 * Hover text for a queued job: plain sentences, because this is read rather
 * than scanned. `waitedMs` is omitted below a minute, where there is no honest
 * number to print yet.
 */
export function queuedDetail(statusSummary: string | null | undefined, waitedMs: number | null): string {
  const waited = waitedMs == null ? null : formatCompactDuration(waitedMs);
  return [
    `${queuedReason(statusSummary)}.`,
    waited ? `Waiting for ${waited} so far.` : null,
    QUEUED_REASSURANCE,
  ].filter(Boolean).join(' ');
}
