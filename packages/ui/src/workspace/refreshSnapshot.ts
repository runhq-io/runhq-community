/**
 * refreshSnapshot — reconcile a workspace snapshot with a store that stayed
 * LIVE while the snapshot was in flight.
 *
 * A cold hydrate can replace every map wholesale: nothing else could have
 * written them, so the payload is the whole truth. A RECONNECT's re-hydrate
 * cannot. The workspace tree is no longer torn down for it (that teardown was
 * the bug — it ate in-progress drafts), so the user is still working while
 * `/api/init` is in flight, and on a mature workspace that is a multi-megabyte
 * round trip. Anything created in that window — by them, or pushed to them —
 * is by definition absent from a snapshot the server assembled BEFORE it, and
 * a wholesale replace would delete it from the screen it was just added to.
 *
 * The rule is decided without clocks, which would put the server's `createdAt`
 * against the client's `Date.now()` and lose to any skew:
 *
 *   keep a row the snapshot omits  ⟺  this client did not know it when the
 *                                     snapshot was requested
 *
 * Learned-after-the-request is the only case where the snapshot's silence
 * proves nothing. A row the client already held and the snapshot omits was
 * genuinely deleted/archived while the socket was down — that is exactly what
 * the wholesale replace is for, and it still applies.
 */

/** The shape every hydrated workspace entity shares: an id. */
export interface Identified {
  id: string;
}

/**
 * The ids a store held at the moment the refresh was requested. Captured
 * before the request goes out; passed back when it lands.
 */
export type SnapshotBaseline = ReadonlySet<string>;

export function baselineIds(rows: Iterable<Identified>): SnapshotBaseline {
  const ids = new Set<string>();
  for (const row of rows) ids.add(row.id);
  return ids;
}

/**
 * The rows to hydrate: everything the snapshot carries, plus the rows this
 * client learned about after the snapshot was requested.
 *
 * Order matters — the snapshot's rows come first, so a caller that builds a
 * Map from the result keeps the server's copy of any row present in both.
 */
export function reconcileRefresh<T extends Identified>(
  snapshot: readonly T[],
  current: Iterable<T>,
  baseline: SnapshotBaseline,
): T[] {
  const inSnapshot = new Set(snapshot.map((row) => row.id));
  const out = [...snapshot];
  for (const row of current) {
    if (inSnapshot.has(row.id)) continue; // the snapshot has its own copy
    if (baseline.has(row.id)) continue;   // known before the request, and gone now
    out.push(row);
  }
  return out;
}
