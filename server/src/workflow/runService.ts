import { eq, desc, and } from 'drizzle-orm';
import type { DrizzleDb } from '../db/index.js';
import {
  jobs,
  workflowRuns,
  workflowRunSteps,
  workflowRunCheckpoints,
  type WorkflowRunRow,
  type WorkflowRunStepRow,
} from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import type {
  WorkflowDefinition,
  WorkflowRunStatus,
  WorkflowNodeType,
  WorkflowStepStatus,
} from '@runhq/server-protocol';
import { CAPS } from './resourceCaps.js';

const TRUNC_MARK = '…[truncated]';

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - TRUNC_MARK.length)) + TRUNC_MARK;
}

interface CreateRunInput {
  jobId: string;
  agentId: string | null;
  definitionSnapshot: WorkflowDefinition;
  triggerNodeId: string;
  triggerInput: unknown;
}

interface StartStepInput {
  nodeId: string;
  nodeType: WorkflowNodeType;
  input?: unknown;
}

interface FinishStepInput {
  output?: unknown;
  error?: string;
}

export interface PersistedRun {
  id: string;
  jobId: string;
  agentId: string | null;
  definitionSnapshot: WorkflowDefinition;
  status: WorkflowRunStatus;
  triggerNodeId: string;
  triggerInput: unknown;
  ctx: Record<string, unknown>;
  resources: unknown[];
  startedAt: number;
  endedAt?: number;
  error?: { nodeId: string; message: string };
}

export interface PersistedStep {
  id: string;
  runId: string;
  nodeId: string;
  nodeType: WorkflowNodeType;
  status: WorkflowStepStatus;
  input?: unknown;
  output?: unknown;
  error?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
}

export class WorkflowRunService {
  constructor(private db: DrizzleDb) {}

  createRun(input: CreateRunInput): PersistedRun {
    const id = ids.workflowRun();
    const now = Date.now();
    this.db.insert(workflowRuns).values({
      id,
      jobId: input.jobId,
      agentId: input.agentId,
      definitionSnapshot: JSON.stringify(input.definitionSnapshot),
      status: 'queued',
      triggerNodeId: input.triggerNodeId,
      triggerInput: JSON.stringify(input.triggerInput),
      ctx: '{}',
      resources: '[]',
      startedAt: now,
    }).run();
    return this.get(id)!;
  }

  markRunning(runId: string): void {
    this.db.update(workflowRuns).set({ status: 'running' }).where(eq(workflowRuns.id, runId)).run();
  }

  finishRun(
    runId: string,
    status: Exclude<WorkflowRunStatus, 'queued' | 'running'>,
    error?: { nodeId: string; message: string },
  ): void {
    this.db.update(workflowRuns).set({
      status,
      endedAt: Date.now(),
      error: error ? JSON.stringify(error) : null,
    }).where(eq(workflowRuns.id, runId)).run();
  }

  updateCtx(runId: string, ctx: Record<string, unknown>): void {
    const json = JSON.stringify(ctx);
    this.db.update(workflowRuns).set({
      ctx: truncate(json, CAPS.MAX_PERSISTED_OUTPUT_BYTES * 4),
    }).where(eq(workflowRuns.id, runId)).run();
  }

  startStep(runId: string, input: StartStepInput): PersistedStep {
    const id = ids.workflowRunStep();
    const now = Date.now();
    this.db.insert(workflowRunSteps).values({
      id,
      runId,
      nodeId: input.nodeId,
      nodeType: input.nodeType,
      status: 'running',
      input: input.input !== undefined ? JSON.stringify(input.input) : null,
      output: null,
      error: null,
      startedAt: now,
    }).run();
    return this.getStep(id)!;
  }

  finishStep(stepId: string, input: FinishStepInput): void {
    const now = Date.now();
    const step = this.getStep(stepId);
    if (!step) throw new Error(`workflow_run_steps: ${stepId} missing`);
    const status: WorkflowStepStatus = input.error ? 'failed' : 'completed';
    const outputJson = input.output !== undefined
      ? truncate(JSON.stringify(input.output), CAPS.MAX_PERSISTED_OUTPUT_BYTES)
      : null;
    this.db.update(workflowRunSteps).set({
      status,
      endedAt: now,
      durationMs: now - step.startedAt,
      output: outputJson,
      error: input.error ?? null,
    }).where(eq(workflowRunSteps.id, stepId)).run();
  }

  /**
   * Upsert the run's progress checkpoint (keyed on run_id) with the live
   * cursor node id and a JSON snapshot of `ctx`. The engine calls this at
   * every node boundary so a crash mid-run leaves a durable record of where
   * the run was — consumed by the startup orphan-sweep (D3). Checkpoints are
   * advisory: this is a pure DB write that emits no event.
   */
  writeCheckpoint(
    runId: string,
    jobId: string,
    cursorNodeId: string,
    ctx: Record<string, unknown>,
  ): void {
    const now = Date.now();
    const ctxJson = truncate(JSON.stringify(ctx), CAPS.MAX_PERSISTED_OUTPUT_BYTES * 4);
    this.db.insert(workflowRunCheckpoints).values({
      runId,
      jobId,
      cursorNodeId,
      ctxJson,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: workflowRunCheckpoints.runId,
      set: { jobId, cursorNodeId, ctxJson, updatedAt: now },
    }).run();
  }

  get(runId: string): PersistedRun | null {
    const row = this.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
    return row ? this.toRun(row) : null;
  }

  getStep(stepId: string): PersistedStep | null {
    const row = this.db.select().from(workflowRunSteps).where(eq(workflowRunSteps.id, stepId)).get();
    return row ? this.toStep(row) : null;
  }

  countActive(): number {
    return this.db.select().from(workflowRuns).all()
      .filter(r => r.status === 'running' || r.status === 'queued').length;
  }

  hasActiveForJob(jobId: string): boolean {
    const row = this.db
      .select({ status: workflowRuns.status })
      .from(workflowRuns)
      .where(eq(workflowRuns.jobId, jobId))
      .all()
      .find(r => r.status === 'running' || r.status === 'queued');
    return Boolean(row);
  }

  listForJob(jobId: string, opts: { limit: number }): PersistedRun[] {
    return this.db.select().from(workflowRuns)
      .where(eq(workflowRuns.jobId, jobId))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(opts.limit)
      .all()
      .map(r => this.toRun(r));
  }

  /**
   * Return the most-recent runs for every job that belongs to a given channel.
   * Implemented as an INNER JOIN so we never need to materialise the job list
   * up-front. Drizzle's join-row shape is `{ workflow_runs: ..., jobs: ... }`;
   * we extract the `workflow_runs` slice and reuse `toRun()` for normalisation.
   */
  listForChannel(channelId: string, opts: { limit: number; offset: number }): PersistedRun[] {
    const rows = this.db
      .select()
      .from(workflowRuns)
      .innerJoin(jobs, eq(workflowRuns.jobId, jobs.id))
      .where(eq(jobs.channelId, channelId))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(opts.limit)
      .offset(opts.offset)
      .all();
    return rows.map(row => this.toRun(row.workflow_runs));
  }

  listSteps(runId: string): PersistedStep[] {
    return this.db.select().from(workflowRunSteps)
      .where(eq(workflowRunSteps.runId, runId))
      .orderBy(workflowRunSteps.startedAt)
      .all()
      .map(r => this.toStep(r));
  }

  /**
   * Look up a step row by its (runId, nodeId) pair. Useful for the
   * `run_inspect_node` Operator tool where the model knows the graph node id
   * but not the synthesised step id. Note the existing `getStep(stepId)`
   * lookup-by-id is preserved; this is a deliberately separate method to
   * avoid an overloaded signature.
   */
  getStepByNode(runId: string, nodeId: string): PersistedStep | null {
    const row = this.db
      .select()
      .from(workflowRunSteps)
      .where(and(eq(workflowRunSteps.runId, runId), eq(workflowRunSteps.nodeId, nodeId)))
      .get();
    return row ? this.toStep(row) : null;
  }

  private toRun(r: WorkflowRunRow): PersistedRun {
    return {
      id: r.id,
      jobId: r.jobId,
      agentId: r.agentId,
      definitionSnapshot: JSON.parse(r.definitionSnapshot) as WorkflowDefinition,
      status: r.status as WorkflowRunStatus,
      triggerNodeId: r.triggerNodeId,
      triggerInput: r.triggerInput ? safeParse(r.triggerInput) : null,
      ctx: safeParse(r.ctx) as Record<string, unknown>,
      resources: safeParse(r.resources) as unknown[],
      startedAt: r.startedAt,
      endedAt: r.endedAt ?? undefined,
      error: r.error ? JSON.parse(r.error) : undefined,
    };
  }

  private toStep(r: WorkflowRunStepRow): PersistedStep {
    return {
      id: r.id,
      runId: r.runId,
      nodeId: r.nodeId,
      nodeType: r.nodeType as WorkflowNodeType,
      status: r.status as WorkflowStepStatus,
      input: r.input ? safeParse(r.input) : undefined,
      output: r.output ? safeParse(r.output) : undefined,
      error: r.error ?? undefined,
      startedAt: r.startedAt,
      endedAt: r.endedAt ?? undefined,
      durationMs: r.durationMs ?? undefined,
    };
  }
}

function safeParse(s: string): unknown {
  try { return JSON.parse(s); } catch { return s; }
}
