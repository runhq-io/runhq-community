import { eq } from 'drizzle-orm';
import type { DrizzleDb } from '../db/index.js';
import { workflowRuns } from '../db/schema.js';

/**
 * On boot, any workflow_runs row still 'running' is orphaned — the process
 * died mid-run and engine.activeLoops (in-memory) is gone. Mark them failed
 * so job/run state isn't stuck 'running' forever. Resume is intentionally
 * out of scope (a larger effort); fail-loud is the safe default.
 *
 * Mirrors WorkflowRunService.finishRun's write style: status literal +
 * `ended_at` (Drizzle prop `endedAt`) timestamp + `error` column holding a
 * JSON-stringified { nodeId, message } object.
 *
 * Returns the number of runs reaped.
 */
export function recoverOrphanedRuns(db: DrizzleDb): number {
  const orphans = db.select({ id: workflowRuns.id })
    .from(workflowRuns)
    .where(eq(workflowRuns.status, 'running'))
    .all() as Array<{ id: string }>;
  if (orphans.length === 0) return 0;
  const now = Date.now();
  for (const o of orphans) {
    db.update(workflowRuns).set({
      status: 'failed',
      endedAt: now,
      error: JSON.stringify({
        nodeId: '',
        message: 'server_restart: run was in progress when the server restarted; resume is not implemented',
      }),
    }).where(eq(workflowRuns.id, o.id)).run();
  }
  console.log(`[Recovery] Marked ${orphans.length} orphaned workflow run(s) failed (server_restart)`);
  return orphans.length;
}
