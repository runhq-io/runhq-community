import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../../db/index.js';
import { agentEntities, agentWorkflows } from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { applyGraphPatchSafe } from './applyGraphPatchSafe.js';
import { WorkflowPatchService } from '../../workflow/patchService.js';
import { WorkflowService } from '../../workflow/service.js';
import { TurnQuotaTracker } from '../quotas.js';
import { pinDestructiveApprovalEnabled } from '../../workflow/destructiveApprovalPolicy.testenv.js';

function makePatchService(): WorkflowPatchService {
  const db = getDb();
  return new WorkflowPatchService(db, new WorkflowService(db));
}

describe('applyGraphPatchSafe tool', () => {
  // The destructive-rejection branch only exists when the approval gate is
  // ON; production defaults it OFF (destructiveApprovalPolicy.ts), covered
  // by the bypass test below.
  pinDestructiveApprovalEnabled();
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('rejects any patch with a destructive op', async () => {
    const ctx = {
      patchService: makePatchService(),
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x', workflowId: 'wf_x',
    };
    const result = await applyGraphPatchSafe({
      patch: { baseVersion: 1, ops: [{ kind: 'remove_node', nodeId: 'n1' }] },
    }, ctx);
    expect(result.status).toBe('destructive_rejected');
  });

  it('applies an additive patch', async () => {
    const db = getDb();
    const now = Date.now();
    const agentId = ids.agentEntity();
    const workflowId = ids.workflow();
    db.insert(agentEntities).values({ id: agentId, serverId: 's', name: 'A', createdAt: now, updatedAt: now } as any).run();
    db.insert(agentWorkflows).values({
      id: workflowId, agentId, version: 1,
      definition: JSON.stringify({ nodes: [{ id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }], edges: [] }),
      createdAt: now, updatedAt: now,
    }).run();

    const ctx = {
      patchService: makePatchService(),
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x', workflowId,
    };
    const result = await applyGraphPatchSafe({
      patch: { baseVersion: 1, ops: [{ kind: 'add_node', node: { id: 'http_1', type: 'http', position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://example.com' } } as any }] },
    }, ctx);
    expect(result.status).toBe('applied');
  });
});

describe('applyGraphPatchSafe tool — approval-disabled bypass (production default)', () => {
  // No pin: real production default (approval OFF). A destructive remove_node
  // patch must NOT be short-circuited as destructive_rejected — it applies
  // directly so the agent can remove without routing through approval.
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('applies a remove_node patch directly when approval is disabled', async () => {
    const db = getDb();
    const now = Date.now();
    const agentId = ids.agentEntity();
    const workflowId = ids.workflow();
    db.insert(agentEntities).values({ id: agentId, serverId: 's', name: 'A', createdAt: now, updatedAt: now } as any).run();
    db.insert(agentWorkflows).values({
      id: workflowId, agentId, version: 1,
      definition: JSON.stringify({
        nodes: [
          { id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
          { id: 'doomed', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo bye' } },
        ],
        edges: [],
      }),
      createdAt: now, updatedAt: now,
    }).run();

    const ctx = {
      patchService: makePatchService(),
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x', workflowId,
    };
    const result = await applyGraphPatchSafe({
      patch: { baseVersion: 1, ops: [{ kind: 'remove_node', nodeId: 'doomed' }] },
    }, ctx);
    expect(result.status).toBe('applied');
  });
});
