import { beforeAll, afterAll } from 'vitest';

/**
 * Test-only helper. Call at the top of a `describe` (or file) whose subject
 * is the destructive-op approval gate itself.
 *
 * Production defaults to approval DISABLED (see destructiveApprovalPolicy.ts:
 * the agent applies destructive edits without a prompt). The gate code,
 * store and route are retained but dormant — these suites pin the policy ON
 * so they keep proving the gate machinery still works for when it is
 * re-enabled.
 */
export function pinDestructiveApprovalEnabled(): void {
  let prev: string | undefined;
  beforeAll(() => {
    prev = process.env.RUNHQ_DESTRUCTIVE_APPROVAL;
    process.env.RUNHQ_DESTRUCTIVE_APPROVAL = 'on';
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.RUNHQ_DESTRUCTIVE_APPROVAL;
    else process.env.RUNHQ_DESTRUCTIVE_APPROVAL = prev;
  });
}
