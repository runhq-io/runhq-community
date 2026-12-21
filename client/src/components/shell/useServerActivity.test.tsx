// @vitest-environment jsdom
/**
 * The rail's badges are the cloud API's (cloud-DB mirrors). RunHQ Community
 * has no cloud API and its one server's status is its own, so the hook never
 * asks: not from a visible web tab, not from a desktop copy on screen. The
 * cloud's on-screen polling is useServerActivity.cloud.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

const fetchServerActivity = vi.hoisted(() => vi.fn(async () => [] as never[]));
vi.mock('@/api/serverActivityApi', () => ({ fetchServerActivity }));
vi.mock('@runhq/ui/edition/edition', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui/edition/edition')>()),
  IS_COMMUNITY: true,
}));

beforeEach(() => {
  vi.useFakeTimers();
  fetchServerActivity.mockClear();
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as unknown as { runhqDesktop?: unknown }).runhqDesktop;
});

describe('useServerActivity in RunHQ Community', () => {
  it('never asks the cloud API, from a visible tab', async () => {
    const { useServerActivity } = await import('./useServerActivity');
    const { result } = renderHook(() => useServerActivity(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(fetchServerActivity).not.toHaveBeenCalled();
    expect(result.current.size).toBe(0);
  });

  it('never asks the cloud API, from a desktop copy on screen', async () => {
    vi.resetModules();
    (window as unknown as { runhqDesktop: unknown }).runhqDesktop = {
      kind: 'electron',
      servers: {
        onForegroundChange: () => () => {},
        isForeground: async () => true,
        onPending: () => () => {},
      },
    };
    const { useServerActivity } = await import('./useServerActivity');
    renderHook(() => useServerActivity(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(fetchServerActivity).not.toHaveBeenCalled();
  });
});
