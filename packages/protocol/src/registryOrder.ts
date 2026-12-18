/**
 * `base`, with each addition placed right after the id it names — in the
 * order given, so an addition may follow an earlier one. An addition whose
 * anchor is nowhere goes last. How an edition's tools and settings sections
 * (edition.ts) take their place in the shared order.
 */
export function insertAfter<T extends string>(base: readonly T[], additions: readonly { id: T; after: string }[]): T[] {
  const out = [...base];
  for (const { id, after } of additions) {
    if (out.includes(id)) continue;
    const at = out.indexOf(after as T);
    if (at === -1) out.push(id);
    else out.splice(at + 1, 0, id);
  }
  return out;
}
