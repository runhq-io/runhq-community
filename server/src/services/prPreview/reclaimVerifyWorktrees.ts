/**
 * Boot-time reclamation of throwaway "Set up with AI" verify worktrees.
 *
 * `verifyPreviewCommands` tears its scratch worktree down in a `finally`, so
 * the only way one survives is a hard stop mid-run: an OOM, a `fly machine
 * restart`, an auto-heal. Regression: a workspace was restarted while a verify boot was 2 minutes into
 * `npm install`, and the worktree it had cut, plus the multi-GB `node_modules`
 * the install had already written into it, stayed on the volume.
 *
 * The next verify for the same project deletes it before starting (that is how
 * staleness is prevented), but a user who never retries keeps paying for the
 * disk indefinitely — on a volume that is often the workspace's tightest
 * resource. Boot is the natural moment to reclaim.
 *
 * ## Why this cannot delete a LIVE worktree
 *
 * Reclamation runs off the boot path, so the server starts serving while it is
 * still working through the list — and deleting a multi-GB checkout takes tens
 * of seconds. A user retrying "Set up with AI" in that window (the likeliest
 * moment for it, since the restart is what interrupted them) would otherwise
 * have their brand-new worktree removed from under the running install. Two
 * things prevent it:
 *
 *  1. the orphan set is snapshotted SYNCHRONOUSLY, before the first await, so
 *     only worktrees that existed at boot are ever candidates; and
 *  2. each delete is taken under the project's verify gate (`lock`), which
 *     `PreviewCommandSetupService.setup()` holds for the duration of a run —
 *     so a verify and a reclaim for one project can never overlap.
 *
 * Cheap by construction: the git work only happens for a project that actually
 * has an orphan on disk, which is nearly never.
 */

import * as fs from 'node:fs';
import { verifyKey } from './verifyPreviewCommands.js';

export interface ReclaimVerifyWorktreesDeps {
  /** Projects to check — id plus the checkout the worktree was cut from. */
  projects: Array<{ id: string; startingFolder?: string | null }>;
  worktreeManager: {
    pathFor(key: string): string;
    delete(key: string, tankProjectPath: string): Promise<void>;
  };
  /**
   * Runs `fn` under the project's verify gate, or resolves null if a verify
   * holds it. Omitted (tests, or a server without the setup service) means no
   * gate — safe only because the snapshot already excludes anything created
   * after boot.
   */
  lock?: <T>(projectId: string, fn: () => Promise<T>) => Promise<T | null>;
  /** Injectable for tests. */
  exists?: (path: string) => boolean;
  onWarn?: (message: string) => void;
}

/**
 * Delete every orphaned verify worktree and return the project ids reclaimed.
 *
 * Serial on purpose: `delete` runs `git worktree remove --force`, a `worktree
 * prune`, a branch delete and an `fs.rm` of the whole checkout — three git
 * processes and a recursive unlink of a `node_modules` — and firing those in
 * parallel across a workspace's projects at boot is precisely the process
 * storm the rest of the codebase works to avoid. Never throws — reclamation is
 * housekeeping and must not be able to stop a server booting.
 */
export async function reclaimOrphanedVerifyWorktrees(
  deps: ReclaimVerifyWorktreesDeps,
): Promise<string[]> {
  const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
  const warn = deps.onWarn ?? ((m: string) => console.warn(m));
  const runLocked = deps.lock ?? (async <T>(_id: string, fn: () => Promise<T>) => fn());

  // Snapshot first, synchronously: everything below is async, and a worktree
  // that appears while we work is a LIVE one, not an orphan.
  const orphans: Array<{ id: string; startingFolder: string }> = [];
  for (const project of deps.projects) {
    const startingFolder = project.startingFolder;
    if (!startingFolder) continue;
    try {
      if (exists(deps.worktreeManager.pathFor(verifyKey(project.id)))) {
        orphans.push({ id: project.id, startingFolder });
      }
    } catch {
      // unreadable path — leave it alone rather than guess
    }
  }

  const reclaimed: string[] = [];
  for (const orphan of orphans) {
    const done = await runLocked(orphan.id, async () => {
      await deps.worktreeManager.delete(verifyKey(orphan.id), orphan.startingFolder);
      return true;
    }).catch((err) => {
      warn(
        `[preview-setup] could not reclaim orphaned verify worktree for ${orphan.id}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    });
    if (done) reclaimed.push(orphan.id);
  }
  return reclaimed;
}
