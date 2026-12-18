/**
 * Compute the next default terminalId for a new terminal node, given
 * the terminalIds already used by other nodes in the workflow.
 *
 * Returns "terminal_<N>" where N is the smallest positive integer not
 * already assigned to a `terminal_<positive-integer>` id. Custom names
 * (e.g. "server", "tests") are ignored — they don't participate in the
 * numeric counter. Likewise `terminal_01` (with leading zero) and
 * `terminal_foo` (non-numeric suffix) don't count.
 */
export function nextTerminalId(existingIds: readonly (string | undefined)[]): string {
  const used = new Set<number>();
  for (const id of existingIds) {
    if (!id) continue;
    const m = id.match(/^terminal_([1-9]\d*)$/);
    if (m) used.add(parseInt(m[1], 10));
  }
  let n = 1;
  while (used.has(n)) n++;
  return `terminal_${n}`;
}
