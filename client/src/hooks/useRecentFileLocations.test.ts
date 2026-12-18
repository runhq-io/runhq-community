// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getRecentFileLocations: vi.fn(),
  recordFileLocationVisit: vi.fn(),
  forgetFileLocation: vi.fn(),
}));
vi.mock('../api/fileLocations', () => api);

import { useRecentFileLocations } from './useRecentFileLocations';

const dir = (path: string) => ({ path, isDirectory: true });
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('useRecentFileLocations', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.getRecentFileLocations.mockResolvedValue([dir('/a')]);
  });

  it('loads the list from the server', async () => {
    const { result } = renderHook(() => useRecentFileLocations());
    await waitFor(() => expect(result.current.locations).toEqual([dir('/a')]));
  });

  it('adopts only the latest answer when an earlier one arrives late', async () => {
    const { result } = renderHook(() => useRecentFileLocations());
    await waitFor(() => expect(result.current.locations).toEqual([dir('/a')]));
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    api.recordFileLocationVisit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    act(() => { result.current.remember(dir('/b')); result.current.remember(dir('/c')); });
    await act(async () => { second.resolve([dir('/c'), dir('/b'), dir('/a')]); });
    await act(async () => { first.resolve([dir('/b'), dir('/a')]); });
    expect(result.current.locations).toEqual([dir('/c'), dir('/b'), dir('/a')]);
  });

  it('drops a forgotten location at once, and keeps the list when the server is unreachable', async () => {
    const { result } = renderHook(() => useRecentFileLocations());
    await waitFor(() => expect(result.current.locations).toEqual([dir('/a')]));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.recordFileLocationVisit.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { result.current.remember(dir('/b')); });
    expect(result.current.locations).toEqual([dir('/a')]);
    expect(warn).toHaveBeenCalled();
    api.forgetFileLocation.mockReturnValueOnce(new Promise(() => {}));
    act(() => result.current.forget('/a'));
    expect(result.current.locations).toEqual([]);
  });
});
