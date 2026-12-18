/**
 * Queued deploys — "deploy this too, once the one running now ends".
 *
 * A deploy to an environment that is already deploying cannot start (deploys
 * are serialized per environment), and the run in flight started before the
 * newest merge, so it does not carry it. Rather than wait for it to end, or
 * stop it and hold back what it is shipping, a person queues the next deploy:
 * the workspace starts it, with the steps they ticked, the moment the running
 * one ends — however it ends.
 *
 * At most ONE queued deploy per environment: a deploy ships the branch as it
 * stands when it starts, so a second queued deploy would carry nothing the
 * first does not. Queueing again replaces the earlier one (its steps, and who
 * queued it).
 *
 * Stored on the project (`Project.queuedDeploys`), so a restart keeps it.
 */
import type { AutomationActor } from './autoFixTests.js';

export interface QueuedDeploy {
  environmentId: string;
  /** When it was queued (epoch ms). */
  queuedAt: number;
  /** Who queued it — the run it starts is theirs. */
  queuedBy: AutomationActor;
  /** Run without the test gate (the launcher's Tests step unticked). */
  skipTests: boolean;
  /** Exactly the audits to run, by id (empty: none). */
  auditIds: string[];
}

/** The stored queued deploys, dropping anything that does not parse and any second entry for an environment. */
export function readQueuedDeploys(raw: unknown): QueuedDeploy[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedDeploy[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const by = (r.queuedBy ?? null) as Partial<AutomationActor> | null;
    const environmentId = typeof r.environmentId === 'string' && r.environmentId ? r.environmentId : null;
    const userId = typeof by?.userId === 'string' && by.userId ? by.userId : null;
    if (!environmentId || !userId || typeof r.queuedAt !== 'number' || !Number.isFinite(r.queuedAt)) continue;
    if (out.some((q) => q.environmentId === environmentId)) continue;
    out.push({
      environmentId,
      queuedAt: r.queuedAt,
      queuedBy: { userId, userName: typeof by?.userName === 'string' && by.userName ? by.userName : userId },
      skipTests: r.skipTests === true,
      auditIds: Array.isArray(r.auditIds) ? r.auditIds.filter((id): id is string => typeof id === 'string') : [],
    });
  }
  return out;
}

/** Put `queued` in place of any queued deploy for its environment. */
export function withQueuedDeploy(list: readonly QueuedDeploy[] | null | undefined, queued: QueuedDeploy): QueuedDeploy[] {
  return [...(list ?? []).filter((q) => q.environmentId !== queued.environmentId), queued];
}

/** The list without the queued deploy for `environmentId`. */
export function withoutQueuedDeploy(list: readonly QueuedDeploy[] | null | undefined, environmentId: string): QueuedDeploy[] {
  return (list ?? []).filter((q) => q.environmentId !== environmentId);
}
