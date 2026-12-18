/**
 * Turns "this PR can't merge because its branch conflicts with the base" into a
 * concrete, coder-ready instruction.
 *
 * When a user presses "Resolve conflicts" on a failed merge, we reopen the job
 * that produced the PR and hand its coder this text as if a human had typed it
 * into the live chat. It must read as a direct, unambiguous work order: bring
 * the branch up to date with its base, resolve every conflict at the source,
 * verify, then push so the PR becomes mergeable again.
 */

export function buildResolveConflictsInstruction(args: {
  /** The PR number when there is one; null/absent when acting on the branch
   *  directly (e.g. the auto-resolve path fires on job completion, before any
   *  merge attempt, and a PR may not be open yet). */
  prNumber?: number | null;
  branch: string;
  baseBranch: string;
}): string {
  const { prNumber, branch, baseBranch } = args;
  const lead = prNumber
    ? `Pull request #${prNumber} can't be merged: branch \`${branch}\` has conflicts with its base \`${baseBranch}\`.`
    : `Branch \`${branch}\` has conflicts with its base \`${baseBranch}\` and can't be merged as-is.`;
  return [
    lead,
    '',
    'Resolve them in this worktree:',
    `1. Fetch and bring in the latest base: \`git fetch origin ${baseBranch}\` then merge it into this branch (\`git merge origin/${baseBranch}\`). A rebase is fine too if you prefer a linear history.`,
    '2. Resolve every conflict at the source — reconcile the intent of BOTH sides, do not blindly keep one side or comment code out. Watch for conflicts that auto-merged textually but are still logically wrong.',
    '3. Build/typecheck and run the relevant tests to confirm nothing broke in the merge.',
    '4. Commit the resolution and push to the PR branch.',
    '5. Run `runhq ready-for-review --summary "<brief summary>"` to signal the round is complete.',
    '',
    // Reopening the job for a conflict fix downgrades its task to `in_progress`;
    // only the job reaching `completed` returns it to ready-for-review. Pushing
    // alone never emits that event — `runhq ready-for-review` is the authoritative
    // finish-up (the same one every other coder path uses). Without it the job
    // stays reopened and the task is stranded mid-flight.
    `Once pushed and marked ready, the PR should report as mergeable and the Merge button will work. Do not skip that final \`runhq ready-for-review\` — pushing alone does not tell RunHQ the work is complete. If you find the conflict is because the work already landed on \`${baseBranch}\` by another route, say so instead of forcing an empty merge.`,
  ].join('\n');
}
