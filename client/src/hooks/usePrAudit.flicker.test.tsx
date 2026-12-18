// @vitest-environment jsdom
/**
 * Regression: the "Auto-audit" pending pill must never flash onto a PR that
 * already HAS an audit.
 *
 * `usePrAudit` starts with nothing and only resolves on a later tick, so a
 * caller that reads a missing audit as "this PR has no audit" renders the
 * pending pill — pulsing, blue, promising a review — over a PR that was audited
 * long ago, until the fetch lands. `loaded` is what separates "haven't looked"
 * from "none exists"; this test drives the real hook against the real badge to
 * prove the pill never appears.
 */
import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import type { PrAudit } from '@runhq/server-protocol';

const githubCall = vi.fn();
// The branch-status / audit stores live in @runhq/ui and import their transport
// from its own modules, so the mock goes there (the client's api/ files re-export it).
vi.mock('../../../packages/ui/src/git/githubApi', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  githubCall: (...args: unknown[]) => githubCall(...args),
}));

const { usePrAudit } = await import('./usePrAudit');
const { usePrAuditStore } = await import('../stores/prAuditStore');
const { PrAuditChip } = await import('../components/github/PrAuditBadge');
const { isAutoAuditPending } = await import('../components/github/autoAuditPending');

beforeEach(() => {
  githubCall.mockReset();
  usePrAuditStore.getState().clearAll();
});
afterEach(() => {
  cleanup();
  usePrAuditStore.getState().clearAll();
});

const passed = {
  id: 'a1', projectId: 'p1', prNumber: 42, status: 'completed', verdict: 'pass',
  issues: [], summary: 'Looks good to me', headSha: 'abc', error: null, trigger: 'auto',
  jobId: null, headRef: null, createdAt: 1, updatedAt: 1,
} as unknown as PrAudit;

/** The job/task chip, wired exactly as JobView / TodoDetailPanel wire it. */
const Chip: React.FC = () => {
  const { audit, loaded } = usePrAudit('p1', 42);
  return (
    <PrAuditChip
      audit={audit ?? undefined}
      pending={isAutoAuditPending({
        prState: 'open',
        autoAuditEnabled: true,
        settled: loaded,
        audit,
        branchJobStatus: 'working',
      })}
      onOpen={() => {}}
    />
  );
};

describe('the audit badge while its fetch is still in flight', () => {
  it('never flashes the pending "Auto-audit" pill onto an already-audited PR', async () => {
    githubCall.mockResolvedValue([passed]);
    render(<Chip />);

    // First paint, before the fetch resolves: the badge must stay silent rather
    // than guess. This is the assertion that failed before `loaded` existed.
    expect(screen.queryByTitle(/Auto-audit is enabled/)).toBeNull();

    await waitFor(() => expect(screen.getByTitle('Looks good to me')).toBeTruthy());
    // ...and it never appeared on the way there.
    expect(screen.queryByTitle(/Auto-audit is enabled/)).toBeNull();
  });

  it('shows the pending pill once loaded confirms the PR really has no audit', async () => {
    githubCall.mockResolvedValue([]);
    render(<Chip />);
    await waitFor(() => expect(screen.getByTitle(/Auto-audit is enabled/)).toBeTruthy());
  });
});
