import { foldBaseSyncArrival, type BaseBranchSyncedPayload } from '@runhq/server-protocol';
import type { ServerEventBus } from '../../events/ServerEventBus.js';

/** What the registry needs to know about a project: which checkout, repo and base an outcome was about. */
export interface RegistryProject {
  /** The checkout the sync ran in — a different folder is a different verdict. */
  startingFolder?: string | null;
  baseBranch?: string | null;
  github?: { repoOwner?: string | null; repoName?: string | null } | null;
}

/**
 * The most recent outcome of reconciling each project's LOCAL base branch with
 * GitHub — readable on demand, because the broadcast alone is not enough.
 *
 * `base-branch:synced` is pushed to whoever is connected at that moment. Two
 * cases have nobody: the boot-time catch-up (it runs before any browser has
 * reconnected to the freshly started workspace) and any sync that lands while
 * a viewer's WebSocket is between reconnects. A refused fast-forward in either
 * is exactly the "preview shows stale code and nothing says why" situation the
 * alert exists to end, so the client asks for the latest result whenever it
 * opens a project or reconnects (`GET /api/projects/:id/base-branch-sync`).
 *
 * An outcome is only ever true of the checkout, repo link and base it was
 * measured against, so each entry carries that fingerprint and is served only
 * while the project still matches it. On a mismatch the entry is DROPPED, not
 * merely hidden: relink the project, move its base or point it at another
 * folder and the old verdict is no longer known — and changing back does not
 * resurrect it, because nothing has re-measured the checkout since. (Judged at
 * read time from the project's CURRENT settings rather than by listening for
 * edit events: a link/unlink route that forgets to emit one can't leak a stale
 * verdict this way.) The base in the fingerprint is the one the sync actually
 * ran against (`sync.baseBranch`), so a base changed while a sync was in
 * flight can never file the old base's verdict under the new one.
 *
 * One move of the base is reported more than once — GitHub's push webhook,
 * the PR merge itself — and only some reports name the merged branch, the job
 * the failure stems from. Arrivals are folded with the same rule the browser
 * store uses ({@link foldBaseSyncArrival}): a repeat of the standing failure
 * that names the branch attributes the record, and a repeat that does not
 * cannot take that back. A client that hydrates late thus learns whose the
 * failure is regardless of which report happened to land last.
 *
 * In-memory: the state it mirrors (the checkout vs origin) is re-derived on
 * every boot by the catch-up pass, so persisting it would only ever be stale.
 */
export class BaseBranchSyncRegistry {
  private readonly latest = new Map<string, { payload: BaseBranchSyncedPayload; fingerprint: string | null }>();

  constructor(
    eventBus: ServerEventBus,
    private readonly projects: { get(projectId: string): RegistryProject | null },
  ) {
    eventBus.on('base-branch:synced', (payload) => {
      const fingerprint = this.fingerprint(payload.projectId, payload.sync.baseBranch);
      if (fingerprint === null) return; // unlinked or gone by the time it finished — nothing to file it under
      const standing = this.latest.get(payload.projectId);
      // A standing record measured against another link/base is not the same
      // failure however alike it reads; only a live one is folded into.
      const folded = foldBaseSyncArrival(standing?.fingerprint === fingerprint ? standing.payload : null, payload);
      this.latest.set(payload.projectId, { payload: folded.payload, fingerprint });
    });
    // A deleted project must not linger in memory (or answer for a re-used id).
    eventBus.on('project:change', (project, action) => {
      if (action === 'deleted') this.latest.delete(project.id);
    });
  }

  /** The recorded failure has been verified over (the base is current now). */
  forget(projectId: string): void {
    this.latest.delete(projectId);
  }

  get(projectId: string): BaseBranchSyncedPayload | null {
    return this.standing(projectId)?.payload ?? null;
  }

  /**
   * The live record together with the checkout/link/base it was measured
   * against (`folder|owner/repo@base`). Anything that caches state about a
   * record (the recheck's ref snapshot and watchers) keys it on this: the same
   * failure measured in another checkout is a different failure.
   */
  standing(projectId: string): { payload: BaseBranchSyncedPayload; fingerprint: string } | null {
    const entry = this.latest.get(projectId);
    if (!entry) return null;
    const project = this.projects.get(projectId);
    const now = project ? this.fingerprint(projectId, project.baseBranch ?? '') : null;
    if (now === null || now !== entry.fingerprint) {
      this.latest.delete(projectId);
      return null;
    }
    return { payload: entry.payload, fingerprint: now };
  }

  /** `folder|owner/repo@base` for the project as configured right now; null when unlinked or gone. */
  private fingerprint(projectId: string, baseBranch: string): string | null {
    const project = this.projects.get(projectId);
    const link = project?.github;
    if (!project || !link?.repoOwner || !link.repoName) return null;
    return `${project.startingFolder ?? ''}|${link.repoOwner.toLowerCase()}/${link.repoName.toLowerCase()}@${baseBranch}`;
  }
}
