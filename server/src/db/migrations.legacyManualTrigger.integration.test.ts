import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb, migrateLegacyManualTrigger } from './index.js';
import { agentEntities, agentWorkflows, jobs, jobWorkflows, workflowRuns } from './schema.js';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../workflow/service.js';
import { WorkflowRunService } from '../workflow/runService.js';
import { TriggerRouter } from '../workflow/triggerRouter.js';

/**
 * Integration test for the bug the migration fixes: legacy `kind: 'manual'`
 * triggers in agent_workflows / job_workflows caused jobs.ts route to never
 * route to the workflow path because takeover detection only matches
 * `kind: 'job-started'`.
 *
 * Proves the full chain end-to-end:
 *   1. Seed a workflow with the legacy `manual` trigger kind.
 *   2. Run the migration.
 *   3. fireJobStarted (the call jobs.ts:433 makes) produces a workflow_runs row.
 *
 * Without the migration, fireJobStarted returns null because no `job-started`
 * trigger node is found in the (legacy) definition.
 */
describe('legacy manual-trigger migration: end-to-end fireJobStarted', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('after migration, fireJobStarted enqueues a workflow_runs row for a previously-stuck agent', async () => {
    const db = getDb();
    const agentId = ids.agentEntity();
    const jobId = ids.job();
    const now = Date.now();

    db.insert(agentEntities).values({
      id: agentId, serverId: 'srv_test', name: 'Legacy Agent', sortOrder: 0,
      createdAt: now, updatedAt: now,
    } as any).run();

    db.insert(jobs).values({
      id: jobId, agentId, serverId: 'srv_test', projectId: 'proj_test',
      createdAt: now, updatedAt: now,
    } as any).run();

    const legacyDef = JSON.stringify({
      nodes: [
        { id: 'tlegacy', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'manual' } },
        { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo ok' } },
      ],
      edges: [{ id: 'e', source: 'tlegacy', target: 'a' }],
    });

    db.insert(agentWorkflows).values({
      id: ids.workflow(),
      agentId,
      version: 1,
      definition: legacyDef,
      createdAt: now,
      updatedAt: now,
    } as any).run();

    db.insert(jobWorkflows).values({
      id: ids.jobWorkflow(),
      jobId,
      agentId,
      definition: legacyDef,
      forkedFromVersion: 1,
      forkedAt: now,
      updatedAt: now,
    } as any).run();

    const workflowSvc = new WorkflowService(db);
    const runSvc = new WorkflowRunService(db);

    // Stub engine just enough that TriggerRouter can call enqueue → runSvc.createRun
    const engine = {
      enqueue: vi.fn(async (req: { jobId: string; agentId: string; triggerNodeId: string; triggerInput: unknown }) => {
        const jw = workflowSvc.getJobWorkflow(req.jobId);
        if (!jw) throw new Error('no jw');
        const run = runSvc.createRun({
          jobId: req.jobId,
          agentId: req.agentId,
          definitionSnapshot: jw.definition,
          triggerNodeId: req.triggerNodeId,
          triggerInput: req.triggerInput,
        });
        return run.id;
      }),
    };
    const router = new TriggerRouter(engine as any, workflowSvc);

    // Pre-migration: takeover detection in jobs.ts looks for `kind: 'job-started'`.
    // The legacy data has `kind: 'manual'`, so fireJobStarted returns null.
    const preMigrationRunId = await router.fireJobStarted({ actingUserId: null, jobId, agentId });
    expect(preMigrationRunId).toBeNull();
    expect(engine.enqueue).not.toHaveBeenCalled();

    // Run the migration
    migrateLegacyManualTrigger((db as any).$client);

    // Re-fork to pick up the migrated agent definition (forkForJob is idempotent
    // but the existing fork was taken pre-migration; in the live system the migration
    // also rewrites the existing job_workflows row, which is what we verify next).
    const migratedJw = db.select().from(jobWorkflows).where(eq(jobWorkflows.jobId, jobId)).get();
    expect(migratedJw).toBeTruthy();
    const migratedDef = JSON.parse(migratedJw!.definition) as { nodes: Array<{ data: { kind: string } }> };
    expect(migratedDef.nodes[0].data.kind).toBe('job-started');

    // Post-migration: fireJobStarted now finds the trigger and enqueues a run
    const postMigrationRunId = await router.fireJobStarted({ actingUserId: null, jobId, agentId });
    expect(postMigrationRunId).not.toBeNull();
    expect(engine.enqueue).toHaveBeenCalledTimes(1);
    expect(engine.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId,
        agentId,
        triggerNodeId: 'tlegacy',
      }),
    );

    // The workflow_runs table now has a row — exactly what used to be missing.
    const runs = db.select().from(workflowRuns).where(eq(workflowRuns.jobId, jobId)).all();
    expect(runs.length).toBe(1);
    expect(runs[0].triggerNodeId).toBe('tlegacy');
    expect(runs[0].agentId).toBe(agentId);
  });
});
