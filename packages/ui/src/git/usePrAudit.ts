import { useCallback, useEffect } from 'react';
import type { PrAudit } from '@runhq/server-protocol';
import { usePrAuditStore, useProjectPrAudits } from './prAuditStore';

/**
 * Live AI-audit for a single pull request.
 *
 * A thin selector over the project-scoped {@link usePrAuditStore} for the ONE
 * PR a job/task header is showing. All the caching, request-deduping and push
 * handling lives in the store — this hook only declares "I'm looking at this
 * project's audits, keep them fresh" and reads the answer for one PR. That is
 * what lets a whole job LIST show review verdicts for the same price as one
 * header: the audits are a single project-wide read, shared by every consumer.
 */
export interface LivePrAudit {
  /** The PR's latest audit, or null until one exists. */
  audit: PrAudit | null;
  /**
   * The project's audits have been read at least once, so `audit: null` now
   * means "this PR has no audit" rather than "we haven't looked yet". Callers
   * must not read a null audit as an absent one before this flips, or a PR that
   * was audited long ago renders as pending for the width of the fetch — which
   * is what made the "Auto-audit" badge flicker on every mount.
   */
  loaded: boolean;
  /**
   * Re-read the stored audits on demand — the read-only counterpart of the
   * merge-status refresh (it does NOT re-run the audit, which is a separate,
   * billed action). Backstops a missed `pr-audit:updated` push (e.g. the tab was
   * backgrounded when the WS dropped), so a manual "refresh" reflects an audit
   * that completed while the client wasn't listening.
   */
  refresh: () => void;
}

export function usePrAudit(
  projectId: string | null | undefined,
  prNumber: number | null | undefined,
): LivePrAudit {
  const ensureAudits = usePrAuditStore((s) => s.ensureAudits);
  const { byPr, loaded } = useProjectPrAudits(projectId);

  // Declare interest in this project's audits. The store dedupes and TTL-guards,
  // so several headers (or a header beside a list) still issue a single request.
  //
  // `prNumber` is a dependency even though the fetch is project-wide: turning a
  // MOUNTED header onto a different PR is a new question, and answering it from
  // a map read before that PR was audited would show the pulsing "Auto-audit"
  // pill over a PR that already has a verdict — with nothing in flight to
  // correct it, because the push that would have carried it is long gone. The
  // per-PR hook this replaced refetched on every PR change for the same reason;
  // here the TTL makes the repeat almost always free.
  useEffect(() => {
    if (!projectId || prNumber == null) return;
    void ensureAudits(projectId);
  }, [projectId, prNumber, ensureAudits]);

  const refresh = useCallback(() => {
    if (!projectId) return;
    void ensureAudits(projectId, { force: true });
  }, [projectId, ensureAudits]);

  return {
    audit: prNumber == null ? null : byPr.get(prNumber) ?? null,
    // With no project or no PR there is nothing to look up, and that IS the
    // settled answer — not a pending fetch.
    loaded: !projectId || prNumber == null ? true : loaded,
    refresh,
  };
}
