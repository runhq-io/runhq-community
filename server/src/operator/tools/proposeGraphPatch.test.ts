import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb, closeDb } from '../../db/index.js';
import { agentEntities, agentWorkflows } from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { proposeGraphPatch } from './proposeGraphPatch.js';
import { WorkflowPatchService } from '../../workflow/patchService.js';
import { WorkflowService } from '../../workflow/service.js';
import { OperatorApprovalService } from '../approvalService.js';
import { TurnQuotaTracker } from '../quotas.js';
import { pinDestructiveApprovalEnabled } from '../../workflow/destructiveApprovalPolicy.testenv.js';
import type { WorkflowPatch } from '@runhq/server-protocol';

function seed() {
  const db = getDb();
  const now = Date.now();
  const agentId = ids.agentEntity();
  const workflowId = ids.workflow();
  db.insert(agentEntities).values({ id: agentId, serverId: 'srv', name: 'A', createdAt: now, updatedAt: now } as any).run();
  const def = { nodes: [{ id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }], edges: [] };
  db.insert(agentWorkflows).values({
    id: workflowId, agentId, version: 1, definition: JSON.stringify(def), createdAt: now, updatedAt: now,
  }).run();
  return { workflowId };
}

function makePatchService(): WorkflowPatchService {
  const db = getDb();
  return new WorkflowPatchService(db, new WorkflowService(db));
}

describe('proposeGraphPatch tool', () => {
  // The approval-routing branch only triggers when the gate is ON;
  // production defaults it OFF (destructiveApprovalPolicy.ts) — covered by
  // the bypass test below.
  pinDestructiveApprovalEnabled();
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('auto-applies a fully additive patch', async () => {
    const { workflowId } = seed();
    const ctx = {
      patchService: makePatchService(),
      approvalService: new OperatorApprovalService(getDb()),
      requestApprovalCard: vi.fn(),
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x',
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId,
    };
    const patch: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'add_node', node: { id: 'http_1', type: 'http', position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://example.com' } } as any }] };
    const result = await proposeGraphPatch({ patch }, ctx);
    expect(result.status).toBe('applied');
    if (result.status === 'applied') {
      expect(result.newVersion).toBe(2);
    }
    expect(ctx.requestApprovalCard).not.toHaveBeenCalled();
  });

  it('routes destructive patch through approval', async () => {
    const { workflowId } = seed();
    const requestApprovalCard = vi.fn().mockResolvedValue({ cardMessageId: 'msg_card' });
    const approvalService = new OperatorApprovalService(getDb());
    const ctx = {
      patchService: makePatchService(),
      approvalService,
      requestApprovalCard,
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x',
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId,
    };
    const patch: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'remove_node', nodeId: 'trig' }] };
    const result = await proposeGraphPatch({ patch }, ctx);
    expect(result.status).toBe('awaiting_approval');
    if (result.status === 'awaiting_approval') {
      expect(result.approvalId).toMatch(/^oap_/);
    }
    expect(requestApprovalCard).toHaveBeenCalled();
  });

  it('on stale baseVersion, returns stale_version error to model', async () => {
    const { workflowId } = seed();
    const ctx = {
      patchService: makePatchService(),
      approvalService: new OperatorApprovalService(getDb()),
      requestApprovalCard: vi.fn(),
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x', turnId: 'ot_x', channelId: 'ch_x', workflowId,
    };
    const patch: WorkflowPatch = { baseVersion: 999, ops: [{ kind: 'add_node', node: { id: 'x', type: 'http', position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com' } } as any }] };
    const result = await proposeGraphPatch({ patch }, ctx);
    expect(result.status).toBe('stale_version');
    if (result.status === 'stale_version') {
      expect(result.currentVersion).toBe(1);
    }
  });
});

describe('proposeGraphPatch tool — approval-disabled bypass (production default)', () => {
  // No pin: real production default (approval OFF). A destructive remove_node
  // patch must apply directly instead of routing through the approval card.
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('applies a destructive patch directly when approval is disabled', async () => {
    // Seed a graph with a removable (non-trigger) node so the patch is
    // structurally valid — the point under test is the approval gate, not
    // graph validation.
    const db = getDb();
    const now = Date.now();
    const agentId = ids.agentEntity();
    const workflowId = ids.workflow();
    db.insert(agentEntities).values({ id: agentId, serverId: 'srv', name: 'A', createdAt: now, updatedAt: now } as any).run();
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

    const requestApprovalCard = vi.fn();
    const ctx = {
      patchService: makePatchService(),
      approvalService: new OperatorApprovalService(getDb()),
      requestApprovalCard,
      quotas: new TurnQuotaTracker(),
      operatorId: 'op_x',
      turnId: 'ot_x',
      channelId: 'ch_x',
      workflowId,
    };
    const patch: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'remove_node', nodeId: 'doomed' }] };
    const result = await proposeGraphPatch({ patch }, ctx);
    expect(result.status).toBe('applied');
    expect(requestApprovalCard).not.toHaveBeenCalled();
  });
});
