import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { BaseBranchSyncResult, BaseBranchSyncedPayload } from '@runhq/server-protocol';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import { DeployCheckoutGuard } from './DeployCheckoutGuard.js';

/** One move of the base that was deferred: what moved it, and whose merge it was. */
interface Landing {
  trigger: BaseBranchSyncedPayload['trigger'];
  branch: string | null;
}

/** A project's deferred sync of one base — every deferred move of it, applied as one. */
interface Pending {
  projectId: string;
  baseBranch: string;
  /** Where the local base stood when the first of them was deferred (`localTip`). */
  from: string | null;
  landings: Landing[];
}

export interface DeferredBaseSyncsDeps {
  eventBus: Pick<ServerEventBus, 'on' | 'off' | 'emit'>;
  guard: Pick<DeployCheckoutGuard, 'inUse' | 'beginMove' | 'onFree'>;
  repo: {
    syncBaseAfterMerge(projectId: string, baseBranch: string): Promise<BaseBranchSyncResult>;
    baseRefs(projectId: string, baseBranch: string): Promise<{ local: string; remote: string } | null>;
  };
  projects: { get(projectId: string): { startingFolder?: string | null } | null };
  /** Where the deferred syncs survive a restart; null keeps them in memory only. */
  filePath: string | null;
}

const TRIGGERS: ReadonlySet<string> = new Set(['push', 'pr_merged', 'boot']);

/**
 * Applies the base syncs a running deploy deferred (`deferred_for_deploy`, see
 * `DeployCheckoutGuard`) once the checkout is free, and reports them as the
 * syncs they would have been.
 *
 * Learns of each deferral from its `base-branch:synced` broadcast — every road
 * a sync takes (the Merge button, auto-merge, a webhook, the boot catch-up)
 * broadcasts its outcome, and the broadcast names the merged branch. When the
 * checkout's last deploy ends, the project's deferred moves are applied as ONE
 * fast-forward and announced:
 *
 *   · it took the merges → one `fast_forwarded` per merge, naming its branch,
 *     exactly what each merge would have broadcast had no deploy been running.
 *     Deploy after merging and the Fix-failed-tests redeploy start from these.
 *     A branch-less report (a push webhook) alongside named merges is one of
 *     those merges' own push and is not counted again.
 *   · it did not (a file in the way, a diverged base) → one outcome, owned by
 *     the first merge and holding back the rest (`mergedBranches`), for the
 *     same follow-up as any refused sync.
 *
 * "Took the merges" is judged against where the base stood when the first was
 * deferred, not only by this fast-forward: a hand pull or a deploy command's
 * own `git pull` may have brought them in first, and the work landed all the
 * same.
 *
 * The checkout is claimed from the moment it frees until the fast-forward is
 * done, so a deploy started by that very release (a scheduled deploy waiting
 * for the run) waits for it and ships the merge instead of the tree before it.
 *
 * Persisted, because a restart ends the deploy but not the deferral: the boot
 * catch-up would fast-forward the base without knowing whose merges it
 * carried. {@link resume} applies what the previous process left.
 */
export class DeferredBaseSyncs {
  private readonly pending = new Map<string, Pending>();
  private readonly applying = new Set<string>();
  /** A deferral or a free checkout arrived while that key was being applied: look again after. */
  private readonly again = new Set<string>();
  private readonly offs: Array<() => void> = [];
  private stopped = false;

  constructor(private readonly deps: DeferredBaseSyncsDeps) {
    for (const entry of this.load()) this.pending.set(keyOf(entry.projectId, entry.baseBranch), entry);
    const onSynced = (payload: BaseBranchSyncedPayload) => this.onSynced(payload);
    deps.eventBus.on('base-branch:synced', onSynced);
    this.offs.push(
      () => deps.eventBus.off('base-branch:synced', onSynced),
      deps.guard.onFree((folderKey) => this.onFree(folderKey)),
    );
  }

  /** Apply what a previous process deferred and could not apply before it stopped. */
  async resume(): Promise<void> {
    await Promise.all([...this.pending.keys()].map((key) => this.applyIfFree(key)));
  }

  /** Shutdown: apply nothing more. What is still deferred stays on disk for {@link resume}. */
  stop(): void {
    this.stopped = true;
    for (const off of this.offs.splice(0)) off();
  }

  /** Deferred moves waiting for a deploy, per project (diagnostics, tests). */
  deferredBranches(projectId: string): Array<string | null> {
    const out: Array<string | null> = [];
    for (const entry of this.pending.values()) {
      if (entry.projectId === projectId) out.push(...entry.landings.map((l) => l.branch));
    }
    return out;
  }

  private onSynced(payload: BaseBranchSyncedPayload): void {
    if (payload.sync.outcome !== 'deferred_for_deploy' || this.stopped) return;
    const key = keyOf(payload.projectId, payload.sync.baseBranch);
    const entry = this.pending.get(key) ?? {
      projectId: payload.projectId,
      baseBranch: payload.sync.baseBranch,
      from: null,
      landings: [],
    };
    entry.from ??= payload.sync.localTip ?? null;
    entry.landings.push({ trigger: payload.trigger, branch: payload.branch ?? null });
    this.pending.set(key, entry);
    this.persist();
    // The deploy may have ended between the deferral and its broadcast, and
    // its release then found nothing to apply.
    void this.applyIfFree(key);
  }

  private onFree(folderKey: string): void {
    for (const [key, entry] of this.pending) {
      const folder = this.folderOf(entry.projectId);
      if (folder && DeployCheckoutGuard.key(folder) === folderKey) void this.applyIfFree(key);
    }
  }

  /**
   * Apply one deferred sync now, unless a deploy still holds its checkout.
   * The checkout is claimed synchronously, before anything awaits — the
   * claim is what makes a deploy starting meanwhile wait for the merge.
   */
  private async applyIfFree(key: string): Promise<void> {
    const entry = this.pending.get(key);
    if (!entry || this.stopped) return;
    const folder = this.folderOf(entry.projectId);
    if (!folder) return; // no checkout to move; a later boot or relink re-measures it
    if (this.applying.has(key)) {
      this.again.add(key);
      return;
    }
    const endClaim = this.deps.guard.beginMove(folder);
    if (!endClaim) return; // still deploying: its release brings us back
    this.applying.add(key);
    try {
      await this.apply(key, entry);
    } catch (err) {
      // Kept: the next release, or the next boot, tries again.
      console.warn(`[deferred-base-sync] applying ${entry.projectId}'s deferred ${entry.baseBranch} sync failed:`, err);
    } finally {
      endClaim();
      this.applying.delete(key);
      if (this.again.delete(key)) void this.applyIfFree(key);
    }
  }

  private async apply(key: string, entry: Pending): Promise<void> {
    const { projectId, baseBranch } = entry;
    const taken = entry.landings.length;
    const sync = await this.deps.repo.syncBaseAfterMerge(projectId, baseBranch);
    if (sync.outcome === 'deferred_for_deploy') return; // a deploy got the checkout after all; it stays deferred

    const landed = sync.outcome === 'fast_forwarded'
      || (sync.outcome === 'already_current' && entry.from !== null
        && (await this.deps.repo.baseRefs(projectId, baseBranch).catch(() => null))?.local !== entry.from);

    // What arrived while this ran waits for its own apply.
    const landings = entry.landings.splice(0, taken);
    if (entry.landings.length === 0) this.pending.delete(key);
    this.persist();

    const named = unique(landings.map((l) => l.branch).filter((b): b is string => !!b));
    console.log(`[deferred-base-sync] ${projectId}: applied ${landings.length} deferred ${baseBranch} sync(s) after the deploy — ${sync.outcome}${named.length ? ` (${named.join(', ')})` : ''}`);
    if (landed) {
      const reports = named.length
        ? named.map((branch) => ({ branch, trigger: landings.find((l) => l.branch === branch)!.trigger }))
        : [{ branch: null, trigger: landings[0].trigger }];
      for (const { branch, trigger } of reports) {
        this.deps.eventBus.emit('base-branch:synced', {
          projectId, trigger, branch, sync: { baseBranch, outcome: 'fast_forwarded' },
        });
      }
      return;
    }
    const owner = named[0] ?? null;
    this.deps.eventBus.emit('base-branch:synced', {
      projectId,
      trigger: owner ? landings.find((l) => l.branch === owner)!.trigger : landings[0].trigger,
      branch: owner,
      sync,
      ...(named.length > 1 ? { mergedBranches: named } : {}),
    });
  }

  private folderOf(projectId: string): string | null {
    return this.deps.projects.get(projectId)?.startingFolder || null;
  }

  private load(): Pending[] {
    const file = this.deps.filePath;
    if (!file) return [];
    let parsed: { v?: number; pending?: unknown };
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return []; // nothing deferred (or unreadable): the boot catch-up still syncs every base
    }
    if (parsed?.v !== 1 || !Array.isArray(parsed.pending)) return [];
    const out: Pending[] = [];
    for (const raw of parsed.pending as Array<Partial<Pending>>) {
      if (typeof raw?.projectId !== 'string' || typeof raw.baseBranch !== 'string' || !Array.isArray(raw.landings)) continue;
      const landings = raw.landings
        .filter((l): l is Landing => !!l && TRIGGERS.has(l.trigger) && (l.branch === null || typeof l.branch === 'string'))
        .map((l) => ({ trigger: l.trigger, branch: l.branch }));
      if (landings.length === 0) continue;
      out.push({ projectId: raw.projectId, baseBranch: raw.baseBranch, from: typeof raw.from === 'string' ? raw.from : null, landings });
    }
    return out;
  }

  /** Write-then-rename, so a crash mid-write leaves the previous file intact. */
  private persist(): void {
    const file = this.deps.filePath;
    if (!file) return;
    if (this.pending.size === 0) {
      try { fs.rmSync(file, { force: true }); } catch (err) {
        console.error(`[deferred-base-sync] could not clear ${file}:`, err instanceof Error ? err.message : err);
      }
      return;
    }
    const staging = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(staging, JSON.stringify({ v: 1, pending: [...this.pending.values()] }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(staging, file);
    } catch (err) {
      try { fs.rmSync(staging, { force: true }); } catch { /* best-effort */ }
      console.error(`[deferred-base-sync] could not persist ${file}:`, err instanceof Error ? err.message : err);
    }
  }
}

function keyOf(projectId: string, baseBranch: string): string {
  return `${projectId}\u0000${baseBranch}`;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}
