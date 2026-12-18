import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { workflowAuditLog } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowAuditLogService } from './auditLog.js';

describe('WorkflowAuditLogService', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('listForWorkflow returns rows newest-first with limit', () => {
    const db = getDb();
    const wfId = ids.workflow();
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      db.insert(workflowAuditLog).values({
        id: ids.workflowAuditLog(),
        workflowId: wfId,
        actorKind: 'operator',
        actorId: 'op_x',
        action: 'patch_applied',
        beforeVersion: i + 1,
        afterVersion: i + 2,
        patchJson: '{}',
        inversePatchJson: '{}',
        occurredAt: now + i * 1000,
      }).run();
    }
    const svc = new WorkflowAuditLogService(db);
    const rows = svc.listForWorkflow(wfId, 3);
    expect(rows).toHaveLength(3);
    // Newest first
    expect(rows[0].afterVersion).toBe(6);
    expect(rows[2].afterVersion).toBe(4);
  });

  it('getById returns undefined for unknown id', () => {
    const svc = new WorkflowAuditLogService(getDb());
    expect(svc.getById('wal_unknown')).toBeUndefined();
  });
});
