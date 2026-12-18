// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useDragReorder } from './useDragReorder';

const ids = (items: { id: string }[]) => items.map((i) => i.id);
const dragEvent = () => ({ dataTransfer: { effectAllowed: '', setData: vi.fn() } } as unknown as React.DragEvent);
const A = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

describe('useDragReorder', () => {
  it('shuffles live under the cursor and commits the final order once, on drop', () => {
    const commit = vi.fn();
    const { result } = renderHook(() => useDragReorder(A, commit));
    act(() => result.current.onDragStart(dragEvent(), 'c'));
    expect(result.current.draggedId).toBe('c');
    act(() => result.current.onDragEnter(dragEvent(), 'a'));
    expect(ids(result.current.items)).toEqual(['c', 'a', 'b']);
    expect(commit).not.toHaveBeenCalled();
    act(() => result.current.onDragEnd());
    expect(commit).toHaveBeenCalledWith(['c', 'a', 'b']);
    expect(result.current.draggedId).toBeNull();
  });

  // Two lists can sit inside one another (the pane's project headers and the
  // rows within each project): a drag in one list fires dragenter on the
  // other's targets. With no drag of its own in flight the other list must
  // stay a pure view of its input — it used to snapshot a local order on
  // that stray dragenter, and from then on ignored every reorder its owner
  // passed in until a drag of its own reset it.
  it('ignores a dragenter when it has no drag in flight — the list keeps following its input', () => {
    const commit = vi.fn();
    const { result, rerender } = renderHook(({ items }) => useDragReorder(items, commit), { initialProps: { items: A } });
    act(() => result.current.onDragEnter(dragEvent(), 'b'));
    expect(ids(result.current.items)).toEqual(['a', 'b', 'c']);
    // The owner reorders (a drag elsewhere, a server push): the view follows.
    rerender({ items: [{ id: 'c' }, { id: 'b' }, { id: 'a' }] });
    expect(ids(result.current.items)).toEqual(['c', 'b', 'a']);
    expect(commit).not.toHaveBeenCalled();
  });

  it('commits nothing when the drag ends where it started', () => {
    const commit = vi.fn();
    const { result } = renderHook(() => useDragReorder(A, commit));
    act(() => result.current.onDragStart(dragEvent(), 'b'));
    act(() => result.current.onDragEnter(dragEvent(), 'b'));
    act(() => result.current.onDragEnd());
    expect(commit).not.toHaveBeenCalled();
  });

  // Escape mid-drag, or a release over nothing that accepts the drop, ends
  // the drag with `dropEffect: 'none'` and no drop: that is a cancel — the
  // list snaps back and nothing is saved. A release on one of the list's
  // own targets (its `onDrop`) commits even if the browser reports no
  // effect (Safari does), and a caller that wires no onDrop still commits
  // on any effect but 'none'.
  it('treats dragend with dropEffect "none" and no drop on the list as a cancel', () => {
    const commit = vi.fn();
    const { result } = renderHook(() => useDragReorder(A, commit));
    act(() => result.current.onDragStart(dragEvent(), 'c'));
    act(() => result.current.onDragEnter(dragEvent(), 'a'));
    expect(ids(result.current.items)).toEqual(['c', 'a', 'b']);
    act(() => result.current.onDragEnd({ dataTransfer: { dropEffect: 'none' } } as unknown as React.DragEvent));
    expect(commit).not.toHaveBeenCalled();
    expect(ids(result.current.items)).toEqual(['a', 'b', 'c']);
    expect(result.current.draggedId).toBeNull();
  });

  it('commits when the drop landed on the list, whatever effect the browser reports', () => {
    const commit = vi.fn();
    const { result } = renderHook(() => useDragReorder(A, commit));
    act(() => result.current.onDragStart(dragEvent(), 'c'));
    act(() => result.current.onDragEnter(dragEvent(), 'a'));
    const drop = { preventDefault: vi.fn() } as unknown as React.DragEvent;
    act(() => result.current.onDrop(drop));
    expect((drop.preventDefault as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
    act(() => result.current.onDragEnd({ dataTransfer: { dropEffect: 'none' } } as unknown as React.DragEvent));
    expect(commit).toHaveBeenCalledWith(['c', 'a', 'b']);
    // The drop memory does not leak into the next drag.
    act(() => result.current.onDragStart(dragEvent(), 'b'));
    act(() => result.current.onDragEnter(dragEvent(), 'a'));
    act(() => result.current.onDragEnd({ dataTransfer: { dropEffect: 'none' } } as unknown as React.DragEvent));
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('move() commits a keyboard step immediately and ignores out-of-range steps', () => {
    const commit = vi.fn();
    const { result } = renderHook(() => useDragReorder(A, commit));
    act(() => result.current.move('b', -1));
    expect(commit).toHaveBeenCalledWith(['b', 'a', 'c']);
    commit.mockClear();
    act(() => result.current.move('a', -1));
    expect(commit).not.toHaveBeenCalled();
  });
});
