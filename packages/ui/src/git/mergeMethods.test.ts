import { describe, it, expect } from 'vitest';
import {
  canMarkDraftPrReady,
  draftPrMergeDisabledReason,
  DRAFT_PR_MERGE_DISABLED_REASON,
  DRAFT_PR_MERGE_DISABLED_REASON_TASK_DONE,
} from './mergeMethods';

/**
 * When the "Mark ready" action beside a draft-locked Merge button applies. The
 * action re-asserts `done` on the task, and the BE promotes an existing draft
 * PR on that signal — so the rule is about which statuses that write is safe
 * and useful for. Shared by the job header and the task panel.
 */
describe('canMarkDraftPrReady', () => {
  it('is offered below done — the ordinary "task not finished yet" case', () => {
    for (const status of ['pending', 'planned', 'in_progress']) {
      expect(canMarkDraftPrReady(status)).toBe(true);
    }
  });

  it('is offered AT done — a task that reached done before its branch was pushed has a PR born as a draft', () => {
    expect(canMarkDraftPrReady('done')).toBe(true);
  });

  it('is not offered past done — re-sending done would regress the task, and the BE promotes only on done', () => {
    for (const status of ['reviewed', 'merged', 'deployed', 'deployed:prod']) {
      expect(canMarkDraftPrReady(status)).toBe(false);
    }
  });

  it('is not offered for a cancelled task, though it ranks below done — "Mark ready" must not silently resurrect it', () => {
    expect(canMarkDraftPrReady('cancelled')).toBe(false);
  });
});

describe('draftPrMergeDisabledReason', () => {
  it('says the coder has not finished while the task is below done', () => {
    expect(draftPrMergeDisabledReason('in_progress')).toBe(DRAFT_PR_MERGE_DISABLED_REASON);
    expect(draftPrMergeDisabledReason('cancelled')).toBe(DRAFT_PR_MERGE_DISABLED_REASON);
  });

  it('does not claim the task "isn’t marked done yet" once it is', () => {
    for (const status of ['done', 'reviewed', 'merged']) {
      expect(draftPrMergeDisabledReason(status)).toBe(DRAFT_PR_MERGE_DISABLED_REASON_TASK_DONE);
      expect(draftPrMergeDisabledReason(status)).not.toContain('isn’t marked done yet');
    }
  });
});
