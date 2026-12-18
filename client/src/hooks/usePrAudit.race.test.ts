// @vitest-environment jsdom
/**
 * Race: a live `pr-audit:updated` push can arrive BEFORE the project's audit
 * fetch resolves (an auto-audit that starts while the view mounts). The stale
 * fetch result must not clobber the fresher push — otherwise a genuinely
 * 'running' audit flips back to whatever the pre-audit snapshot held (here:
 * nothing at all), and the badge mislabels a live review as "no audit".
 *
 * The guard lives in the store, not the hook: audits are upsert-only on the
 * workspace server, so a snapshot that omits a PR is older than what we hold
 * rather than evidence the audit went away, and `updatedAt` orders the two for
 * every PR they both carry.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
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

type Listener = (e: { audit: PrAudit }) => void;
let listeners: Listener[] = [];
let teardown: (() => void) | null = null;

beforeEach(() => {
  githubCall.mockReset();
  usePrAuditStore.getState().clearAll();
  // @ts-expect-error test shim
  window.server = {
    github: {
      onPrAuditUpdated: (cb: Listener) => {
        listeners.push(cb);
        return () => { listeners = listeners.filter((l) => l !== cb); };
      },
    },
  };
  teardown = usePrAuditStore.getState().setupListeners();
});

afterEach(() => {
  teardown?.();
  teardown = null;
  listeners = [];
  usePrAuditStore.getState().clearAll();
  // @ts-expect-error test shim
  delete window.server;
});

const running = {
  id: 'a1', projectId: 'p1', prNumber: 42, status: 'running', verdict: null,
  summary: null, issues: [], error: null, trigger: 'auto', jobId: null, headRef: null,
  createdAt: 1, updatedAt: 2,
} as unknown as PrAudit;

describe('usePrAudit WS-vs-fetch race', () => {
  it('keeps a live push that landed before the mount fetch resolves', async () => {
    // The mount fetch is deferred so we can deliver the WS push first.
    let resolveFetch!: (list: PrAudit[]) => void;
    githubCall.mockImplementation(() => new Promise<PrAudit[]>((r) => { resolveFetch = r; }));

    const { result } = renderHook(() => usePrAudit('p1', 42));
    expect(result.current.audit).toBeNull();

    // A live 'running' push arrives while the fetch is still pending.
    act(() => { listeners.forEach((l) => l({ audit: running })); });
    expect(result.current.audit).toEqual(running);

    // The mount fetch now resolves with a STALE snapshot (no audit yet).
    await act(async () => { resolveFetch([]); });

    // The stale empty fetch must NOT have wiped the live running audit...
    expect(result.current.audit).toEqual(running);
    // ...and the read is still marked settled.
    await waitFor(() => expect(result.current.loaded).toBe(true));
  });

  it('lets a newer snapshot supersede an older pushed state', async () => {
    const completed = { ...running, status: 'completed', verdict: 'pass', updatedAt: 9 } as unknown as PrAudit;
    let resolveFetch!: (list: PrAudit[]) => void;
    githubCall.mockImplementation(() => new Promise<PrAudit[]>((r) => { resolveFetch = r; }));

    const { result } = renderHook(() => usePrAudit('p1', 42));
    act(() => { listeners.forEach((l) => l({ audit: running })); });
    await act(async () => { resolveFetch([completed]); });

    expect(result.current.audit).toEqual(completed);
  });

  it('shares one request across every consumer of the same project', async () => {
    githubCall.mockResolvedValue([running]);
    const a = renderHook(() => usePrAudit('p1', 42));
    const b = renderHook(() => usePrAudit('p1', 7));
    await waitFor(() => expect(a.result.current.loaded).toBe(true));
    expect(githubCall).toHaveBeenCalledTimes(1);
    expect(a.result.current.audit).toEqual(running);
    // A PR with no audit reads as "none", not as "still loading".
    expect(b.result.current.audit).toBeNull();
    expect(b.result.current.loaded).toBe(true);
  });
});

/**
 * Switching the PR under an ALREADY-MOUNTED header (job → job in the same
 * project, or a task panel following its PR) must still revalidate. The old
 * per-PR hook refetched on every `prNumber` change; a project-scoped map that
 * only ensures on `projectId` would serve a stale "no audit" for a PR that was
 * audited after the last read — showing the pulsing "Auto-audit" pill over a PR
 * that already has a verdict, with no request to correct it.
 */
describe('usePrAudit when the PR changes under a mounted view', () => {
  it('revalidates for the newly-shown PR', async () => {
    githubCall.mockResolvedValue([]);
    const { result, rerender } = renderHook(({ pr }) => usePrAudit('p1', pr), {
      initialProps: { pr: 51 as number },
    });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(githubCall).toHaveBeenCalledTimes(1);

    // PR #52 was audited while we weren't listening; the TTL has lapsed.
    const audited = {
      id: 'a52', projectId: 'p1', prNumber: 52, status: 'completed', verdict: 'pass',
      summary: 'fine', issues: [], error: null, trigger: 'auto', jobId: null,
      headRef: null, model: null, createdAt: 1, updatedAt: 30,
    } as unknown as PrAudit;
    githubCall.mockResolvedValue([audited]);
    usePrAuditStore.setState((s) => {
      const audits = new Map(s.audits);
      const prev = audits.get('p1')!;
      // Age the entry past its TTL, as a minute of sitting on the page would.
      audits.set('p1', { ...prev, fetchedAt: prev.fetchedAt! - 60_000 });
      return { audits };
    });

    rerender({ pr: 52 });
    await waitFor(() => expect(result.current.audit).toEqual(audited));
    expect(githubCall).toHaveBeenCalledTimes(2);
  });
});
