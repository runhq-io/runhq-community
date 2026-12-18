import fs from 'node:fs';
import path from 'node:path';

/**
 * Which project checkouts a deploy is running in right now, and the rule that
 * keeps the workspace's base sync from moving one under it.
 *
 * A deploy runs its tests and then its deploy command IN the project's own
 * checkout (`DeployService` never checks anything out — the commands need the
 * checkout's untracked `.env`, `vendor/`, `node_modules`). The base sync
 * fast-forwards that same checkout after every merge, push and boot. Unguarded,
 * a merge landing during a 20-minute test run moved the files under it: test
 * files loaded at one commit and app files at the next, and a suite that
 * passes at each commit failed on the mix (seen on a production project's staging deploy).
 *
 * So the two take turns, decided here and nowhere else:
 *   · a deploy holds a LEASE on its folder from the moment it starts until its
 *     run ends, by any road (pass, fail, stop, an orphan reaped);
 *   · a base sync claims the folder for the length of its MOVE (the fast-
 *     forward itself — not its fetch) and is refused while any lease is held.
 *     The refused sync is applied when the last lease goes ({@link onFree});
 *   · a deploy starting while a move is under way waits for that move
 *     ({@link whenNotMoving}) — a run must never begin on a half-updated tree.
 *
 * Keyed by the folder, not the project: two environments of one project
 * deploying at once hold two leases on one checkout, and it is free only when
 * neither runs. In memory on purpose: a lease is a live process in this
 * server, and a restart ends every one of them.
 */
export class DeployCheckoutGuard {
  /** Run id → the folder key its lease is on. */
  private readonly leases = new Map<string, string>();
  /** Folder key → the moves under way there, each settled when it ends. */
  private readonly moves = new Map<string, Set<Promise<void>>>();
  private readonly freeListeners = new Set<(folderKey: string) => void>();

  /** The folder as one key however it is spelled (trailing slash, symlinked path). */
  static key(folder: string): string {
    const resolved = path.resolve(folder);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved; // gone or unreadable: its spelling is all there is
    }
  }

  /** A deploy run started in `folder`. Idempotent per run. */
  acquire(runId: string, folder: string): void {
    this.leases.set(runId, DeployCheckoutGuard.key(folder));
  }

  /**
   * The run is over. Idempotent — every road a run ends by calls it, and some
   * cross (an exit handler, then the orphan reap). When it was the folder's
   * last lease, {@link onFree} listeners hear of it.
   */
  release(runId: string): void {
    const folderKey = this.leases.get(runId);
    if (folderKey === undefined) return;
    this.leases.delete(runId);
    if (this.leasedKey(folderKey)) return;
    for (const listener of [...this.freeListeners]) {
      try {
        listener(folderKey);
      } catch (err) {
        console.warn(`[deploy-checkout] free listener for ${folderKey} threw:`, err);
      }
    }
  }

  /** Is a deploy running in `folder`? */
  inUse(folder: string): boolean {
    return this.leasedKey(DeployCheckoutGuard.key(folder));
  }

  /**
   * Claim `folder` for a base sync's move. `null` while a deploy holds it (the
   * caller must not move it); otherwise the function that ends the move —
   * call it in a `finally`. Synchronous on purpose: the check and the claim
   * can have nothing in between, or a deploy could start in the gap.
   */
  beginMove(folder: string): (() => void) | null {
    const folderKey = DeployCheckoutGuard.key(folder);
    if (this.leasedKey(folderKey)) return null;
    let end!: () => void;
    const move = new Promise<void>((resolve) => { end = resolve; });
    // Usually one at a time (the base-sync queue serialises a project's
    // syncs), but two projects may share a checkout.
    const under = this.moves.get(folderKey) ?? new Set<Promise<void>>();
    under.add(move);
    this.moves.set(folderKey, under);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      under.delete(move);
      if (under.size === 0 && this.moves.get(folderKey) === under) this.moves.delete(folderKey);
      end();
    };
  }

  /**
   * Resolves once no move is under way in `folder`. A deploy awaits this and
   * then {@link acquire}s with no `await` in between: a move only begins
   * through the synchronous {@link beginMove}, which a lease refuses.
   */
  async whenNotMoving(folder: string): Promise<void> {
    const folderKey = DeployCheckoutGuard.key(folder);
    for (let under = this.moves.get(folderKey); under; under = this.moves.get(folderKey)) await Promise.all(under);
  }

  /** Is a base sync moving `folder` right now? Lets a caller skip the await. */
  isMoving(folder: string): boolean {
    return this.moves.has(DeployCheckoutGuard.key(folder));
  }

  /** Hear when a folder's last deploy lease is released. Returns the unsubscribe. */
  onFree(listener: (folderKey: string) => void): () => void {
    this.freeListeners.add(listener);
    return () => { this.freeListeners.delete(listener); };
  }

  private leasedKey(folderKey: string): boolean {
    for (const key of this.leases.values()) if (key === folderKey) return true;
    return false;
  }
}
