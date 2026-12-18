import fs from 'node:fs';
import path from 'node:path';
import { isBaseSyncFailure, baseSyncFailureKey, type BaseBranchSyncedPayload } from '@runhq/server-protocol';
import type { ServerEventBus } from '../../events/ServerEventBus.js';

/** Where a project's base branch and `origin/<base>` point. */
export interface BaseRefs {
  local: string;
  remote: string;
}

export interface BaseSyncRecheckRepo {
  baseRefs(projectId: string, baseBranch: string): Promise<BaseRefs | null>;
  gitDirs(projectId: string): Promise<{ gitDir: string; commonDir: string } | null>;
}

/**
 * What {@link BaseSyncRecheck.recheck} found:
 *   · `standing` — the failure still stands;
 *   · `resolved` — it was over, and that has just been announced;
 *   · `none` — the workspace's latest outcome for the project is not a failure
 *     (already cleared, or it synced fine);
 *   · `unknown` — no outcome on record: not measured since the workspace
 *     started (the boot catch-up has not run yet), or measured against a
 *     checkout/link the project no longer uses. Not evidence of anything.
 */
export type RecheckVerdict = 'standing' | 'resolved' | 'none' | 'unknown';

/** A directory watch: `onChange` on any entry change; `close` releases it. */
export type WatchDir = (dir: string, onChange: () => void) => { close(): void };

const watchDir: WatchDir = (dir, onChange) => {
  const watcher = fs.watch(dir, { persistent: false }, () => onChange());
  // A watched directory can vanish (the checkout was deleted) or the kernel can
  // run out of watches mid-flight; neither may take the server down.
  watcher.on('error', (err) => console.warn(`[base-sync-recheck] watch on ${dir} failed:`, err));
  return watcher;
};

/**
 * Whether a standing failure is over, judged from the refs.
 *
 * Every failure but `fetch_failed` was measured AFTER a successful fetch with
 * the local base short of `origin/<base>` (see `syncBaseAfterMerge`), so the
 * two refs agreeing now means the base has since been caught up.
 * `fetch_failed` says nothing about the refs — they typically agree already,
 * against a stale `origin/<base>` — so it is over only once `origin/<base>`
 * has moved off the tip the failed fetch left it at (`originTip`, recorded by
 * the sync itself, so a fix landing moments later is measured against the
 * right baseline) and the local base followed it.
 */
export function standingFailureResolved(sync: BaseBranchSyncedPayload['sync'], now: BaseRefs | null): boolean {
  if (!now || now.local !== now.remote) return false;
  if (sync.outcome !== 'fetch_failed') return true;
  // No `origin/<base>` at all when the fetch failed: one exists now, so a fetch got through.
  return sync.originTip === undefined || now.remote !== sync.originTip;
}

interface Armed {
  baseBranch: string;
  /**
   * The failure this arm was taken for AND the checkout it was measured in —
   * either differing re-arms. The same failure reported from another folder
   * or repo link is another failure: its snapshot and git dir are not these.
   */
  key: string;
  watchers: Array<{ close(): void }>;
  timer: ReturnType<typeof setTimeout> | null;
  /** A check is running; `again` asks for one more when it finishes. */
  checking: boolean;
  again: boolean;
}

/**
 * Ends a standing "local base wasn't updated" failure the moment the checkout
 * is caught up by ANYONE — not only by the workspace's own next sync.
 *
 * The failure is raised by a sync RunHQ ran (a merge, a push webhook, the boot
 * catch-up), and until this existed only another such sync, or a browser
 * re-reading it on page load, could end it. But the fix almost never comes from
 * RunHQ: a coder handed the job by "Sync in a job" stashes, pulls and restores
 * the edit, or the user pulls by hand in a terminal. Nothing told anyone, so the
 * header chip kept saying "Local main not updated" for hours over a checkout
 * that was current, and its "Sync in a job" sent a coder to fix a problem that
 * no longer existed.
 *
 * So while a failure stands, the project's git directory is watched: every ref
 * update, fetch, merge and pull writes into it. On a change the two refs are
 * re-read (cheap, local) and, once the failure is over by
 * {@link standingFailureResolved}, it is announced the way any sync outcome is
 * — a `base-branch:synced` with `already_current` — which clears the registry
 * and every connected browser's chip and modal at once. The on-demand read and
 * the "Sync in a job" dispatch ask {@link recheck} too, so all three agree.
 *
 * Must be constructed AFTER the {@link BaseBranchSyncRegistry} it reads: both
 * listen to `base-branch:synced`, and this one decides from the registry's
 * already-folded record.
 */
export class BaseSyncRecheck {
  private readonly armed = new Map<string, Armed>();
  private readonly offs: Array<() => void> = [];

  constructor(
    private readonly eventBus: ServerEventBus,
    private readonly registry: { standing(projectId: string): { payload: BaseBranchSyncedPayload; fingerprint: string } | null },
    private readonly repo: BaseSyncRecheckRepo,
    private readonly opts: { debounceMs?: number; watch?: WatchDir } = {},
  ) {
    const onSynced = (payload: BaseBranchSyncedPayload) => { void this.onOutcome(payload.projectId); };
    // A repointed or relinked project leaves its old arm measuring a checkout
    // nobody is warned about any more (the registry drops the record silently,
    // judging it at read time): let it go now rather than on its next change.
    const onProject = (project: { id: string }, action: string) => {
      if (action === 'deleted' || this.failureOf(project.id)?.key !== this.armed.get(project.id)?.key) this.disarm(project.id);
    };
    eventBus.on('base-branch:synced', onSynced);
    eventBus.on('project:change', onProject);
    this.offs.push(
      () => eventBus.off('base-branch:synced', onSynced),
      () => eventBus.off('project:change', onProject),
    );
  }

  /**
   * Re-measure the project's standing failure now. When it is over, announce it
   * (clearing the registry and every viewer). See {@link RecheckVerdict}.
   */
  async recheck(projectId: string): Promise<RecheckVerdict> {
    const standing = this.failureOf(projectId);
    if (!standing) return this.noFailureVerdict(projectId);
    const now = await this.repo.baseRefs(projectId, standing.payload.sync.baseBranch).catch(() => null);
    // Re-read: another report (a concurrent recheck's clear, a new failure, a
    // relink) may have replaced the record while the refs were read.
    const latest = this.failureOf(projectId);
    if (!latest) return this.noFailureVerdict(projectId);
    if (latest.key !== standing.key) return 'standing'; // a different failure now; its own arm judges it
    // A repeat of this failure landed during the read and moved its baseline
    // (a later failed fetch, a newer `originTip`). The refs were read before it,
    // so they say nothing about it: judge it on the next change (that fetch
    // wrote into the watched git dir), never this snapshot against that baseline.
    if (latest.payload.sync.originTip !== standing.payload.sync.originTip) return 'standing';
    if (!standingFailureResolved(latest.payload.sync, now)) return 'standing';
    const current = latest.payload; // may name the job by now (an 'attributed' fold keeps the key)
    this.eventBus.emit('base-branch:synced', {
      ...current,
      sync: { baseBranch: current.sync.baseBranch, outcome: 'already_current' },
    });
    return 'resolved';
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    for (const projectId of [...this.armed.keys()]) this.disarm(projectId);
  }

  /** No failure stands: is that a recorded outcome (`none`) or no record at all (`unknown`)? */
  private noFailureVerdict(projectId: string): 'none' | 'unknown' {
    return this.registry.standing(projectId) ? 'none' : 'unknown';
  }

  /** The project's standing failure and its arm key, or null when none stands. */
  private failureOf(projectId: string): { payload: BaseBranchSyncedPayload; key: string } | null {
    const standing = this.registry.standing(projectId);
    if (!standing || !isBaseSyncFailure(standing.payload.sync)) return null;
    return { payload: standing.payload, key: `${standing.fingerprint}\u0000${baseSyncFailureKey(standing.payload.sync)}` };
  }

  private async onOutcome(projectId: string): Promise<void> {
    const standing = this.failureOf(projectId);
    if (!standing) {
      this.disarm(projectId);
      return;
    }
    const { key } = standing;
    if (this.armed.get(projectId)?.key === key) return; // the same failure, in the same checkout, reported again
    this.disarm(projectId);
    const baseBranch = standing.payload.sync.baseBranch;
    const entry: Armed = { baseBranch, key, watchers: [], timer: null, checking: false, again: false };
    this.armed.set(projectId, entry);

    const dirs = await this.repo.gitDirs(projectId).catch(() => null);
    if (this.armed.get(projectId) !== entry) return; // superseded while reading
    if (dirs) entry.watchers = this.watchCheckout(dirs, baseBranch, () => this.schedule(projectId, entry));
    // The fix may already have landed between the failed sync and this arm.
    this.schedule(projectId, entry);
  }

  /**
   * The directories whose entries change when the base or `origin/<base>`
   * moves (inotify is not recursive, so each is named):
   *   · the common git dir — `packed-refs`, and for an ordinary clone the
   *     `ORIG_HEAD`/`FETCH_HEAD`/`index` every merge, pull and fetch writes;
   *   · the checkout's own git dir when it is a linked worktree, where those
   *     per-worktree files live instead;
   *   · the directories holding the two loose refs (git replaces a ref file by
   *     rename, which the parent's watch sees). One that does not exist yet (a
   *     `release/2.0` base whose refs are packed) is watched at its nearest
   *     existing ancestor, whose entry appears when git creates it;
   *   · `reftable/`, where a reftable repository keeps every ref.
   * A write deeper than these is caught by the on-demand read and the dispatch
   * re-check rather than live.
   */
  private watchCheckout(
    { gitDir, commonDir }: { gitDir: string; commonDir: string },
    baseBranch: string,
    onChange: () => void,
  ): Array<{ close(): void }> {
    const watch = this.opts.watch ?? watchDir;
    const nearestExisting = (dir: string): string => {
      while (dir.startsWith(commonDir + path.sep) && !fs.existsSync(dir)) dir = path.dirname(dir);
      return dir;
    };
    const dirs = new Set([
      commonDir,
      gitDir,
      nearestExisting(path.dirname(path.join(commonDir, 'refs', 'heads', baseBranch))),
      nearestExisting(path.dirname(path.join(commonDir, 'refs', 'remotes', 'origin', baseBranch))),
      path.join(commonDir, 'reftable'),
    ]);
    const watchers: Array<{ close(): void }> = [];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        watchers.push(watch(dir, onChange));
      } catch (err) {
        // Out of inotify watches, or the directory went away. The on-demand
        // read and the dispatch still re-check; only the live clear is lost.
        console.warn(`[base-sync-recheck] cannot watch ${dir}:`, err);
      }
    }
    return watchers;
  }

  /** Coalesce a burst of git writes (a pull touches several files) into one check. */
  private schedule(projectId: string, entry: Armed): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.runCheck(projectId, entry);
    }, this.opts.debounceMs ?? 250);
    entry.timer.unref?.();
  }

  private async runCheck(projectId: string, entry: Armed): Promise<void> {
    if (this.armed.get(projectId) !== entry) return;
    // The registry drops a record silently when the project is repointed or
    // relinked (it judges that at read time). This arm then watches a checkout
    // nobody is warned about any more: let it go.
    if (this.failureOf(projectId)?.key !== entry.key) {
      this.disarm(projectId);
      return;
    }
    if (entry.checking) {
      entry.again = true;
      return;
    }
    entry.checking = true;
    try {
      // A resolved check emits `base-branch:synced`, which disarms this entry.
      await this.recheck(projectId);
    } catch (err) {
      console.warn(`[base-sync-recheck] re-check of ${projectId} failed:`, err);
    } finally {
      entry.checking = false;
      if (entry.again && this.armed.get(projectId) === entry) {
        entry.again = false;
        this.schedule(projectId, entry);
      }
    }
  }

  private disarm(projectId: string): void {
    const entry = this.armed.get(projectId);
    if (!entry) return;
    this.armed.delete(projectId);
    if (entry.timer) clearTimeout(entry.timer);
    for (const w of entry.watchers) w.close();
  }
}
