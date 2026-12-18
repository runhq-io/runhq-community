/**
 * Tests for cloud.deleteServer API resilience.
 *
 * Server teardown (DELETE /api/servers/:id) destroys the Fly machine + volume
 * and Cloudflare tunnel/DNS *synchronously* before the API responds — routinely
 * tens of seconds. The original implementation used a bare `fetch` with no
 * timeout, so a slow (but almost-always-eventually-successful) teardown left
 * the delete UI pinned on "Deleting…" indefinitely until a manual refresh.
 *
 * The fix bounds the request with an AbortController so the call ALWAYS
 * settles: a timeout resolves to a distinct `{ success:false, timedOut:true }`
 * outcome the caller treats as "deletion in progress" (navigate away +
 * refresh) rather than a hard failure.
 *
 * Mirrors the established mirrored-function pattern in serverApi.changeTier.test.ts
 * (serverApi.ts wires `window.server` on import and isn't import-safe here);
 * the production deleteServer in serverApi.ts is kept in lockstep with this.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const DELETE_TIMEOUT_MS = 60_000;

// Mirrors serverApi.ts `cloud.deleteServer` exactly.
function createDeleteServerFn(deps: {
  getToken: () => string | null;
  apiUrl: string;
  fetchFn: typeof fetch;
}) {
  return async (
    serverId: string,
    workspaceName: string,
  ): Promise<{ success: boolean; error?: string; timedOut?: boolean }> => {
    const token = deps.getToken();
    if (!token) return { success: false, error: 'Not authenticated' };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DELETE_TIMEOUT_MS);
    try {
      const res = await deps.fetchFn(`${deps.apiUrl}/api/servers/${serverId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceName }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const err = await res.text();
        return { success: false, error: err || `HTTP ${res.status}` };
      }
      return { success: true };
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        return {
          success: false,
          timedOut: true,
          error: 'Deletion is taking longer than expected and is still finishing in the background.',
        };
      }
      return { success: false, error: String(err) };
    } finally {
      clearTimeout(timeout);
    }
  };
}

/** A fetch that never resolves until its AbortSignal fires, then rejects like real fetch. */
function hangingAbortableFetch(): typeof fetch {
  return vi.fn((_url: any, init?: any) => {
    return new Promise((_resolve, reject) => {
      const signal: AbortSignal | undefined = init?.signal;
      if (signal) {
        signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted.');
          (e as any).name = 'AbortError';
          reject(e);
        });
      }
    });
  }) as unknown as typeof fetch;
}

function mockFetch(status: number, body: any, ok?: boolean): typeof fetch {
  return vi.fn().mockResolvedValue({
    ok: ok ?? (status >= 200 && status < 300),
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  }) as unknown as typeof fetch;
}

describe('cloud.deleteServer resilience', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not hang forever on a slow teardown — resolves to a timedOut result', async () => {
    const fn = createDeleteServerFn({
      getToken: () => 'tok',
      apiUrl: 'https://api.test',
      fetchFn: hangingAbortableFetch(),
    });

    const resultPromise = fn('ws_slow', 'Slow Workspace');
    // Advance past the bound; the AbortController fires and fetch rejects.
    await vi.advanceTimersByTimeAsync(DELETE_TIMEOUT_MS + 1);
    const result = await resultPromise;

    expect(result.success).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error).toMatch(/background/i);
  });

  it('returns success on a normal 200 response', async () => {
    const fetchFn = mockFetch(200, { success: true });
    const fn = createDeleteServerFn({
      getToken: () => 'tok',
      apiUrl: 'https://api.test',
      fetchFn,
    });
    await expect(fn('ws_ok', 'OK Workspace')).resolves.toEqual({ success: true });
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.test/api/servers/ws_ok',
      expect.objectContaining({
        method: 'DELETE',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceName: 'OK Workspace' }),
      }),
    );
  });

  it('surfaces a real backend failure as an error, NOT a timeout', async () => {
    const fn = createDeleteServerFn({
      getToken: () => 'tok',
      apiUrl: 'https://api.test',
      fetchFn: mockFetch(
        400,
        'Failed to delete cloud resources. Server not deleted to prevent orphaned machines.',
        false,
      ),
    });
    const result = await fn('ws_fail', 'Fail Workspace');
    expect(result.success).toBe(false);
    expect(result.timedOut).toBeUndefined();
    expect(result.error).toMatch(/orphaned machines/);
  });

  it('returns not-authenticated without calling fetch', async () => {
    const fetchFn = mockFetch(200, {});
    const fn = createDeleteServerFn({ getToken: () => null, apiUrl: 'x', fetchFn });
    await expect(fn('ws', 'Workspace')).resolves.toEqual({ success: false, error: 'Not authenticated' });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
