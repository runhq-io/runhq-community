import { eq, inArray } from 'drizzle-orm';
import type { DrizzleDb } from '../db/index.js';
import { agentWorkflows, jobWorkflows } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import {
  workflowDefinitionSchema,
  type WorkflowDefinition,
  type AgentWorkflow,
  type JobWorkflow,
} from '@runhq/server-protocol';
import { assertWithinCaps } from './resourceCaps.js';
import { buildDefaultWorkflow } from './backfill.js';
import { findInescapableCycles } from './graphAnalysis.js';
import { compileCondition } from './edgeConditions.js';
import { builtInCoderTemplate, type AgentTemplateId } from './templates.js';
import type { Scheduler } from '../edition/contracts.js';
import { extractCronSchedules } from './cronSchedules.js';
import { isLegacyBootstrapPlanner } from './nodeProvenance.js';
import { workflowCoderKind } from './coderNodes.js';

/**
 * Strip nodes whose types/kinds were removed from the schema (no DB migration
 * burden — Zod's strict discriminator will reject them at validate-time, so
 * rows written before the schema change are healed on first read):
 *   - `branch` node type (replaced by conditional edges in Task 12)
 *   - `agent` node type (removed in Task 14)
 *   - `router` node type (removed in Task 14)
 *   - `browser` node type (the headless browser pool is gone; a coder uses the
 *     job owner's own browser with `runhq browser`)
 *   - `trigger` nodes with `kind: 'manual'` (replaced by `job-started`)
 * Edges touching any stripped node are dropped too.
 */
function stripLegacyNodes(def: WorkflowDefinition): WorkflowDefinition {
  const stripIds = new Set<string>();
  let branchCount = 0;
  let manualCount = 0;
  let agentCount = 0;
  let routerCount = 0;
  let browserCount = 0;
  for (const n of def.nodes) {
    const type = (n as { type: string }).type;
    if (type === 'branch') {
      stripIds.add(n.id);
      branchCount++;
    } else if (type === 'agent') {
      stripIds.add(n.id);
      agentCount++;
    } else if (type === 'router') {
      stripIds.add(n.id);
      routerCount++;
    } else if (type === 'browser') {
      stripIds.add(n.id);
      browserCount++;
    } else if (type === 'trigger' && (n.data as { kind?: string }).kind === 'manual') {
      stripIds.add(n.id);
      manualCount++;
    }
  }
  if (stripIds.size === 0) return healLegacyPlanner(def);
  if (branchCount > 0) console.warn(`[workflow] stripping ${branchCount} legacy branch node(s) from workflow on read`);
  if (manualCount > 0) console.warn(`[workflow] stripping ${manualCount} legacy manual-trigger node(s) from workflow on read`);
  if (agentCount > 0) console.warn(`[workflow] stripping ${agentCount} legacy agent node(s) from workflow on read`);
  if (routerCount > 0) console.warn(`[workflow] stripping ${routerCount} legacy router node(s) from workflow on read`);
  if (browserCount > 0) console.warn(`[workflow] stripping ${browserCount} legacy browser node(s) from workflow on read`);
  return healLegacyPlanner({
    nodes: def.nodes.filter(n => !stripIds.has(n.id)),
    edges: def.edges.filter(e => !stripIds.has(e.source) && !stripIds.has(e.target)),
  });
}

/**
 * Self-heal agents persisted with the retired in-graph "planner" chat node.
 * The broken shape is `job-started → planner(chat) → pipeline` (plus possibly
 * `cron → pipeline`). We excise each legacy bootstrap-planner node, rewire its
 * inbound edges to its single downstream entry (so triggers reach the pipeline
 * directly), and drop any edge still dangling off the removed node. A clean
 * graph is returned untouched (referential no-op) so existing read snapshots
 * are unaffected. Applied as the final step of every workflow read path.
 */
export function healLegacyPlanner(def: WorkflowDefinition): WorkflowDefinition {
  const planners = def.nodes.filter(isLegacyBootstrapPlanner);
  if (planners.length === 0) return def;
  let nodes = def.nodes;
  let edges = def.edges;
  for (const p of planners) {
    const entry = edges.find(e => e.source === p.id)?.target ?? null;
    edges = edges
      .map(e => (e.target === p.id && entry ? { ...e, target: entry } : e))
      .filter(e => e.source !== p.id && e.target !== p.id);
    nodes = nodes.filter(n => n.id !== p.id);
  }
  console.warn(`[workflow] healed ${planners.length} legacy bootstrap-planner node(s) on read`);
  return { ...def, nodes, edges };
}

export class WorkflowValidationError extends Error {}

export class WorkflowService {
  constructor(private db: DrizzleDb, private cronSync?: Scheduler) {}

  validate(def: WorkflowDefinition): void {
    const parsed = workflowDefinitionSchema.safeParse(def);
    if (!parsed.success) throw new WorkflowValidationError(`schema: ${parsed.error.message}`);
    assertWithinCaps(def);
    this.assertMultiEdgeDescriptions(def);
    this.assertEndNodeShape(def);
    this.assertNoInescapableCycles(def);
    this.assertEdgeConditionsParse(def);
    this.assertMultiEdgeRoutingResolvable(def);
    this.assertNoConditionOnTriggerOutgoing(def);
  }

  /**
   * `end` nodes are terminal sinks — the engine's "no outgoing edges →
   * terminate" rule handles them implicitly, so the contract is enforced
   * here instead of in the executor.
   */
  private assertEndNodeShape(def: WorkflowDefinition): void {
    for (const node of def.nodes) {
      if (node.type !== 'end') continue;
      const out = def.edges.filter(e => e.source === node.id);
      if (out.length > 0) {
        throw new WorkflowValidationError(
          `end node ${node.id} must have zero outgoing edges (has ${out.length})`,
        );
      }
    }
  }

  /**
   * Every cycle (non-trivial strongly-connected component) must contain at
   * least one edge that leaves the SCC. Without an exit edge the run is
   * structurally non-terminating: the runtime visit cap would still abort
   * it, but at the cost of wasted side-effects before failure. Rejecting
   * here pushes the error back to save-time.
   */
  private assertNoInescapableCycles(def: WorkflowDefinition): void {
    const cycles = findInescapableCycles(def);
    if (cycles.length === 0) return;
    const first = cycles[0];
    throw new WorkflowValidationError(
      `inescapable cycle: nodes [${first.members.join(', ')}] form a loop with no outgoing edge to escape; ` +
      `add an edge from one of these nodes to a node outside the cycle (e.g. a router branch to an end node)`,
    );
  }

  private assertMultiEdgeDescriptions(def: WorkflowDefinition): void {
    const sourceCounts = new Map<string, number>();
    for (const e of def.edges) {
      sourceCounts.set(e.source, (sourceCounts.get(e.source) ?? 0) + 1);
    }
    for (const e of def.edges) {
      if ((sourceCounts.get(e.source) ?? 0) < 2) continue;
      const desc = e.data?.description;
      if (!desc || !desc.trim()) {
        throw new WorkflowValidationError(
          `edge ${e.id} from ${e.source}: description is required when the source has more than one outgoing edge`,
        );
      }
    }
  }

  private assertEdgeConditionsParse(def: WorkflowDefinition): void {
    for (const edge of def.edges) {
      const expr = edge.data?.condition;
      if (!expr) continue;
      try {
        compileCondition(expr);
      } catch (err) {
        throw new WorkflowValidationError(
          `edge ${edge.id}: condition is not a valid expression: ${expr}`,
        );
      }
    }
  }

  private assertMultiEdgeRoutingResolvable(def: WorkflowDefinition): void {
    for (const node of def.nodes) {
      // trigger and end are structural — no routing decision to make.
      if (node.type === 'trigger' || node.type === 'end') continue;
      const outgoing = def.edges.filter(e => e.source === node.id);
      if (outgoing.length < 2) continue;

      const data = node.data as { instructions?: string };
      const isAgentic = typeof data.instructions === 'string' && data.instructions.trim().length > 0;
      if (isAgentic) continue;

      // Routing is resolvable when the engine has a deterministic answer for
      // any input. Three valid shapes:
      //   (a) at least one edge is isDefault — engine falls through when no
      //       condition matches.
      //   (b) every edge has a condition — engine returns the first truthy
      //       match (or throws at runtime if none match; the author opted in).
      //   (c) executor self-routes via takenEdgeId — but validation can't see
      //       that, so authors who rely on it must still mark one edge
      //       isDefault to satisfy the save-time check.
      const conditioned = outgoing.filter(e => typeof e.data?.condition === 'string' && e.data.condition.length > 0);
      const hasDefault = outgoing.some(e => e.data?.isDefault === true);

      if (hasDefault) continue;
      if (conditioned.length === outgoing.length) continue;

      throw new WorkflowValidationError(
        `node ${node.id} has ${outgoing.length} outgoing edges but is not agentic and lacks conditions/isDefault to disambiguate routing`,
      );
    }
  }

  private assertNoConditionOnTriggerOutgoing(def: WorkflowDefinition): void {
    const triggerIds = new Set(def.nodes.filter(n => n.type === 'trigger').map(n => n.id));
    for (const edge of def.edges) {
      if (triggerIds.has(edge.source) && edge.data?.condition) {
        throw new WorkflowValidationError(
          `edge ${edge.id} originates at trigger ${edge.source}; conditions are not evaluated on trigger-outgoing edges`,
        );
      }
    }
  }

  getForAgent(agentId: string): AgentWorkflow | null {
    const row = this.db.select().from(agentWorkflows)
      .where(eq(agentWorkflows.agentId, agentId)).get();
    return row ? {
      id: row.id, agentId: row.agentId, version: row.version,
      definition: stripLegacyNodes(JSON.parse(row.definition)),
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    } : null;
  }

  /** The coding agent the agent's master workflow launches; null when it runs none (or has no workflow). */
  coderKindForAgent(agentId: string): 'claude' | 'codex' | null {
    const wf = this.getForAgent(agentId);
    return wf ? workflowCoderKind(wf.definition) : null;
  }

  /**
   * Look up a master workflow by its primary key. Returns null if not found.
   * Used by the Operator's read-only graph tools (graph_inspect, graph_validate)
   * which receive `workflowId` from the per-channel operator turn context.
   */
  getById(workflowId: string): AgentWorkflow | null {
    const row = this.db.select().from(agentWorkflows)
      .where(eq(agentWorkflows.id, workflowId)).get();
    return row ? {
      id: row.id, agentId: row.agentId, version: row.version,
      definition: stripLegacyNodes(JSON.parse(row.definition)),
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    } : null;
  }

  /**
   * Persist (insert or version-bump) the agent's master workflow.
   *
   * `opts.expectedVersion` is an OPTIONAL optimistic-concurrency guard. When
   * passed and a row already exists whose stored version differs from the
   * caller's expectation, the save throws instead of silently clobbering a
   * concurrent writer's update (last-write-wins). When omitted the check is
   * inert — behavior is identical to before (back-compat for headless/test
   * callers). When no row exists yet the guard is moot: there is nothing to
   * conflict with, so v1 is created normally regardless of expectedVersion.
   */
  saveForAgent(
    agentId: string,
    definition: WorkflowDefinition,
    opts?: { expectedVersion?: number },
  ): AgentWorkflow {
    this.validate(definition);
    const existing = this.getForAgent(agentId);
    if (opts?.expectedVersion !== undefined && existing && existing.version !== opts.expectedVersion) {
      throw new Error(
        `saveForAgent: version conflict for agent ${agentId} — expected v${opts.expectedVersion}, current is v${existing.version}`,
      );
    }
    const now = Date.now();
    if (existing) {
      this.db.update(agentWorkflows).set({
        version: existing.version + 1,
        definition: JSON.stringify(definition),
        updatedAt: now,
      }).where(eq(agentWorkflows.id, existing.id)).run();
      const result = this.getForAgent(agentId)!;
      this.cronSync?.scheduleSync({ kind: 'agent', agentId }, result.version, extractCronSchedules(definition));
      return result;
    }
    const id = ids.workflow();
    this.db.insert(agentWorkflows).values({
      id, agentId, version: 1,
      definition: JSON.stringify(definition),
      createdAt: now, updatedAt: now,
    }).run();
    const result = this.getForAgent(agentId)!;
    this.cronSync?.scheduleSync({ kind: 'agent', agentId }, result.version, extractCronSchedules(definition));
    return result;
  }

  ensureDefaultForAgent(agentId: string): AgentWorkflow {
    return this.getForAgent(agentId) ?? this.saveForAgent(agentId, buildDefaultWorkflow());
  }

  getJobWorkflow(jobId: string): JobWorkflow | null {
    const row = this.db.select().from(jobWorkflows).where(eq(jobWorkflows.jobId, jobId)).get();
    return row ? this.toJobWorkflow(row) : null;
  }

  /**
   * The workflows of many jobs in one read, keyed by job id — for a reader
   * that needs a fact from every job's graph at once (the coder terminal of
   * each job the workspace hydration lists). Jobs without a workflow are
   * absent from the map.
   */
  getJobWorkflows(jobIds: readonly string[]): Map<string, JobWorkflow> {
    const out = new Map<string, JobWorkflow>();
    const IN_CHUNK = 500;
    for (let i = 0; i < jobIds.length; i += IN_CHUNK) {
      const rows = this.db.select().from(jobWorkflows).where(inArray(jobWorkflows.jobId, jobIds.slice(i, i + IN_CHUNK))).all();
      for (const row of rows) out.set(row.jobId, this.toJobWorkflow(row));
    }
    return out;
  }

  private toJobWorkflow(row: typeof jobWorkflows.$inferSelect): JobWorkflow {
    return {
      id: row.id, jobId: row.jobId, agentId: row.agentId,
      definition: stripLegacyNodes(JSON.parse(row.definition)),
      forkedFromVersion: row.forkedFromVersion,
      forkedAt: row.forkedAt, updatedAt: row.updatedAt,
    };
  }

  /**
   * Fork a per-job workflow snapshot.
   *
   * What a job runs, by what it is for:
   *   - a coding job — its agent's graph launches a coder, or `template` is a
   *     coder template → the built-in coder of that kind, built from the
   *     deployed templates (`builtInCoderTemplate`). An agent row may still
   *     say WHO the job is (the widget assigns tickets to one), never what it
   *     is told: a stored coder graph is a copy of an old template, and every
   *     prompt change used to need a data migration to reach it — one that
   *     missed any copy whose wording had drifted.
   *   - an agent whose graph runs no coder (a designed pipeline) → that
   *     agent's master workflow (created from `buildDefaultWorkflow()` if the
   *     agent has none yet, via `ensureDefaultForAgent`).
   *   - no agent → `buildDefaultWorkflow(template)` (QuickTask's design seed).
   *
   * Idempotent: if a job already has a forked workflow, returns it unchanged.
   */
  forkForJob(jobId: string, agentId: string | null, template?: AgentTemplateId): JobWorkflow {
    const existing = this.getJobWorkflow(jobId);
    if (existing) return existing;

    const { definition, forkedFromVersion } = this.jobSource(agentId, template);
    const id = ids.jobWorkflow();
    const now = Date.now();
    this.db.insert(jobWorkflows).values({
      id, jobId, agentId,
      definition: JSON.stringify(definition),
      forkedFromVersion,
      forkedAt: now, updatedAt: now,
    }).run();
    return this.getJobWorkflow(jobId)!;
  }

  /**
   * Where a job's graph comes from (see forkForJob). `forkedFromVersion` is the
   * master's version for an agent's own pipeline and 0 for a graph built from
   * code — there is no stored master it was copied from.
   */
  private jobSource(agentId: string | null, template?: AgentTemplateId): { definition: WorkflowDefinition; forkedFromVersion: number } {
    if (agentId) {
      const master = this.ensureDefaultForAgent(agentId);
      const coder = workflowCoderKind(master.definition);
      if (coder) return { definition: buildDefaultWorkflow(builtInCoderTemplate(coder)), forkedFromVersion: 0 };
      return { definition: master.definition, forkedFromVersion: master.version };
    }
    return { definition: buildDefaultWorkflow(template), forkedFromVersion: 0 };
  }

  saveJobWorkflow(jobId: string, definition: WorkflowDefinition): JobWorkflow {
    this.validate(definition);
    const existing = this.getJobWorkflow(jobId);
    if (!existing) throw new Error(`job_workflow not found for job ${jobId}; fork it first`);
    this.db.update(jobWorkflows).set({
      definition: JSON.stringify(definition),
      updatedAt: Date.now(),
    }).where(eq(jobWorkflows.id, existing.id)).run();
    const result = this.getJobWorkflow(jobId)!;
    // forkedFromVersion is a small int label for /be audit; cron-sync replaces rows atomically by (serverId, jobId).
    this.cronSync?.scheduleSync(
      { kind: 'job', jobId },
      result.forkedFromVersion,
      extractCronSchedules(definition),
    );
    return result;
  }

  /**
   * Re-sync a job's forked workflow definition with its upstream source —
   * the built-in coder for a coding job, else what `forkForJob` would fork
   * (the agent's own pipeline, or the default seed). Used by task restart to discard any modifications the agent
   * made via modify_workflow tools during the prior run, so the next run
   * begins from the same graph the human author last saved.
   *
   * `forkedFromVersion` is re-pinned to the master's current version (or `0`
   * for a graph built from code, matching `forkForJob`).
   *
   * Returns the refreshed fork, or `null` when no fork exists for `jobId`
   * (nothing to reset — the next dispatch will fork fresh on its own).
   */
  resetJobWorkflow(jobId: string): JobWorkflow | null {
    const existing = this.getJobWorkflow(jobId);
    if (!existing) return null;

    // A job that runs a coder goes back to the built-in coder of the kind it
    // runs now — as deployed today, and still Codex after a switch to it.
    // Read from the fork, not the agent: a QuickTask coder job has no agent,
    // and resetting it to the default seed would leave it with no coder.
    const coder = workflowCoderKind(existing.definition);
    const { definition, forkedFromVersion } = coder
      ? { definition: buildDefaultWorkflow(builtInCoderTemplate(coder)), forkedFromVersion: 0 }
      : this.jobSource(existing.agentId);

    const now = Date.now();
    this.db.update(jobWorkflows).set({
      definition: JSON.stringify(definition),
      forkedFromVersion,
      forkedAt: now,
      updatedAt: now,
    }).where(eq(jobWorkflows.id, existing.id)).run();
    const result = this.getJobWorkflow(jobId)!;
    // Push the reset definition's cron schedules to /be so stale job-scoped
    // rows are cleared when a reset drops a cron that was present in the prior fork.
    // forkedFromVersion is a small int label for /be audit; cron-sync replaces rows atomically by (serverId, jobId).
    this.cronSync?.scheduleSync(
      { kind: 'job', jobId },
      result.forkedFromVersion,
      extractCronSchedules(definition),
    );
    return result;
  }
}
