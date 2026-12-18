import type { PrAuditIssue } from '@runhq/server-protocol';

/** Lower rank = more severe; drives ordering everywhere audit issues are listed. */
export const SEVERITY_RANK: Record<PrAuditIssue['severity'], number> = {
  critical: 0,
  major: 1,
  minor: 2,
};

/**
 * Sort issues worst-first (stable within a severity) and cap to `limit`,
 * reporting how many were left off. Used by the compact chip preview, which
 * shows only the top few; the full Pull Requests summary panel never caps.
 */
export function topIssuesBySeverity(
  issues: PrAuditIssue[],
  limit = 3,
): { shown: PrAuditIssue[]; remainder: number } {
  const sorted = issues
    .map((issue, index) => ({ issue, index }))
    .sort((a, b) =>
      SEVERITY_RANK[a.issue.severity] - SEVERITY_RANK[b.issue.severity] || a.index - b.index,
    )
    .map((e) => e.issue);
  return { shown: sorted.slice(0, limit), remainder: Math.max(0, sorted.length - limit) };
}
