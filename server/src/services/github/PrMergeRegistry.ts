import type { PrMergeChangePayload, PrMergeInFlight } from '@runhq/server-protocol';

/** One merge currently running in THIS process. */
export interface InFlightMerge {
  projectId: string;
  prNumber: number;
  method: 'merge' | 'squash' | 'rebase';
  /**
   * The PR's head branch, as vouched for by the executor (a safe ref name),
   * or null when the caller gave none. While the merge runs, a push of the
   * base that GitHub reports is this merge's — the base reconcile uses this
   * to say which branch's job the resulting failure stems from.
   */
  headRef: string | null;
  /** epoch ms the merge was claimed. */
  startedAt: number;
  /** null when the server runs with `authMode: 'none'`. Best-effort, always. */
  userId: string | null;
  userName: string | null;
}

export interface PrMergeRegistryDeps {
  emit(payload: PrMergeChangePayload): void;
}

/**
 * Which pull requests are being merged right now, and by whom.
 *
 * DELIBERATELY IN MEMORY. An in-flight merge is a promise held by this process —
 * an open HTTP request to the GitHub broker. `PrAuditService` learned the hard
 * way what happens when such a promise is persisted: the process exits, the
 * promise dies, the ROW survives, and the UI spins forever against something
 * nobody is left to keep (hence `reconcileStrandedAudits()`). Keeping this in a
 * Map makes the invariant structural instead of something a boot pass has to
 * repair: the record's lifetime IS the promise's lifetime. A restart drops both
 * together, and clients converge from the pull request itself.
 *
 * It is also the authority on double-merging. The client store refuses a second
 * merge too, but only within one browser; this refuses it across every tab,
 * browser and user pointed at the same pull request.
 */
export class PrMergeRegistry {
  private readonly merges = new Map<string, InFlightMerge>();

  constructor(private readonly deps: PrMergeRegistryDeps) {}

  private static key(projectId: string, prNumber: number): string {
    return `${projectId}#${prNumber}`;
  }

  /**
   * Claim the pull request for a merge. Returns false when one is already
   * running, in which case the caller MUST NOT merge.
   *
   * Check-and-set in one synchronous step — no `await` may be introduced
   * between the `has` and the `set`, or two concurrent requests both win.
   */
  claim(entry: InFlightMerge): boolean {
    const key = PrMergeRegistry.key(entry.projectId, entry.prNumber);
    if (this.merges.has(key)) return false;
    this.merges.set(key, entry);
    this.deps.emit({
      projectId: entry.projectId,
      prNumber: entry.prNumber,
      inFlight: { userId: entry.userId, userName: entry.userName, startedAt: entry.startedAt },
    });
    return true;
  }

  /**
   * Release the claim. Safe to call for a PR that was never claimed — but it
   * only broadcasts when it actually removed something, because a spurious
   * "merge ended" would clear a real holder's spinner on every connected client.
   */
  release(projectId: string, prNumber: number): void {
    const key = PrMergeRegistry.key(projectId, prNumber);
    if (!this.merges.delete(key)) return;
    this.deps.emit({ projectId, prNumber, inFlight: null });
  }

  get(projectId: string, prNumber: number): InFlightMerge | null {
    return this.merges.get(PrMergeRegistry.key(projectId, prNumber)) ?? null;
  }

  listForProject(projectId: string): InFlightMerge[] {
    return [...this.merges.values()].filter((e) => e.projectId === projectId);
  }

  /** The payload shape clients read off a pull request. */
  static toInFlight(entry: InFlightMerge | null): PrMergeInFlight | null {
    return entry ? { userId: entry.userId, userName: entry.userName, startedAt: entry.startedAt } : null;
  }
}
