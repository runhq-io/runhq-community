/**
 * Turns a failing PR audit into a concrete, coder-ready instruction.
 *
 * When a user presses "Fix issues" on an audit, we reopen the job that
 * produced the PR and hand its coder this text as if a human had typed it in
 * the live chat. It must therefore read as a direct, unambiguous work order:
 * every finding, ordered by severity, with its location, and a clear
 * fix-and-push directive at the end.
 */

import type { PrAudit, PrAuditIssue } from '@runhq/server-protocol';

const SEVERITY_RANK: Record<PrAuditIssue['severity'], number> = {
  critical: 0,
  major: 1,
  minor: 2,
};

/** "src/x.ts:42", "src/x.ts", or null when the issue isn't localized. */
function locationOf(issue: PrAuditIssue): string | null {
  if (!issue.file) return null;
  return issue.line ? `${issue.file}:${issue.line}` : issue.file;
}

/**
 * Build the instruction message dispatched to the coder. Issues are sorted
 * critical → major → minor so the most important work leads. Pure and
 * deterministic — the route layer owns delivery.
 */
export function buildAuditFixInstruction(audit: PrAudit): string {
  const issues = [...audit.issues].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
  const n = issues.length;

  const lines: string[] = [];
  lines.push(
    `The automated code audit on pull request #${audit.prNumber} found ${n} ` +
      `issue${n === 1 ? '' : 's'} that must be fixed. Resolve each one in this worktree, then ` +
      `commit and push the fixes to the PR branch.`,
  );
  if (audit.summary) {
    lines.push('', `Audit summary: ${audit.summary}`);
  }

  lines.push('');
  issues.forEach((issue, i) => {
    lines.push(`${i + 1}. [${issue.severity.toUpperCase()}] ${issue.title}`);
    if (issue.detail) lines.push(`   ${issue.detail}`);
    const loc = locationOf(issue);
    if (loc) lines.push(`   Location: ${loc}`);
  });

  lines.push('');
  lines.push('Fix the root cause of each finding — no band-aids or suppressions.');
  lines.push('');
  lines.push('When every finding is resolved, finish the round in this order:');
  lines.push('1. Commit your fixes with clear, descriptive messages.');
  lines.push('2. Push to the PR branch: `git push`.');
  lines.push('3. Run `runhq ready-for-review --summary "<brief summary of the fixes>"`.');
  lines.push('');
  // The reopened audit-fix job only leaves `in_progress`/draft when it reaches
  // job status `completed`, and that single event is what re-runs the audit,
  // un-drafts the PR, and marks the task ready. Pushing alone never emits it —
  // `runhq ready-for-review` is the authoritative signal, the same finish-up
  // every other coder path uses (see WidgetCoderLauncher.buildCoderPrompt).
  // Omitting it here left the task stranded and the audit stuck on "Fixing…".
  lines.push(
    'That final `runhq ready-for-review` is what re-runs the audit on your new ' +
      'commits and marks the work ready for review. Do not skip it — pushing alone ' +
      'does not tell RunHQ the fix is complete.',
  );

  return lines.join('\n');
}
