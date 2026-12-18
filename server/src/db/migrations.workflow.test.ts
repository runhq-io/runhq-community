import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, getDb, closeDb } from './index.js';
import {
  agentEntities,
  agentWorkflows,
  jobs,
  jobWorkflows,
  workflowRuns,
  workflowRunSteps,
  workflowRunEvents,
  workflowAuditLog,
  operatorApprovals,
} from './schema.js';
import { ids } from '@runhq/server-shared';

describe('workflow tables migration', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('creates all four workflow tables', () => {
    const db = getDb();
    // Selecting from each table will throw if the table does not exist.
    expect(() => db.select().from(agentWorkflows).all()).not.toThrow();
    expect(() => db.select().from(jobWorkflows).all()).not.toThrow();
    expect(() => db.select().from(workflowRuns).all()).not.toThrow();
    expect(() => db.select().from(workflowRunSteps).all()).not.toThrow();
  });

  it('agent_workflows enforces UNIQUE on agent_id', () => {
    // FK enforcement is ON after initDb() runs migrations, so we must insert a
    // parent agent_entities row before inserting into agent_workflows.
    const db = getDb();
    const now = Date.now();
    const agentId = ids.agentEntity();

    db.insert(agentEntities).values({
      id: agentId,
      serverId: 'srv_test',
      name: 'Test Agent',
      createdAt: now,
      updatedAt: now,
    }).run();

    db.insert(agentWorkflows).values({
      id: ids.workflow(),
      agentId,
      version: 1,
      definition: '{}',
      createdAt: now,
      updatedAt: now,
    }).run();

    expect(() => {
      db.insert(agentWorkflows).values({
        id: ids.workflow(),
        agentId,               // same agent_id — must fail with UNIQUE violation
        version: 1,
        definition: '{}',
        createdAt: now,
        updatedAt: now,
      }).run();
    }).toThrow();
  });

  it('job_workflows enforces UNIQUE on job_id', () => {
    // FK enforcement is ON, so we need a parent jobs row before inserting into
    // job_workflows.
    const db = getDb();
    const now = Date.now();
    const agentId = ids.agentEntity();
    const jobId = ids.job();

    db.insert(jobs).values({
      id: jobId,
      serverId: 'srv_test',
      projectId: 'proj_test',
      agentId,
      createdAt: now,
      updatedAt: now,
    }).run();

    db.insert(jobWorkflows).values({
      id: ids.jobWorkflow(),
      jobId,
      agentId,
      definition: '{}',
      forkedFromVersion: 1,
      forkedAt: now,
      updatedAt: now,
    }).run();

    expect(() => {
      db.insert(jobWorkflows).values({
        id: ids.jobWorkflow(),
        jobId,                 // same job_id — must fail with UNIQUE violation
        agentId,
        definition: '{}',
        forkedFromVersion: 1,
        forkedAt: now,
        updatedAt: now,
      }).run();
    }).toThrow();
  });

  it('creates workflow_run_events table with UNIQUE(run_id, seq)', () => {
    const db = getDb();
    expect(() => db.select().from(workflowRunEvents).all()).not.toThrow();

    // FK enforcement: insert into workflow_runs first
    const now = Date.now();
    const agentId = ids.agentEntity();
    const jobId = ids.job();
    const runId = ids.workflowRun();

    db.insert(agentEntities).values({ id: agentId, serverId: 'srv_test', name: 'A', createdAt: now, updatedAt: now }).run();
    db.insert(jobs).values({ id: jobId, serverId: 'srv_test', projectId: 'proj_test', agentId, createdAt: now, updatedAt: now }).run();
    db.insert(workflowRuns).values({
      id: runId, jobId, agentId,
      definitionSnapshot: '{}', status: 'queued', triggerNodeId: 't', startedAt: now,
    }).run();

    // First insert succeeds
    db.insert(workflowRunEvents).values({
      id: 'wre_a', runId, jobId, channelId: 'ch_x', seq: 1,
      type: 'workflow.run.started', payload: '{}', occurredAt: now,
    }).run();

    // Same (runId, seq) must violate UNIQUE
    expect(() => {
      db.insert(workflowRunEvents).values({
        id: 'wre_b', runId, jobId, channelId: 'ch_x', seq: 1,
        type: 'workflow.step.started', payload: '{}', occurredAt: now,
      }).run();
    }).toThrow();
  });

  it('cascades delete from workflow_runs', () => {
    const db = getDb();
    const now = Date.now();
    const agentId = ids.agentEntity();
    const jobId = ids.job();
    const runId = ids.workflowRun();

    db.insert(agentEntities).values({ id: agentId, serverId: 'srv_test', name: 'A', createdAt: now, updatedAt: now }).run();
    db.insert(jobs).values({ id: jobId, serverId: 'srv_test', projectId: 'proj_test', agentId, createdAt: now, updatedAt: now }).run();
    db.insert(workflowRuns).values({
      id: runId, jobId, agentId,
      definitionSnapshot: '{}', status: 'queued', triggerNodeId: 't', startedAt: now,
    }).run();
    db.insert(workflowRunEvents).values({
      id: 'wre_c', runId, jobId, channelId: 'ch_x', seq: 1,
      type: 'workflow.run.started', payload: '{}', occurredAt: now,
    }).run();

    // Delete the run; events should cascade
    db.delete(workflowRuns).where(eq(workflowRuns.id, runId)).run();

    const remaining = db.select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, runId)).all();
    expect(remaining).toHaveLength(0);
  });

  it('creates workflow_audit_log table', () => {
    const db = getDb();
    expect(() => db.select().from(workflowAuditLog).all()).not.toThrow();
  });

  it('creates operator_approvals table', () => {
    const db = getDb();
    expect(() => db.select().from(operatorApprovals).all()).not.toThrow();
  });
});
