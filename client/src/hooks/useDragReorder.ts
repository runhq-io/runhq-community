/**
 * useDragReorder — drag-and-drop (and keyboard) reordering for a flat list of
 * identified entities.
 *
 * The list stays under the OWNER's control: the hook never mutates it. While a
 * drag is in flight it keeps a local id order so rows can shuffle live under
 * the cursor, and on drop it hands the final order to `commit` — which is where
 * the optimistic store update + persistence happens. Nothing is committed when
 * the drag ends where it started, so a stray click-drag costs no request.
 *
 * `move` is the keyboard/touch equivalent: HTML5 drag events don't exist for
 * either, so every surface that uses this hook can wire ↑/↓ (or buttons) to the
 * same reorder without a second code path.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface DragReorderApi<T> {
  /** `items`, reordered to reflect an in-flight drag (identical to `items` otherwise). */
  items: T[];
  /** The id being dragged, or null. Callers use it to dim the source row. */
  draggedId: string | null;
  onDragStart: (e: React.DragEvent, id: string) => void;
  onDragEnter: (e: React.DragEvent, id: string) => void;
  /**
   * Wire to EVERY drop target of the list, beside `onDragEnter`. A release
   * on the list is a successful drop whatever `dropEffect` the browser then
   * reports on dragend (Safari says 'none' even then) — a consumer that
   * leaves this unwired has its good drops snapped back on such a browser.
   */
  onDrop: (e: React.DragEvent) => void;
  /**
   * Commits the live order — unless the drag was cancelled: Escape, or a
   * release over nothing that accepted the drop, ends with `dropEffect`
   * 'none' and no drop on the list, and the list snaps back.
   */
  onDragEnd: (e?: React.DragEvent) => void;
  /**
   * Move one item `delta` slots (negative = towards the front) and commit
   * immediately. Out-of-range moves are no-ops, so callers can wire ↑/↓ keys
   * without bounds-checking at the edges.
   */
  move: (id: string, delta: number) => void;
}

/** True when the two id lists differ in length or in any position. */
function orderChanged(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return true;
  return a.some((id, i) => id !== b[i]);
}

export function useDragReorder<T extends { id: string }>(
  items: T[],
  commit: (orderedIds: string[]) => void,
): DragReorderApi<T> {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [localOrder, setLocalOrder] = useState<string[] | null>(null);
  const initialOrderRef = useRef<string[] | null>(null);
  /** Whether this drag was released on one of the list's own targets. */
  const droppedRef = useRef(false);

  const ordered = useMemo(() => {
    if (!localOrder) return items;
    const byId = new Map(items.map((item) => [item.id, item]));
    const out: T[] = [];
    for (const id of localOrder) {
      const item = byId.get(id);
      if (item) out.push(item);
    }
    // Items that appeared mid-drag (another client created one over the socket)
    // are appended rather than dropped — the list must never lose a row just
    // because it wasn't there when the drag started.
    const known = new Set(localOrder);
    for (const item of items) if (!known.has(item.id)) out.push(item);
    return out;
  }, [items, localOrder]);

  const onDragStart = useCallback((e: React.DragEvent, id: string) => {
    e.dataTransfer.effectAllowed = 'move';
    // Some browsers refuse to start a drag without payload on the transfer.
    e.dataTransfer.setData('text/plain', id);
    const ids = items.map((item) => item.id);
    initialOrderRef.current = ids;
    droppedRef.current = false;
    setLocalOrder(ids);
    setDraggedId(id);
  }, [items]);

  const onDragEnter = useCallback((_e: React.DragEvent, hoverId: string) => {
    // Not our drag (another list's — the pane nests one inside another — or
    // something dragged in from outside): stay a pure view of `items`.
    // Snapshotting a local order here would freeze this list against every
    // reorder its owner passes in until a drag of its own reset it.
    if (!draggedId || draggedId === hoverId) return;
    setLocalOrder((prev) => {
      const base = prev ?? items.map((item) => item.id);
      const fromIndex = base.indexOf(draggedId);
      const toIndex = base.indexOf(hoverId);
      if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return base;
      const next = [...base];
      next.splice(fromIndex, 1);
      next.splice(toIndex, 0, draggedId);
      return next;
    });
  }, [draggedId, items]);

  const onDrop = useCallback((e: React.DragEvent) => {
    // Accept it here so the browser never treats the payload as navigation.
    e.preventDefault();
    droppedRef.current = true;
  }, []);

  const onDragEnd = useCallback((e?: React.DragEvent) => {
    const finalOrder = localOrder;
    const initial = initialOrderRef.current;
    const dropped = droppedRef.current;
    setDraggedId(null);
    setLocalOrder(null);
    initialOrderRef.current = null;
    droppedRef.current = false;
    if (!finalOrder || !initial) return;
    const cancelled = !dropped && e?.dataTransfer?.dropEffect === 'none';
    if (!cancelled && orderChanged(finalOrder, initial)) commit(finalOrder);
  }, [localOrder, commit]);

  const move = useCallback((id: string, delta: number) => {
    const ids = items.map((item) => item.id);
    const from = ids.indexOf(id);
    if (from === -1) return;
    const to = from + delta;
    if (to < 0 || to >= ids.length) return;
    const next = [...ids];
    next.splice(from, 1);
    next.splice(to, 0, id);
    commit(next);
  }, [items, commit]);

  // A drop landing outside any row would otherwise be treated as navigation by
  // the browser (it opens the dragged text/plain payload); swallow it for the
  // lifetime of the drag so an off-target release just cancels. (The list's
  // own targets accept theirs in `onDrop`, which also marks the drop as
  // landed — this document-level catch never does.)
  useEffect(() => {
    if (!draggedId) return;
    const onDocDrop = (e: DragEvent) => { e.preventDefault(); };
    document.addEventListener('drop', onDocDrop);
    return () => document.removeEventListener('drop', onDocDrop);
  }, [draggedId]);

  return { items: ordered, draggedId, onDragStart, onDragEnter, onDrop, onDragEnd, move };
}
