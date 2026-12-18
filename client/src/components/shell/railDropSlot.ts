/**
 * Drag-to-reorder geometry for the server rail.
 *
 * A drop lands in an insertion SLOT — the position between two squares —
 * not "above/below a square". Slot `i` means "before row i"; slot `n` means
 * "after the last row". Resolving the cursor straight to a slot is what makes
 * every gap between two squares exactly ONE drop position with ONE line:
 * "below A" and "above B" were the same slot drawn at two different edges.
 */

export interface RailRowBox {
  top: number;
  bottom: number;
}

/** The slot the cursor at `y` points into: the number of rows whose vertical midpoint is above it. */
export function railDropSlot(rows: readonly RailRowBox[], y: number): number {
  let slot = 0;
  for (const row of rows) {
    if (y >= (row.top + row.bottom) / 2) slot++;
    else break;
  }
  return slot;
}

/** Where the slot's single line is drawn: centred in the gap between its two rows. */
export function railDividerY(rows: readonly RailRowBox[], slot: number): number {
  const gap = rows.length > 1 ? rows[1].top - rows[0].bottom : 0;
  if (slot <= 0) return rows[0].top - gap / 2;
  if (slot >= rows.length) return rows[rows.length - 1].bottom + gap / 2;
  return (rows[slot - 1].bottom + rows[slot].top) / 2;
}

/**
 * `ids` with `ids[fromIdx]` moved into `slot`, or `null` when that slot is
 * the dragged square's own position (directly above or below it) — dropping
 * there changes nothing, so it is not offered as a target.
 */
export function moveToSlot(ids: readonly string[], fromIdx: number, slot: number): string[] | null {
  if (fromIdx < 0 || fromIdx >= ids.length) return null;
  if (slot === fromIdx || slot === fromIdx + 1) return null;
  const next = [...ids];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(slot > fromIdx ? slot - 1 : slot, 0, moved);
  return next;
}
