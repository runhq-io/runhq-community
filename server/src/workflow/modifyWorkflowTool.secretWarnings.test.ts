/**
 * secretWarnings — advisory secret-reference check on successful
 * modify_workflow applies.
 *
 * Regression: the design agent referenced `{{secret.WP_HOST}}` /
 * `{{secret.WP_USER}}` while the project's `.env` held WP_USERNAME /
 * WP_PASSWORD / WP_BASIC_AUTH — the apply succeeded silently and the run
 * later died on an unresolved secret. With `listSecretNames` wired, the
 * apply result carries a `secretWarnings` payload so the agent fixes the
 * reference in the same turn.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from './service.js';
import { handleModifyWorkflow } from './modifyWorkflowTool.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

let workflowSvc: WorkflowService;
let agentId: string;
let jobId: string;

const baseDef: WorkflowDefinition = {
  nodes: [
    { id: 'trigger_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'n1', type: 'terminal', position: { x: 200, y: 0 }, data: { command: 'echo n1' } },
  ],
  edges: [],
};

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  workflowSvc = new WorkflowService(getDb());

  const db = getDb();
  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId, serverId: 'srv_test', name: 'test', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, serverId: 'srv_test', projectId: 'proj_test', agentId,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  workflowSvc.saveForAgent(agentId, baseDef);
  workflowSvc.forkForJob(jobId, agentId);
});

function deps(listSecretNames?: () => readonly string[]) {
  return {
    target: { kind: 'job' as const, jobId, agentEntityId: agentId, runId: 'run_x', nodeId: 'n1' },
    workflowService: workflowSvc,
    runId: 'run_x',
    currentNodeId: 'n1',
    agentId,
    ...(listSecretNames ? { listSecretNames } : {}),
  };
}

const addHttpWithSecrets = {
  reason: 'add WP publish node referencing secrets',
  ops: [
    {
      kind: 'add_node',
      node: {
        type: 'http',
        position: { x: 400, y: 0 },
        data: {
          method: 'POST',
          url: 'https://example.com/wp-json/wp/v2/posts',
          headers: { Authorization: 'Basic {{secret.WP_BASIC_AUTH}}' },
          body: { user: '{{secret.WP_USER}}' },
        },
      },
    },
  ],
};

function parseOut(result: { success: boolean; output?: unknown; error?: unknown }): Record<string, unknown> {
  const raw = result.success ? result.output : result.error;
  return typeof raw === 'string' ? JSON.parse(raw) : (raw as Record<string, unknown>);
}

describe('modify_workflow secretWarnings', () => {
  it('warns about referenced secrets that do not exist, listing existing names', async () => {
    const result = await handleModifyWorkflow(
      addHttpWithSecrets,
      deps(() => ['WP_BASIC_AUTH', 'WP_USERNAME', 'WP_PASSWORD']),
    );
    expect(result.success).toBe(true);
    const out = parseOut(result);
    expect(out.applied).toBe(true);
    const warnings = out.secretWarnings as Record<string, unknown>;
    expect(warnings).toBeDefined();
    expect(warnings.unknownSecretRefs).toEqual(['WP_USER']);
    expect(warnings.existingSecretNames).toEqual(['WP_BASIC_AUTH', 'WP_PASSWORD', 'WP_USERNAME']);
    expect(String(warnings.hint)).toContain('set_secret');
  });

  it('omits secretWarnings when every reference resolves', async () => {
    const result = await handleModifyWorkflow(
      addHttpWithSecrets,
      deps(() => ['WP_BASIC_AUTH', 'WP_USER']),
    );
    expect(result.success).toBe(true);
    expect(parseOut(result).secretWarnings).toBeUndefined();
  });

  it('omits secretWarnings when no lister is wired (legacy behavior)', async () => {
    const result = await handleModifyWorkflow(addHttpWithSecrets, deps());
    expect(result.success).toBe(true);
    expect(parseOut(result).secretWarnings).toBeUndefined();
  });

  it('never blocks an apply when the lister throws', async () => {
    const lister = vi.fn(() => {
      throw new Error('env unreadable');
    });
    const result = await handleModifyWorkflow(addHttpWithSecrets, deps(lister));
    expect(result.success).toBe(true);
    expect(parseOut(result).applied).toBe(true);
    expect(lister).toHaveBeenCalled();
  });
});
