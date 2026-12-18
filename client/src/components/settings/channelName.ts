/**
 * Source-derived, deduplicated channel name. A new channel takes its source's
 * label ("Widget" / "Todo"); if that's already in use within the project we
 * append the lowest free integer suffix ("Widget 2", "Widget 3", …). Matching
 * is case-insensitive and ignores surrounding whitespace so visually-identical
 * names don't collide. Pure — no store access; callers pass the existing names.
 */
export function dedupeChannelName(base: string, existingNames: string[]): string {
  const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let n = 2;
  while (taken.has(`${base} ${n}`.toLowerCase())) n += 1;
  return `${base} ${n}`;
}
