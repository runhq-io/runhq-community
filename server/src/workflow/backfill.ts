import type { WorkflowDefinition } from '@runhq/server-protocol';
import { agentEntities, jobs } from '../db/schema.js';
import type { DrizzleDb } from '../db/index.js';
import type { WorkflowService } from './service.js';
import { getTemplate, type AgentTemplateId } from './templates.js';

export function buildDefaultWorkflow(templateId: AgentTemplateId = 'general'): WorkflowDefinition {
  return getTemplate(templateId).graph;
}

export interface BackfillResult { agentsBackfilled: number }

export function runBackfill(db: DrizzleDb, workflowSvc: WorkflowService): BackfillResult {
  const agents = db.select().from(agentEntities).all();
  let n = 0;
  for (const a of agents) {
    if (!workflowSvc.getForAgent(a.id)) {
      workflowSvc.saveForAgent(a.id, buildDefaultWorkflow());
      n++;
    }
  }
  return { agentsBackfilled: n };
}

export interface JobWorkflowBackfillResult { jobsForkedCount: number }

/**
 * For every existing job, ensure a per-job workflow row exists (forked from
 * the agent's master). Idempotent — workflowSvc.forkForJob no-ops if the
 * row already exists. Without this, jobs created before the workflow editor
 * shipped (or jobs that never had a workflow trigger fire) would 404 on
 * GET /jobs/:jobId/workflow and the Graph tab would hang at "Loading…".
 */
export function backfillJobWorkflows(db: DrizzleDb, workflowSvc: WorkflowService): JobWorkflowBackfillResult {
  const jobRows = db.select().from(jobs).all();
  let n = 0;
  for (const j of jobRows) {
    if (workflowSvc.getJobWorkflow(j.id)) continue;
    try {
      // Agent-less QuickTask jobs (j.agentId == null) ALSO need a seed — they
      // are forked from the default template (forkForJob falls back to
      // buildDefaultWorkflow when agentId is null), exactly as the POST /jobs
      // QuickTask path does at creation time. Without seeding them, an
      // agent-less job is never "pipeline-backed", so chat falls through to
      // the legacy run-incapable runner where ask_user silently drops the
      // question. Skipping them here was
      // the original oversight.
      workflowSvc.forkForJob(j.id, j.agentId ?? null);
      n++;
    } catch (err) {
      console.warn(`[workflow] backfill: forkForJob(${j.id}, ${j.agentId}) failed:`, err);
    }
  }
  return { jobsForkedCount: n };
}
