// @vitest-environment jsdom
/**
 * The audit report panel on the review surface — specifically how it reports a
 * fix round, which is a claim about something happening somewhere else and so
 * must track the evidence for it (see `../github/auditFixActivity`).
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { PrAudit, RepoCommitDiff } from '@runhq/server-protocol';
import type { AuditFixActivity } from '../github/auditFixActivity';
import { DiffDetail } from './DiffDetail';

const DIFF: RepoCommitDiff = {
  sha: 'abc',
  files: [{ path: 'src/app.ts', added: 1, deleted: 1 }],
  patch: [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new',
  ].join('\n'),
};

const FIXING: PrAudit = {
  id: 'a1',
  projectId: 'p1',
  prNumber: 7,
  status: 'fixing',
  verdict: 'fail',
  summary: 'Two problems.',
  issues: [
    { severity: 'major', title: 'unchecked null', detail: 'd' },
    { severity: 'minor', title: 'stale comment', detail: 'd' },
  ],
  error: null,
  trigger: 'manual',
  jobId: 'job_1',
  headRef: 'feat/x',
  model: 'claude-sonnet-4-6',
  createdAt: 1,
  updatedAt: 2,
};

const renderPanel = (fixActivity: AuditFixActivity, onReaudit?: () => void) =>
  render(
    <DiffDetail
      title={<span>pr</span>}
      loadKey="pr:7"
      load={vi.fn().mockResolvedValue(DIFF)}
      audit={FIXING}
      fixActivity={fixActivity}
      auditOpen
      onReaudit={onReaudit}
    />,
  );

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

describe('DiffDetail — audit panel, fix round', () => {
  it('claims the agent is working only when a live job backs the claim', async () => {
    renderPanel('working');
    await waitFor(() => expect(screen.getByText('Fixing 2 audit findings…')).toBeTruthy());
    expect(screen.getByText(/The agent is working on 2 audit findings/)).toBeTruthy();
  });

  it('reports the handoff, not progress, when nothing is known to be running', async () => {
    renderPanel('dispatched');
    await waitFor(() => expect(screen.getByText('2 audit findings sent for fix')).toBeTruthy());
    expect(screen.queryByText('Fixing 2 audit findings…')).toBeNull();
  });

  it('never offers a re-audit over a fix round, whatever its activity', async () => {
    // A manual audit overwrites the 'fixing' row and its `jobId`, and the only
    // record that the round still owes a re-audit is the server's in-memory
    // `pendingReauditJobs`. Across a restart with auto-audit off, the resumed
    // job's later push is then never reviewed while the badge still shows the
    // verdict for the PRE-FIX commit — a false review signal on a PR someone
    // may merge. The escape hatch is not worth that until the server can
    // supersede the round explicitly.
    for (const activity of ['stopped', 'working', 'dispatched'] as const) {
      const view = renderPanel(activity, vi.fn());
      await waitFor(() => expect(screen.getByText(/sent for fix|Fixing 2 audit findings…/)).toBeTruthy());
      expect(screen.queryByText('Re-audit')).toBeNull();
      view.unmount();
    }
  });

  it('does not promise a re-run it cannot deliver', async () => {
    // The copy and the affordances have to agree.
    renderPanel('stopped', vi.fn());
    await waitFor(() => expect(screen.getByText(/isn't running right now/)).toBeTruthy());
    expect(screen.queryByText(/re-run the review/)).toBeNull();
  });
});
