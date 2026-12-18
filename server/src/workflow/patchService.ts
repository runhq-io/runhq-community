import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../db/index.js';
import { agentWorkflows, workflowAuditLog } from '../db/schema.js';
import type { WorkflowPatch, PatchOp, WorkflowDefinition, WorkflowNode, WorkflowEdge } from '@runhq/server-protocol';
import { WorkflowService, WorkflowValidationError } from './service.js';

export class StaleVersionError extends Error {
  readonly currentVersion: number;
  constructor(workflowId: string, baseVersion: number, currentVersion: number) {
    super(`stale_version: workflow ${workflowId} expected ${baseVersion}, got ${currentVersion}`);
    this.name = 'StaleVersionError';
    this.currentVersion = currentVersion;
  }
}

export interface ApplyPatchInput {
  workflowId: string;
  patch: WorkflowPatch;
  actorKind: 'user' | 'operator' | 'system';
  actorId: string;
  approvalId?: string;
}

export interface ApplyPatchResult {
  newVersion: number;
  auditId: string;
}

/**
 * `WorkflowPatchService` applies a `WorkflowPatch` to an `agent_workflows` row
 * with optimistic concurrency on `version`, validates the result, and records
 * an audit-log entry containing both the forward and inverse patch.
 *
 * Design choices:
 *  - The whole apply runs in a single SQLite transaction, so a validation
 *    failure rolls back the row update and the audit insert atomically.
 *  - Validation reuses the existing {@link WorkflowService.validate} (zod
 *    schema + cycle/edge-shape checks). On top of that we enforce a
 *    patch-specific invariant: the post-patch workflow must contain at
 *    least one `trigger` node — a workflow without a trigger cannot fire,
 *    so allowing the operator to delete the only trigger would silently
 *    break the user's automation.
 *  - The inverse patch is computed up-front from the BEFORE state so it can
 *    be replayed verbatim later. `baseVersion: -1` is a sentinel: the actual
 *    base version for revert is filled in at revert time (since the workflow
 *    may have moved forward since the audit row was written).
 */
export class WorkflowPatchService {
  constructor(private db: DrizzleDb, private workflowService: WorkflowService) {}

  apply(input: ApplyPatchInput): ApplyPatchResult {
    return this.db.transaction((tx: DrizzleDb) => {
      const rows = tx.select().from(agentWorkflows).where(eq(agentWorkflows.id, input.workflowId)).all();
      if (rows.length === 0) throw new Error(`workflow not found: ${input.workflowId}`);
      const row = rows[0];

      if (row.version !== input.patch.baseVersion) {
        throw new StaleVersionError(input.workflowId, input.patch.baseVersion, row.version);
      }

      const beforeDef = JSON.parse(row.definition) as WorkflowDefinition;
      const afterDef = applyOps(beforeDef, input.patch.ops);

      // Post-patch validation:
      // 1) Schema + cycles + edge shape — delegate to WorkflowService.
      // 2) Patch-specific invariant: must retain at least one trigger.
      this.workflowService.validate(afterDef);
      if (!afterDef.nodes.some(n => (n as { type?: string }).type === 'trigger')) {
        throw new WorkflowValidationError('workflow must have at least one trigger node');
      }

      const inverse = computeInverse(input.patch, beforeDef);

      const newVersion = row.version + 1;
      tx.update(agentWorkflows).set({
        definition: JSON.stringify(afterDef),
        version: newVersion,
        updatedAt: Date.now(),
      }).where(eq(agentWorkflows.id, input.workflowId)).run();

      const auditId = ids.workflowAuditLog();
      tx.insert(workflowAuditLog).values({
        id: auditId,
        workflowId: input.workflowId,
        actorKind: input.actorKind,
        actorId: input.actorId,
        action: 'patch_applied',
        beforeVersion: row.version,
        afterVersion: newVersion,
        patchJson: JSON.stringify(input.patch),
        inversePatchJson: JSON.stringify(inverse),
        approvalId: input.approvalId ?? null,
        occurredAt: Date.now(),
      }).run();

      return { newVersion, auditId };
    });
  }
}

function applyOps(def: WorkflowDefinition, ops: PatchOp[]): WorkflowDefinition {
  let nodes: WorkflowNode[] = [...def.nodes];
  let edges: WorkflowEdge[] = [...def.edges];
  for (const op of ops) {
    switch (op.kind) {
      case 'add_node':    nodes.push(op.node); break;
      case 'remove_node':
        nodes = nodes.filter(n => n.id !== op.nodeId);
        edges = edges.filter(e => e.source !== op.nodeId && e.target !== op.nodeId);
        break;
      case 'update_node':
        nodes = nodes.map(n => n.id === op.nodeId
          ? ({ ...n, data: applyDataPatch(n.data, op.dataPatch) } as WorkflowNode)
          : n);
        break;
      case 'add_edge':    edges.push(op.edge); break;
      case 'remove_edge': edges = edges.filter(e => e.id !== op.edgeId); break;
    }
  }
  return { ...def, nodes, edges };
}

function applyDataPatch(orig: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const base = (orig && typeof orig === 'object') ? (orig as Record<string, unknown>) : {};
  const result: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete result[k];
    else result[k] = v;
  }
  return result;
}

/**
 * Compute the inverse of a forward patch using only the BEFORE state.
 *
 * Walk the forward ops in REVERSE so that, when the inverse is replayed in
 * order, each step undoes the corresponding forward step. For each op:
 *  - add_node    → remove_node by id
 *  - add_edge    → remove_edge by id
 *  - remove_node → add_node (with original node) + add_edge for every edge
 *                  that touched it before removal
 *  - remove_edge → add_edge with the original edge
 *  - update_node → update_node where every key the forward patch touched is
 *                  reset to its prior value (or `undefined` if it didn't
 *                  exist before, which {@link applyDataPatch} treats as a key
 *                  removal — symmetric with the forward semantics).
 *
 * The `baseVersion` is set to a sentinel `-1`; it is the revert caller's
 * responsibility to fill in the actual current version when replaying, since
 * the workflow may have moved forward between audit time and revert time.
 */
export function computeInverse(patch: WorkflowPatch, before: WorkflowDefinition): WorkflowPatch {
  const inverseOps: PatchOp[] = [];
  for (const op of [...patch.ops].reverse()) {
    switch (op.kind) {
      case 'add_node':
        inverseOps.push({ kind: 'remove_node', nodeId: op.node.id });
        break;
      case 'add_edge':
        inverseOps.push({ kind: 'remove_edge', edgeId: op.edge.id });
        break;
      case 'remove_node': {
        const node = before.nodes.find(n => n.id === op.nodeId);
        if (node) inverseOps.push({ kind: 'add_node', node });
        for (const e of before.edges.filter(e => e.source === op.nodeId || e.target === op.nodeId)) {
          inverseOps.push({ kind: 'add_edge', edge: e });
        }
        break;
      }
      case 'remove_edge': {
        const edge = before.edges.find(e => e.id === op.edgeId);
        if (edge) inverseOps.push({ kind: 'add_edge', edge });
        break;
      }
      case 'update_node': {
        const node = before.nodes.find(n => n.id === op.nodeId);
        if (node) {
          const inverseData: Record<string, unknown> = {};
          for (const k of Object.keys(op.dataPatch)) {
            const priorValue = (node.data as Record<string, unknown> | null)?.[k];
            inverseData[k] = priorValue;
          }
          inverseOps.push({ kind: 'update_node', nodeId: op.nodeId, dataPatch: inverseData });
        }
        break;
      }
    }
  }
  return { baseVersion: -1, ops: inverseOps };
}
