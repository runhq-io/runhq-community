import { desc, eq } from 'drizzle-orm';
import type { DrizzleDb } from '../db/index.js';
import { workflowAuditLog, type WorkflowAuditLogRow } from '../db/schema.js';

/**
 * Read-only access to the workflow audit log. Mutations go through
 * {@link WorkflowPatchService.apply}, which writes audit rows in the same
 * transaction as the workflow update so list/get always see a consistent
 * view of the patch history.
 */
export class WorkflowAuditLogService {
  constructor(private db: DrizzleDb) {}

  /**
   * Most recent `limit` audit rows for a workflow, newest first by
   * `occurredAt`. Used by the operator UI's history panel and by revert
   * tools that need to find a recent patch by id.
   */
  listForWorkflow(workflowId: string, limit: number): WorkflowAuditLogRow[] {
    return this.db.select().from(workflowAuditLog)
      .where(eq(workflowAuditLog.workflowId, workflowId))
      .orderBy(desc(workflowAuditLog.occurredAt))
      .limit(limit)
      .all();
  }

  getById(id: string): WorkflowAuditLogRow | undefined {
    const rows = this.db.select().from(workflowAuditLog).where(eq(workflowAuditLog.id, id)).limit(1).all();
    return rows[0];
  }
}
