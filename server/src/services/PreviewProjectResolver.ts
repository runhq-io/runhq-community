import type { Job, Project , SlotOccupantRef } from '@runhq/server-protocol';
import { localPortOfBrowserUrl, projectMadePortPublic, projectUsesPort } from '@runhq/server-protocol';
import type { JobService } from './JobService.js';
import type { ProjectService } from './TankService.js';

/**
 * Pure function: given a slice of `jobs` and a port, return the `projectId`
 * of the active job currently claiming that port, or null.
 *
 * Conflict policy: if more than one un-archived job has the same `previewPort`
 * (a transient race during respawn), the most-recently-updated row wins.
 * That's the row whose process is most likely currently bound — older
 * `previewPort` values lag during teardown.
 *
 * Archived jobs are ignored: their `previewPort` is stale.
 */
export function resolveProjectIdForPort(
  jobs: Job[],
  port: number | null | undefined,
): string | null {
  if (!port) return null;
  let best: Job | null = null;
  for (const j of jobs) {
    if (j.archivedAt) continue;
    if (j.previewPort !== port) continue;
    if (!best || (j.updatedAt ?? 0) > (best.updatedAt ?? 0)) {
      best = j;
    }
  }
  return best?.projectId ?? null;
}

/**
 * Pure function: which project OWNS this port, independently of any job?
 *
 * A preview of the main checkout (the project's own dev server) has no job
 * claiming its port, so `resolveProjectIdForPort` alone can never identify it.
 * Two signals say a project owns a port:
 *   - slot mode pins the project to a single port (`previewBasePort`);
 *   - a browser tab's address names the LOCAL port the project's dev server runs on (`localPortOfBrowserUrl`).
 *
 * Fail closed on ambiguity: if two or more DISTINCT projects match, we cannot
 * tell whose preview this is, and resolving to the wrong one would show one
 * project's widget on another project's page. Both signals pointing at the
 * SAME project is not ambiguous.
 */
export function resolveProjectIdForPortFromProjects(
  projects: Project[],
  port: number | null | undefined,
): string | null {
  if (!port) return null;
  const matched = new Set<string>();
  for (const p of projects) {
    // Only browser tabs carry a URL. Unlike `isPortPublic`, the `public`
    // flag is irrelevant here: this identifies the owner, it does not
    // authorize access — widget injection already sits behind a valid
    // preview session.
    if (projectUsesPort(p, port)) matched.add(p.id);
  }
  return matched.size === 1 ? [...matched][0]! : null;
}

/**
 * Pure function: resolve a preview port to the project whose widget config
 * applies, preferring the job that claims the port.
 *
 * A job's `previewPort` is the more specific signal — it names the worktree
 * actually bound to the port right now — so a live job claim always wins.
 * Only when no active job claims the port do we ask which project owns it,
 * which is what makes a main-checkout (non-job) preview resolvable at all.
 */
export function resolveProjectIdForPreviewPort(
  jobs: Job[],
  projects: Project[],
  port: number | null | undefined,
): string | null {
  if (!port) return null;
  return resolveProjectIdForPort(jobs, port) ?? resolveProjectIdForPortFromProjects(projects, port);
}

/**
 * Convenience wrapper that uses the live JobService/ProjectService. The pure
 * forms above are what tests exercise; this is what production callers
 * (preview proxy, preview-internal route) use.
 */
export function resolveProjectIdForPortWithService(
  jobService: JobService,
  projectService: ProjectService,
  serverId: string,
  port: number | null | undefined,
): string | null {
  if (!port) return null;
  return resolveProjectIdForPreviewPort(
    jobService.listActive(serverId),
    projectService.list(serverId),
    port,
  );
}

/**
 * Pure: may someone WITHOUT workspace access open `port`?
 *
 * This is the authorization source of truth for unauthenticated public preview access. "Public" is a project's
 * statement about its OWN web page (a `public: true` browser tab on a local address); the proxy's only routing key
 * is the port number. So the switch counts only while what runs on the port is that project's page, as far as this
 * server can tell:
 *
 *  - a preview slot knows who holds the port. A worktree there is unreviewed branch code: never public. A main
 *    checkout is public only when it is the main checkout of a project that made the port public;
 *  - with no slot on the port (a dev server started by hand, split mode's main checkout) nothing says who holds
 *    it, so every other claim on the port refuses it: an active job previewing there, or another project that uses
 *    the port without having made it public. One project's switch never serves another project's page.
 *
 * Terminal/folder/activity tabs are ignored — only browser tabs are shareable.
 */
export function isPortPublic(
  projects: Project[],
  port: number | null | undefined,
  occupantForPort?: (port: number) => SlotOccupantRef | null,
  jobs: Job[] = [],
): boolean {
  if (!port) return false;

  const publicFor = new Set(projects.filter((p) => projectMadePortPublic(p, port)).map((p) => p.id));
  if (publicFor.size === 0) return false;

  const occupant = occupantForPort?.(port) ?? null;

  // On a slot-mode PINNED port, public access requires that the main checkout
  // is ACTUALLY holding the port — not merely that no worktree currently claims
  // it. "No occupant" is not safe here: between a worktree being stopped and
  // its replacement acquiring the port, the slot is empty while the outgoing
  // dev server may still be serving until the reaper SIGKILLs it. Requiring a
  // positive main occupant closes that whole window instead of just the
  // probe-timeout case.
  const pinned = projects.some(
    (p) => p.previewMode === 'slot' && p.previewBasePort != null && p.previewBasePort === port,
  );
  if (pinned && occupant?.kind !== 'main') return false;

  if (occupant) {
    // A worktree occupant is unreviewed branch code; a main checkout is public only for its own project's switch.
    return occupant.kind === 'main' && publicFor.has(occupant.projectId);
  }

  // Nobody is known to hold the port: any other claim on it means it may not be the public project's page.
  if (resolveProjectIdForPort(jobs, port) !== null) return false;
  return projects.every((p) => publicFor.has(p.id) || !projectUsesPort(p, port));
}

/**
 * Convenience wrapper using the live ProjectService. The pure form above is
 * what tests exercise; this is what the preview proxy uses in production.
 */
export function isPortPublicWithService(
  projectService: ProjectService,
  serverId: string,
  port: number | null | undefined,
  slotService?: { previewForPort(port: number): SlotOccupantRef | null },
  jobService?: Pick<JobService, 'listActive'>,
): boolean {
  if (!port) return false;
  return isPortPublic(
    projectService.list(serverId),
    port,
    slotService ? (p) => slotService.previewForPort(p) : undefined,
    jobService?.listActive(serverId) ?? [],
  );
}
