// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useOptimisticToggle } from './useOptimisticToggle';

type Hook = ReturnType<typeof useOptimisticToggle>;

/** Renders the hook and exposes its latest return via `sink` for out-of-React driving. */
const Harness: React.FC<{
  enabled: boolean;
  onToggle: (next: boolean) => Promise<unknown>;
  onError?: (m: string) => void;
  fallbackMessage?: string;
  sink: { current: Hook | null };
}> = ({ enabled, onToggle, onError, fallbackMessage, sink }) => {
  sink.current = useOptimisticToggle(enabled, onToggle, onError, fallbackMessage);
  return <div>{`${sink.current.on}:${sink.current.busy}`}</div>;
};

describe('useOptimisticToggle', () => {
  let container: HTMLDivElement; let root: Root;
  beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  it('ignores a re-entrant toggle while a write is in flight', async () => {
    let release: () => void = () => {};
    const onToggle = vi.fn(() => new Promise<void>((r) => { release = r; }));
    const sink = { current: null as Hook | null };
    await act(async () => { root.render(<Harness enabled={false} onToggle={onToggle} sink={sink} />); });

    // Two rapid clicks: the second must be dropped by the in-flight guard, so a
    // completing first write can't clear busy/pending out from under a second.
    await act(async () => { void sink.current!.toggle(); void sink.current!.toggle(); });
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(sink.current!.busy).toBe(true);
    expect(sink.current!.on).toBe(true); // optimistic

    await act(async () => { release(); });
    expect(sink.current!.busy).toBe(false);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('rolls back and surfaces the fallback message when a non-Error is thrown', async () => {
    const onToggle = vi.fn(() => Promise.reject('boom')); // non-Error throw → fallback used
    const onError = vi.fn();
    const sink = { current: null as Hook | null };
    await act(async () => { root.render(<Harness enabled={false} onToggle={onToggle} onError={onError} fallbackMessage="nope" sink={sink} />); });

    await act(async () => { await sink.current!.toggle(); });
    expect(onError).toHaveBeenCalledWith('nope');
    expect(sink.current!.on).toBe(false); // rolled back to `enabled`
    expect(sink.current!.busy).toBe(false);
  });

  it('surfaces an Error thrown by onToggle via its message, not the fallback', async () => {
    const onToggle = () => Promise.reject(new Error('server said no'));
    const onError = vi.fn();
    const sink = { current: null as Hook | null };
    await act(async () => { root.render(<Harness enabled={false} onToggle={onToggle} onError={onError} fallbackMessage="nope" sink={sink} />); });
    await act(async () => { await sink.current!.toggle(); });
    expect(onError).toHaveBeenCalledWith('server said no');
  });

  it('keeps a stable `toggle` identity across renders (no useCallback needed by callers)', async () => {
    const seen: Array<Hook['toggle']> = [];
    const Wrap: React.FC<{ enabled: boolean }> = ({ enabled }) => {
      const h = useOptimisticToggle(enabled, () => Promise.resolve(), () => {}, `msg-${enabled}`);
      seen.push(h.toggle);
      return null;
    };
    await act(async () => { root.render(<Wrap enabled={false} />); });
    // Re-render with different props (enabled + fallbackMessage both change).
    await act(async () => { root.render(<Wrap enabled={true} />); });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[0]).toBe(seen[seen.length - 1]);
  });
});
