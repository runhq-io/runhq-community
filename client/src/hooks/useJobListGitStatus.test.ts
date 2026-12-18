// @vitest-environment jsdom
/**
 * The job list's freshness loop.
 *
 * Before the list showed PR/review state, freshness was owned entirely by the
 * OPEN job's `useLiveBranchPr` — which is precisely why a job had to be selected
 * before its state was current. These tests pin the list-level replacement:
 * every project-wide read happens once, on the same signals the header uses, and
 * never for a tab nobody is looking at.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useConnectionStore, useJobStore } from '@runhq/ui';
import type { Job } from '@runhq/server-protocol';
import { useBranchStatusStore } from '../stores/branchStatusStore';
import { usePrAuditStore } from '../stores/prAuditStore';
import { useJobListGitStatus } from './useJobListGitStatus';

const PROJECT = 'proj-1';

const ensurePulls = vi.fn(async () => {});
const warm = vi.fn(async () => {});
const ensureAudits = vi.fn(async () => {});

const job = (id: string, over: Partial<Job> = {}): Job => ({
  id, serverId: 's1', projectId: PROJECT, agentId: null, status: 'working',
  untrusted: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
} as Job);

function seedJobs(...jobs: Job[]) {
  useJobStore.setState({ jobs: new Map(jobs.map((j) => [j.id, j])) });
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
}

beforeEach(() => {
  vi.useFakeTimers();
  ensurePulls.mockClear();
  warm.mockClear();
  ensureAudits.mockClear();
  setVisibility('visible');
  useJobStore.setState({ jobs: new Map() });
  useConnectionStore.setState({ connected: true } as never);
  useBranchStatusStore.setState({ ensurePulls, warm } as never);
  usePrAuditStore.setState({ ensureAudits } as never);
});

afterEach(() => {
  vi.useRealTimers();
  useJobStore.setState({ jobs: new Map() });
});

describe('useJobListGitStatus', () => {
  it('loads the whole list in one pass per source, not one per job', () => {
    seedJobs(job('j1', { gitBranch: 'a' }), job('j2', { gitBranch: 'b' }), job('j3'));
    renderHook(() => useJobListGitStatus(PROJECT));

    expect(ensurePulls).toHaveBeenCalledTimes(1);
    expect(ensureAudits).toHaveBeenCalledTimes(1);
    expect(warm).toHaveBeenCalledTimes(1);
    // Both branches in ONE bulk call; the branch-less job contributes nothing.
    expect(warm).toHaveBeenCalledWith(PROJECT, ['a', 'b']);
  });

  it('does nothing without a project', () => {
    renderHook(() => useJobListGitStatus(null));
    expect(ensurePulls).not.toHaveBeenCalled();
    expect(ensureAudits).not.toHaveBeenCalled();
    expect(warm).not.toHaveBeenCalled();
  });

  it('does not re-read when an unrelated job field changes', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    const { rerender } = renderHook(() => useJobListGitStatus(PROJECT));
    ensurePulls.mockClear();

    act(() => { seedJobs(job('j1', { gitBranch: 'a', status: 'completed', statusSummary: 'done' })); });
    rerender();
    expect(ensurePulls).not.toHaveBeenCalled();

    // A genuinely new branch DOES re-read — that job's row has nothing yet.
    act(() => { seedJobs(job('j1', { gitBranch: 'a' }), job('j2', { gitBranch: 'c' })); });
    rerender();
    expect(ensurePulls).toHaveBeenCalledTimes(1);
    expect(warm).toHaveBeenLastCalledWith(PROJECT, ['a', 'c']);
  });

  it('polls the list so it never lags the header a user can open beside it', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    renderHook(() => useJobListGitStatus(PROJECT));
    ensurePulls.mockClear();
    ensureAudits.mockClear();

    act(() => { vi.advanceTimersByTime(60_000); });
    expect(ensurePulls).toHaveBeenCalledWith(PROJECT, { force: true });
    expect(ensureAudits).toHaveBeenCalledWith(PROJECT, { force: true });
  });

  it('refreshes on focus — you came back from merging on github.com', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    renderHook(() => useJobListGitStatus(PROJECT));
    ensurePulls.mockClear();

    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(ensurePulls).toHaveBeenCalledWith(PROJECT, { force: true });
  });

  it('never runs git for a tab nobody is looking at', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    setVisibility('hidden');
    renderHook(() => useJobListGitStatus(PROJECT));
    expect(ensurePulls).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(180_000); });
    expect(ensurePulls).not.toHaveBeenCalled();

    // ...and picks straight back up when the tab comes forward.
    setVisibility('visible');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(ensurePulls).toHaveBeenCalledWith(PROJECT, { force: true });
  });

  it('stops polling once the list unmounts', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    const { unmount } = renderHook(() => useJobListGitStatus(PROJECT));
    unmount();
    ensurePulls.mockClear();
    act(() => { vi.advanceTimersByTime(180_000); window.dispatchEvent(new Event('focus')); });
    expect(ensurePulls).not.toHaveBeenCalled();
  });
});

describe('useJobListGitStatus — poll: false (a list that is mounted but not watched)', () => {
  it('declares interest once and then leaves it to the server pushes', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    renderHook(() => useJobListGitStatus(PROJECT, { poll: false }));
    expect(ensurePulls).toHaveBeenCalledTimes(1);

    ensurePulls.mockClear();
    act(() => { vi.advanceTimersByTime(300_000); window.dispatchEvent(new Event('focus')); });
    expect(ensurePulls).not.toHaveBeenCalled();
  });
});

/**
 * How a host switches the list off: it passes `null` instead of a project id
 * (ServerPage passes `dataHydrated ? selectedProjectId : null`). That must
 * genuinely stop the work — the host stays MOUNTED, so a hook that kept its
 * interval would keep hitting the workspace for a list nobody can see.
 */
describe('useJobListGitStatus — a list that becomes invisible', () => {
  it('stops polling when its project goes null, and resumes when it returns', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    const { rerender } = renderHook(
      ({ id }: { id: string | null }) => useJobListGitStatus(id),
      { initialProps: { id: PROJECT as string | null } },
    );
    ensurePulls.mockClear();

    rerender({ id: null });
    act(() => { vi.advanceTimersByTime(300_000); window.dispatchEvent(new Event('focus')); });
    expect(ensurePulls).not.toHaveBeenCalled();

    // Reopening declares interest again (the stores' TTL decides whether that
    // costs a request at all).
    rerender({ id: PROJECT });
    expect(ensurePulls).toHaveBeenCalledWith(PROJECT, { force: false });
  });
});

/**
 * Opening the sidebar's Archived section (or searching) loads every archived job
 * into the store. The list does not show them, so it must not watch them: on a
 * busy workspace that turned 47 watched branches into 594, a git sweep that
 * outlasted the 60s poll and never stopped.
 */
describe('useJobListGitStatus — archived jobs', () => {
  it('watches only the live jobs, not archived ones loaded into the store', () => {
    seedJobs(job('j1', { gitBranch: 'a' }), job('j2', { gitBranch: 'old', archivedAt: 5 }), job('j3', { gitBranch: 'b' }));
    renderHook(() => useJobListGitStatus(PROJECT));
    expect(warm).toHaveBeenCalledWith(PROJECT, ['a', 'b']);
  });

  it('does not re-read when the Archived section loads its jobs', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    renderHook(() => useJobListGitStatus(PROJECT));
    warm.mockClear();
    act(() => {
      useJobStore.setState((s) => ({ jobs: new Map([...s.jobs, ['j9', job('j9', { gitBranch: 'old', archivedAt: 5 })]]) }));
    });
    expect(warm).not.toHaveBeenCalled();
  });

  it('reads nothing for a project whose only branches are archived', () => {
    seedJobs(job('j1', { gitBranch: 'old', archivedAt: 5 }));
    renderHook(() => useJobListGitStatus(PROJECT));
    expect(warm).not.toHaveBeenCalled();
  });
});

describe('useJobListGitStatus — projects with nothing to show', () => {
  it('reads nothing for a project whose jobs carry no branch', () => {
    seedJobs(job('j1'), job('j2'));
    renderHook(() => useJobListGitStatus(PROJECT));
    expect(ensurePulls).not.toHaveBeenCalled();
    expect(ensureAudits).not.toHaveBeenCalled();
    expect(warm).not.toHaveBeenCalled();
  });
});

/**
 * Returning to a tab fires BOTH `visibilitychange` and `focus` — one user
 * action, two events. Refreshing on each issues every read twice, and the
 * per-branch bulk git call is the expensive one: a HAR from a live workspace
 * showed two identical 14-branch `branch-statuses` POSTs 16ms apart, costing
 * 2.2s and 2.7s of workspace CPU for the same answer. (`ensurePulls` /
 * `ensureAudits` dedupe via their in-flight slot, as `warm` does now that it
 * claims its branches; this pins that the pair is fused before any read.)
 */
describe('useJobListGitStatus — one user action, one refresh', () => {
  it('does not read twice when returning to the tab fires both events', () => {
    seedJobs(job('j1', { gitBranch: 'a' }), job('j2', { gitBranch: 'b' }));
    renderHook(() => useJobListGitStatus(PROJECT));
    warm.mockClear(); ensurePulls.mockClear(); ensureAudits.mockClear();

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });

    expect(warm).toHaveBeenCalledTimes(1);
    expect(ensurePulls).toHaveBeenCalledTimes(1);
    expect(ensureAudits).toHaveBeenCalledTimes(1);
  });

  it('still refreshes on a genuinely later return', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    renderHook(() => useJobListGitStatus(PROJECT));
    act(() => { window.dispatchEvent(new Event('focus')); });
    warm.mockClear();
    act(() => { vi.advanceTimersByTime(60_000); window.dispatchEvent(new Event('focus')); });
    expect(warm).toHaveBeenCalled();
  });

  it('re-reads after a reconnect — the pushes sent while the socket was down are gone', () => {
    seedJobs(job('j1', { gitBranch: 'a' }));
    renderHook(() => useJobListGitStatus(PROJECT));
    expect(ensurePulls).toHaveBeenCalledTimes(1);
    ensurePulls.mockClear();
    ensureAudits.mockClear();
    warm.mockClear();

    // A blip. The workspace tree deliberately stays mounted through it, so
    // nothing else re-reads these.
    act(() => { useConnectionStore.setState({ connected: false } as never); });
    expect(ensurePulls).not.toHaveBeenCalled();

    act(() => { useConnectionStore.setState({ connected: true } as never); });

    expect(ensurePulls).toHaveBeenCalledTimes(1);
    expect(ensurePulls).toHaveBeenCalledWith(PROJECT, { force: true });
    expect(ensureAudits).toHaveBeenCalledWith(PROJECT, { force: true });
    expect(warm).toHaveBeenCalledTimes(1);
  });
});
