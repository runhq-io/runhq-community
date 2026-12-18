// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import type { PrPreviewStatePayload } from '@runhq/server-protocol';

vi.mock('../../../packages/ui/src/git/prPreviewApi', () => ({ fetchPrPreviewState: vi.fn() }));

import { fetchPrPreviewState } from '../../../packages/ui/src/git/prPreviewApi';
import { usePrPreviewSlot } from './usePrPreviewSlot';

const PROJECT = 'proj_1';

function payload(over: Partial<PrPreviewStatePayload>): PrPreviewStatePayload {
  return {
    projectId: PROJECT,
    jobId: 'job_1',
    branch: 'feature-a',
    status: 'ready',
    port: 3101,
    error: null,
    logTail: null,
    terminalSessionIds: [],
    ...over,
  };
}

let listener: ((p: PrPreviewStatePayload) => void) | null = null;

beforeEach(() => {
  listener = null;
  vi.mocked(fetchPrPreviewState).mockResolvedValue(null);
  (window as unknown as { server: unknown }).server = {
    github: {
      onPrPreviewStatus: (cb: (p: PrPreviewStatePayload) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    },
  };
});
afterEach(() => cleanup());

describe('usePrPreviewSlot', () => {
  it('seeds the active slot from the initial fetch', async () => {
    vi.mocked(fetchPrPreviewState).mockResolvedValue(payload({ branch: 'feature-a' }));
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(result.current.active?.branch).toBe('feature-a'));
  });

  it('does not let a late initial fetch clobber newer websocket state', async () => {
    let resolveFetch: (v: PrPreviewStatePayload | null) => void = () => {};
    vi.mocked(fetchPrPreviewState).mockReturnValue(
      new Promise<PrPreviewStatePayload | null>((r) => {
        resolveFetch = r;
      }),
    );
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ branch: 'feature-b' }));
    });
    await act(async () => {
      resolveFetch(payload({ branch: 'stale-a' }));
    });
    expect(result.current.active?.branch).toBe('feature-b');
  });

  it('tracks a preview held by ANOTHER project — the slot is workspace-wide', async () => {
    // PrPreviewService keeps one `current` across every project on the server,
    // so another project's preview genuinely occupies the slot and starting one
    // here genuinely tears it down. Filtering these out would reproduce the
    // exact silent-takeover this feature exists to prevent, just across
    // projects instead of across branches.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ projectId: 'proj_other', branch: 'elsewhere' }));
    });
    expect(result.current.active?.branch).toBe('elsewhere');
    expect(result.current.active?.projectId).toBe('proj_other');
  });

  it('does not record a displacement that a later event has already invalidated', async () => {
    // Delivery order is not guaranteed: `preparing(C)` can land before the
    // `stopped(A, replaced-by-B)` that preceded it. Recording that stale
    // displacement would show "replaced by B" on A's control — and because
    // that outranks "replaces C", it would hide the warning that A's next
    // click kills C.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ branch: 'feature-c', status: 'preparing', port: null }));
    });
    act(() => {
      listener!(
        payload({
          branch: 'feature-a',
          status: 'stopped',
          port: null,
          stoppedReason: 'replaced',
          replacedByBranch: 'feature-b',
        }),
      );
    });
    expect(result.current.active?.branch).toBe('feature-c');
    expect(result.current.displaced).toBeNull();
  });

  it('records a displacement that arrives late but names the current occupant', async () => {
    // Same reordering, but here the named successor IS what holds the slot, so
    // the record is still true and must survive.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ branch: 'feature-b', status: 'preparing', port: null }));
    });
    act(() => {
      listener!(
        payload({
          branch: 'feature-a',
          status: 'stopped',
          port: null,
          stoppedReason: 'replaced',
          replacedByBranch: 'feature-b',
        }),
      );
    });
    expect(result.current.active?.branch).toBe('feature-b');
    expect(result.current.displaced?.branch).toBe('feature-a');
    expect(result.current.displaced?.by).toBe('feature-b');
  });

  it('does not let a same-named branch in another project evict the occupant', async () => {
    // `main` is not unique across projects. A stopped for proj_other/main must
    // not free a slot held by proj_1/main.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ projectId: PROJECT, branch: 'main' }));
    });
    act(() => {
      listener!(
        payload({
          projectId: 'proj_other',
          branch: 'main',
          status: 'stopped',
          port: null,
          stoppedReason: 'manual',
        }),
      );
    });
    expect(result.current.active?.projectId).toBe(PROJECT);
    expect(result.current.active?.branch).toBe('main');
  });

  it('drops a REST response that lost the race to a newer websocket event', async () => {
    // Start returns `preparing`, but `ready` arrives on the socket first. The
    // late response must not walk the UI backwards.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    const since = result.current.liveSeq();
    act(() => {
      listener!(payload({ branch: 'feature-a', status: 'ready', port: 3101 }));
    });
    act(() => {
      result.current.apply(payload({ branch: 'feature-a', status: 'preparing', port: null }), since);
    });
    expect(result.current.active?.status).toBe('ready');
  });

  it('does not let a stop erase a slot someone else has since taken', async () => {
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ projectId: 'proj_other', branch: 'newcomer', status: 'ready' }));
    });
    act(() => {
      result.current.clearIfCurrent(PROJECT, 'feature-a');
    });
    expect(result.current.active?.branch).toBe('newcomer');
  });

  it('still applies a stop when the socket has gone quiet mid-request', async () => {
    // The identity check must not degrade into "any concurrent traffic wins":
    // an unrelated event during the request cannot be allowed to strand the UI
    // on a preview the server has already stopped.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => { listener!(payload({ branch: 'feature-a', status: 'starting', port: null })); });
    act(() => { result.current.clearIfCurrent(PROJECT, 'feature-a'); });
    expect(result.current.active).toBeNull();
  });

  it('does not let unrelated websocket traffic discard a start response', async () => {
    // The seq guard is per-slot: an event about a DIFFERENT preview says
    // nothing about whether our own start response is stale.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    const since = result.current.liveSeq();
    act(() => {
      listener!(payload({ projectId: 'proj_other', branch: 'unrelated', status: 'stopped', port: null, stoppedReason: 'idle' }));
    });
    act(() => {
      result.current.apply(payload({ branch: 'feature-a', status: 'preparing', port: null }), since);
    });
    expect(result.current.active?.branch).toBe('feature-a');
  });

  it('clears the displacement once the branch that took the slot stops', async () => {
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({
        branch: 'feature-a', status: 'stopped', port: null,
        stoppedReason: 'replaced', replacedByBranch: 'feature-b', replacedByProjectId: PROJECT,
      }));
    });
    act(() => { listener!(payload({ branch: 'feature-b' })); });
    expect(result.current.displaced?.branch).toBe('feature-a');
    act(() => {
      listener!(payload({ branch: 'feature-b', status: 'stopped', port: null, stoppedReason: 'manual' }));
    });
    // The notice explained who holds the slot; nobody does now.
    expect(result.current.displaced).toBeNull();
  });

  it('does not mistake another project\'s same-named branch for the successor', async () => {
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({
        branch: 'feature-a', status: 'stopped', port: null,
        stoppedReason: 'replaced', replacedByBranch: 'main', replacedByProjectId: PROJECT,
      }));
    });
    // proj_other/main is NOT the successor proj_1/main — the notice is stale.
    act(() => { listener!(payload({ projectId: 'proj_other', branch: 'main' })); });
    expect(result.current.displaced).toBeNull();
  });

  it('applies a locally-observed transition when the websocket is silent', async () => {
    // REST can succeed while the socket is reconnecting. Without folding the
    // response in, a successful Start would leave the control reading
    // "Preview" until something forced a remount.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      result.current.apply(payload({ branch: 'feature-a', status: 'preparing', port: null }));
    });
    expect(result.current.active?.branch).toBe('feature-a');

    act(() => {
      result.current.clearIfCurrent(PROJECT, 'feature-a');
    });
    expect(result.current.active).toBeNull();
  });

  it('does not let the initial fetch clobber a locally-applied transition', async () => {
    let resolveFetch: (v: PrPreviewStatePayload | null) => void = () => {};
    vi.mocked(fetchPrPreviewState).mockReturnValue(
      new Promise<PrPreviewStatePayload | null>((r) => {
        resolveFetch = r;
      }),
    );
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    act(() => {
      result.current.apply(payload({ branch: 'feature-b', status: 'preparing', port: null }));
    });
    await act(async () => {
      resolveFetch(payload({ branch: 'stale-a' }));
    });
    expect(result.current.active?.branch).toBe('feature-b');
  });

  it('records the displacement when a branch is replaced, and clears active', async () => {
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ branch: 'feature-a' }));
    });
    act(() => {
      listener!(
        payload({
          branch: 'feature-a',
          status: 'stopped',
          port: null,
          stoppedReason: 'replaced',
          replacedByBranch: 'feature-b',
        }),
      );
    });
    expect(result.current.active).toBeNull();
    expect(result.current.displaced?.branch ?? null).toBe('feature-a');
    expect(result.current.displaced?.by ?? null).toBe('feature-b');

    act(() => {
      listener!(payload({ branch: 'feature-b', status: 'preparing', port: null }));
    });
    expect(result.current.active?.branch).toBe('feature-b');
    expect(result.current.displaced?.branch ?? null).toBe('feature-a'); // still explains the loss
  });

  it('clears the displacement once that branch is previewing again', async () => {
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(
        payload({
          branch: 'feature-a',
          status: 'stopped',
          port: null,
          stoppedReason: 'replaced',
          replacedByBranch: 'feature-b',
        }),
      );
    });
    expect(result.current.displaced?.branch ?? null).toBe('feature-a');
    act(() => {
      listener!(payload({ branch: 'feature-a', status: 'preparing', port: null }));
    });
    expect(result.current.displaced?.branch ?? null).toBeNull();
    expect(result.current.displaced?.by ?? null).toBeNull();
  });

  it('does not record a displacement for a manual stop', async () => {
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ branch: 'feature-a' }));
    });
    act(() => {
      listener!(
        payload({ branch: 'feature-a', status: 'stopped', port: null, stoppedReason: 'manual' }),
      );
    });
    expect(result.current.active).toBeNull();
    expect(result.current.displaced?.branch ?? null).toBeNull();
  });

  it('drops the displacement once a third branch takes the slot', async () => {
    // A replaced by B → B ends without a swap (manual/idle, slot goes free) →
    // C starts fresh. The "A replaced by B" note is now several generations
    // stale, and because PrPreviewButton ranks it ABOVE "replaces <current>",
    // leaving it would hide the warning that A's next click would kill C.
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(
        payload({
          branch: 'feature-a',
          status: 'stopped',
          port: null,
          stoppedReason: 'replaced',
          replacedByBranch: 'feature-b',
        }),
      );
    });
    act(() => {
      listener!(payload({ branch: 'feature-b' }));
    });
    expect(result.current.displaced?.branch ?? null).toBe('feature-a');

    act(() => {
      listener!(
        payload({ branch: 'feature-b', status: 'stopped', port: null, stoppedReason: 'manual' }),
      );
    });
    act(() => {
      listener!(payload({ branch: 'feature-c', status: 'preparing', port: null }));
    });

    expect(result.current.active?.branch).toBe('feature-c');
    expect(result.current.displaced?.branch ?? null).toBeNull();
    expect(result.current.displaced?.by ?? null).toBeNull();
  });

  it('keeps the current slot when a stale stopped arrives for a different branch', async () => {
    const { result } = renderHook(() => usePrPreviewSlot(PROJECT));
    await waitFor(() => expect(listener).toBeTruthy());
    act(() => {
      listener!(payload({ branch: 'feature-b' }));
    });
    act(() => {
      listener!(
        payload({
          branch: 'feature-a',
          status: 'stopped',
          port: null,
          stoppedReason: 'replaced',
          replacedByBranch: 'feature-b',
        }),
      );
    });
    expect(result.current.active?.branch).toBe('feature-b');
  });
});
