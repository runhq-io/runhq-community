import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb, closeDb } from '../../db/index.js';
import { agentEntities, agentWorkflows, workflowAuditLog } from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { graphRevert } from './graphRevert.js';
import { WorkflowPatchService } from '../../workflow/patchService.js';
import { WorkflowService } from '../../workflow/service.js';
import { OperatorApprovalService } from '../approvalService.js';
import { WorkflowAuditLogService } from '../../workflow/auditLog.js';
import { TurnQuotaTracker } from '../quotas.js';

describe('graphRevert tool', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('routes through approval (revert is always destructive)', async () => {
    const db = getDb();
    const now = Date.now();
    const agentId = ids.agentEntity();
    const workflowId = ids.workflow();
    db.insert(agentEntities).values({ id: agentId, serverId: 's', name: 'A', createdAt: now, updatedAt: now } as any).run();
    db.insert(agentWorkflows).values({
      id: workflowId, agentId, version: 3,
      definition: JSON.stringify({ nodes: [], edges: [] }),
      createdAt: now, updatedAt: now,
    }).run();
    db.insert(workflowAuditLog).values({
      id: ids.workflowAuditLog(),
      workflowId, actorKind: 'operator', actorId: 'op_x',
      action: 'patch_applied', beforeVersion: 2, afterVersion: 3,
      patchJson: JSON.stringify({ baseVersion: 2, ops: [] }),
      inversePatchJson: JSON.stringify({ baseVersion: -1, ops: [] }),
      occurredAt: now,
    }).run();

    const requestApprovalCard = vi.fn().mockResolvedValue({ cardMessageId: 'msg_x' });
    const ctx = {
      patchService: new WorkflowPatchService(db, new WorkflowService(db)),
      approvalService: new OperatorApprovalService(db),
      auditLogService: new WorkflowAuditLogService(db),
      requestApprovalCard,
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x', turnId: 'ot_x', channelId: 'ch_x', workflowId,
    };
    const result = await graphRevert({ toVersion: 2 }, ctx);
    expect(result.status).toBe('awaiting_approval');
    expect(requestApprovalCard).toHaveBeenCalled();
  });
});
