import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { agentEntities, agentWorkflows, workflowAuditLog } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from './service.js';
import { WorkflowPatchService, StaleVersionError } from './patchService.js';
import type { WorkflowPatch, WorkflowDefinition } from '@runhq/server-protocol';

function seedWorkflow(): { agentId: string; workflowId: string; def: WorkflowDefinition } {
  const db = getDb();
  const now = Date.now();
  const agentId = ids.agentEntity();
  const workflowId = ids.workflow();
  db.insert(agentEntities).values({ id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now } as any).run();
  const def: WorkflowDefinition = {
    nodes: [{ id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } } as any],
    edges: [],
  } as any;
  db.insert(agentWorkflows).values({
    id: workflowId, agentId, version: 1,
    definition: JSON.stringify(def),
    createdAt: now, updatedAt: now,
  }).run();
  return { agentId, workflowId, def };
}

function makeSvc(): WorkflowPatchService {
  const db = getDb();
  return new WorkflowPatchService(db, new WorkflowService(db));
}

describe('WorkflowPatchService.apply', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('applies an additive patch atomically and bumps version', () => {
    const { workflowId } = seedWorkflow();
    const svc = makeSvc();
    const patch: WorkflowPatch = {
      baseVersion: 1,
      ops: [{ kind: 'add_node', node: { id: 'http_1', type: 'http', position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://example.com' } } as any }],
    };
    const result = svc.apply({ workflowId, patch, actorKind: 'operator', actorId: 'op_test' });
    expect(result.newVersion).toBe(2);
    const row = getDb().select().from(agentWorkflows).where(eq(agentWorkflows.id, workflowId)).all()[0];
    expect(row.version).toBe(2);
    const def = JSON.parse(row.definition);
    expect(def.nodes.find((n: { id: string }) => n.id === 'http_1')).toBeDefined();
  });

  it('rejects with StaleVersionError when baseVersion does not match current', () => {
    const { workflowId } = seedWorkflow();
    const svc = makeSvc();
    const patch: WorkflowPatch = { baseVersion: 999, ops: [] };
    expect(() => svc.apply({ workflowId, patch, actorKind: 'operator', actorId: 'op_test' })).toThrow(StaleVersionError);
  });

  it('writes audit log entry with forward and inverse patch', () => {
    const { workflowId } = seedWorkflow();
    const svc = makeSvc();
    const patch: WorkflowPatch = {
      baseVersion: 1,
      ops: [{ kind: 'add_node', node: { id: 'http_1', type: 'http', position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com' } } as any }],
    };
    svc.apply({ workflowId, patch, actorKind: 'operator', actorId: 'op_test' });
    const audit = getDb().select().from(workflowAuditLog).where(eq(workflowAuditLog.workflowId, workflowId)).all();
    expect(audit).toHaveLength(1);
    expect(audit[0].action).toBe('patch_applied');
    expect(audit[0].beforeVersion).toBe(1);
    expect(audit[0].afterVersion).toBe(2);
    const inverse = JSON.parse(audit[0].inversePatchJson);
    expect(inverse.ops[0].kind).toBe('remove_node');
    expect(inverse.ops[0].nodeId).toBe('http_1');
  });

  it('removes node and orphan edges in a single op', () => {
    const { workflowId } = seedWorkflow();
    const db = getDb();
    // Add a second node + edge first
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } } as any,
        { id: 'a',    type: 'http',    position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://example.com' } } as any,
      ],
      edges: [{ id: 'e1', source: 'trig', target: 'a' } as any],
    } as any;
    db.update(agentWorkflows).set({ definition: JSON.stringify(def), version: 2 }).where(eq(agentWorkflows.id, workflowId)).run();

    const svc = makeSvc();
    const patch: WorkflowPatch = {
      baseVersion: 2,
      ops: [{ kind: 'remove_node', nodeId: 'a' }],
    };
    svc.apply({ workflowId, patch, actorKind: 'operator', actorId: 'op_test' });

    const row = db.select().from(agentWorkflows).where(eq(agentWorkflows.id, workflowId)).all()[0];
    const after = JSON.parse(row.definition);
    expect(after.nodes.find((n: { id: string }) => n.id === 'a')).toBeUndefined();
    expect(after.edges.find((e: { id: string }) => e.id === 'e1')).toBeUndefined();
  });

  it('rolls back if post-patch validation fails (e.g., orphan trigger)', () => {
    const { workflowId } = seedWorkflow();
    const svc = makeSvc();
    // Try to remove the only trigger — invalid
    const patch: WorkflowPatch = {
      baseVersion: 1,
      ops: [{ kind: 'remove_node', nodeId: 'trig' }],
    };
    expect(() => svc.apply({ workflowId, patch, actorKind: 'operator', actorId: 'op_test' })).toThrow();
    // Version unchanged
    const row = getDb().select().from(agentWorkflows).where(eq(agentWorkflows.id, workflowId)).all()[0];
    expect(row.version).toBe(1);
  });
});
