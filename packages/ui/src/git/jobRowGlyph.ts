import { isUnfinishedStatus, type TodoStatus } from '@runhq/server-protocol';
import { toneAssertsMerged, type PrHeaderTone } from './jobPrStatus';

/**
 * Which ONE fact a job row draws as its trailing glyph: the ticket's lifecycle
 * stage or the branch's pull-request verdict. The web's `rankJobRowFacts`
 * (client/src/components/sidebar/JobRowBadges.tsx) and the app's job row both
 * ask this, so a row shows the same glyph on either.
 *
 * Priority is the pipeline order — a fact further along outranks the ones it
 * followed from:
 *
 *   1. A DEPLOYED ticket (the last stage).
 *   2. The PR verdict — live git truth, outranking every ticket stage up to
 *      and including `merged`…
 *   3. …except when the verdict says the branch LANDED and the ticket is back
 *      at an unfinished stage: that ticket is reporting the round happening
 *      now, so it wins.
 *   4. The ticket stage when there is no PR verdict.
 *
 * `null` when the row knows neither.
 */
export function jobRowGlyphSource(
  prTone: PrHeaderTone | null,
  lifecycle: { status: TodoStatus; deployed: boolean } | null,
): 'lifecycle' | 'pr' | null {
  if (lifecycle?.deployed) return 'lifecycle';
  const prLanded = prTone != null && toneAssertsMerged(prTone);
  if (lifecycle && prLanded && isUnfinishedStatus(lifecycle.status)) return 'lifecycle';
  if (prTone != null) return 'pr';
  if (lifecycle) return 'lifecycle';
  return null;
}
