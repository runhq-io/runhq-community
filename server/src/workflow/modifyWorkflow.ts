import type { WorkflowDefinition, WorkflowNode, WorkflowEdge, ModifyOp } from '@runhq/server-protocol';
import { workflowDefinitionSchema, DEFAULT_AGENT_NODE_POSITION } from '@runhq/server-protocol';
import type { RunState, NodeRunState } from './runState.js';
import { destructiveApprovalEnabled } from './destructiveApprovalPolicy.js';

export type Classification = 'additive' | 'destructive';

// ---------------------------------------------------------------------------
// Secret Variables, not per-node credentials
//
// Workflow nodes no longer carry `credentials` or `pendingCredentialFields`.
// When a node needs a secret (an API token, a login password, a base URL),
// the design agent references a project Secret Variable inline as
// `{{secret.NAME}}` (in the http url/headers/body or the terminal command)
// and asks the user, in chat, to
// add a Secret Variable with that NAME in Project Settings. There is no
// per-node attach machinery, no `__PENDING__` sentinel, and nothing to prune.
// ---------------------------------------------------------------------------

export interface VisitsSoFar {
  addNodeCount: number;
  callCount: number;
  confirmationPromptCount: number;
}

export interface ValidateContext {
  currentNodeId: string;
  runId: string;
  visitsSoFar: VisitsSoFar;
  caps: {
    MAX_OPS_PER_MODIFY_CALL: number;
    MAX_MODIFY_CALLS_PER_RUN: number;
    MAX_AGENT_ADDED_NODES_PER_RUN: number;
    MAX_CONFIRMATION_PROMPTS_PER_RUN: number;
  };
  idGen: {
    node: () => string;
    edge: () => string;
  };
}

export type ValidateResult = { ok: true } | { ok: false; error: string };

export function classifyOps(ops: ModifyOp[]): Classification {
  // Policy gate: when destructive-op approval is disabled, every batch is
  // reported as additive so the confirmation gate in modifyWorkflowTool is
  // never entered and the agent can delete/replace freely. See
  // destructiveApprovalPolicy.ts. classifyOpsForTarget wraps this and only
  // narrows a 'destructive' verdict, so neutralizing it here is sufficient.
  if (!destructiveApprovalEnabled()) return 'additive';
  return ops.some(op =>
    op.kind === 'update_node' || op.kind === 'delete_node' || op.kind === 'delete_edge'
  ) ? 'destructive' : 'additive';
}

/**
 * Target-aware classification. Wraps the pure {@link classifyOps}; only
 * NARROWS a `destructive` verdict, never widens an `additive` one.
 *
 * Rationale: a job's `WorkflowDefinition` is a per-job fork, so any node
 * with a non-empty `addedInRunId` was added by an agent `modify_workflow`
 * on THIS job (no cross-job path). Refining such an agent-authored node via
 * `update_node`, in response to the user's answer to the agent's own
 * post-build refine question, is build completion — not surgery on
 * user-authored graph — so it must not hit the destructive chat-confirm
 * gate. Seed/user-authored nodes (no `addedInRunId`), any `delete_node`/
 * `delete_edge`, an unknown target id, and all non-job targets keep the
 * original `destructive` classification (gate fully intact).
 */
export function classifyOpsForTarget(
  ops: ModifyOp[],
  def: WorkflowDefinition,
  jobTarget: boolean,
): Classification {
  const base = classifyOps(ops);
  if (base === 'additive') return 'additive';
  if (!jobTarget) return 'destructive';
  if (ops.some(op => op.kind === 'delete_node' || op.kind === 'delete_edge')) {
    return 'destructive';
  }
  const nodeById = new Map(def.nodes.map(n => [n.id, n]));
  // Reaching here implies base === 'destructive' AND no delete op (both
  // returned above), so `ops` contains at least one update_node — the
  // `updates.every` below is never vacuously true.
  const updates = ops.filter(
    (op): op is Extract<ModifyOp, { kind: 'update_node' }> => op.kind === 'update_node',
  );
  const everyUpdateIsAgentAuthored = updates.every(op => {
    const node = nodeById.get(op.nodeId);
    return !!node
      && typeof node.addedInRunId === 'string'
      && node.addedInRunId.length > 0;
  });
  return everyUpdateIsAgentAuthored ? 'additive' : 'destructive';
}

export function validateOps(
  ops: ModifyOp[],
  def: WorkflowDefinition,
  ctx: ValidateContext,
): ValidateResult {
  if (ops.length === 0) return { ok: false, error: 'empty ops batch' };
  if (ops.length > ctx.caps.MAX_OPS_PER_MODIFY_CALL) {
    return { ok: false, error: `per-call op cap exceeded (${ops.length} > ${ctx.caps.MAX_OPS_PER_MODIFY_CALL})` };
  }
  if (ctx.visitsSoFar.callCount >= ctx.caps.MAX_MODIFY_CALLS_PER_RUN) {
    return { ok: false, error: `per-run call cap exceeded (${ctx.visitsSoFar.callCount} >= ${ctx.caps.MAX_MODIFY_CALLS_PER_RUN})` };
  }
  const newAddCount = ops.filter(o => o.kind === 'add_node').length;
  if (ctx.visitsSoFar.addNodeCount + newAddCount > ctx.caps.MAX_AGENT_ADDED_NODES_PER_RUN) {
    return { ok: false, error: `agent-added nodes cap exceeded (${ctx.visitsSoFar.addNodeCount + newAddCount} > ${ctx.caps.MAX_AGENT_ADDED_NODES_PER_RUN})` };
  }

  for (const op of ops) {
    if (op.kind === 'delete_node' && op.nodeId === ctx.currentNodeId) {
      return { ok: false, error: `cannot delete the currently-executing node (${ctx.currentNodeId})` };
    }
  }

  const existingNodeIds = new Set(def.nodes.map(n => n.id));
  const deleted = new Set<string>();
  // Separate namespaces: node refs (resolvable as edge source/target) vs edge refs (not).
  const nodeRefs = new Map<string, '<pending>'>();
  const edgeRefs = new Set<string>();
  for (const op of ops) {
    if (op.kind === 'delete_node') deleted.add(op.nodeId);
    if (op.kind === 'add_node' && op.localRef) {
      // Agents often (correctly) pass localRef with the `@` prefix that they
      // use in edge source/target references. resolveRef strips the @ on
      // lookup, so we normalise here to keep the two consistent. Without this
      // strip, edges referencing @worktree never resolve even though
      // @worktree was added in the same batch.
      const key = op.localRef.startsWith('@') ? op.localRef.slice(1) : op.localRef;
      if (nodeRefs.has(key) || edgeRefs.has(key)) {
        return { ok: false, error: `duplicate localRef "${op.localRef}"` };
      }
      // Reserve the future id (don't consume the generator yet — applyOps owns generation).
      // For validation purposes we just track presence.
      nodeRefs.set(key, '<pending>');
    }
    if (op.kind === 'add_edge' && op.localRef) {
      const key = op.localRef.startsWith('@') ? op.localRef.slice(1) : op.localRef;
      if (nodeRefs.has(key) || edgeRefs.has(key)) {
        return { ok: false, error: `duplicate localRef "${op.localRef}"` };
      }
      edgeRefs.add(key);
    }
  }

  // Resolves an edge source/target value to a confirmed node identity, or null if invalid.
  // Edge localRefs are NOT resolvable as node identifiers.
  const resolveRef = (s: string): string | null => {
    if (s.startsWith('@')) {
      const ref = s.slice(1);
      return nodeRefs.has(ref) ? `@${ref}` : null;
    }
    return existingNodeIds.has(s) && !deleted.has(s) ? s : null;
  };

  const deletedSoFar = new Set<string>();
  for (const op of ops) {
    if (op.kind === 'add_edge') {
      const src = resolveRef(op.edge.source);
      const tgt = resolveRef(op.edge.target);
      if (!src) return { ok: false, error: `add_edge: source "${op.edge.source}" does not resolve to a node in the post-apply graph` };
      if (!tgt) return { ok: false, error: `add_edge: target "${op.edge.target}" does not resolve to a node in the post-apply graph` };
    }
    if (op.kind === 'update_node') {
      if (!existingNodeIds.has(op.nodeId)) return { ok: false, error: `update_node: node "${op.nodeId}" does not exist` };
      if (deletedSoFar.has(op.nodeId)) return { ok: false, error: `update_node: node "${op.nodeId}" was deleted earlier in this batch` };
    }
    if (op.kind === 'delete_node') {
      if (!existingNodeIds.has(op.nodeId)) return { ok: false, error: `delete_node: node "${op.nodeId}" does not exist` };
      if (deletedSoFar.has(op.nodeId)) return { ok: false, error: `delete_node: node "${op.nodeId}" was already deleted earlier in this batch` };
      deletedSoFar.add(op.nodeId);
    }
    if (op.kind === 'delete_edge' && !def.edges.some(e => e.id === op.edgeId)) {
      return { ok: false, error: `delete_edge: edge "${op.edgeId}" does not exist` };
    }
  }

  // Reference resolution is intentionally runtime-owned. `validateOps`
  // checks graph structure; executor-specific output shapes can be dynamic
  // (chat JSON fields, HTTP response bodies), so save-time validation must
  // not reject fields that may be produced during the run.
  return { ok: true };
}

export interface ApplyResult {
  def: WorkflowDefinition;
  addedNodeIds: string[];
  addedEdgeIds: string[];
  updatedNodeIds: string[];
  deletedNodeIds: string[];
  deletedEdgeIds: string[];
  localRefs: Record<string, string>;
  takenEdgeId?: string;
}

export function applyOps(
  ops: ModifyOp[],
  def: WorkflowDefinition,
  ctx: ValidateContext,
  thenTakeEdgeId?: string,
): ApplyResult {
  let nodes: WorkflowNode[] = [...def.nodes];
  let edges: WorkflowEdge[] = [...def.edges];
  const addedNodeIds: string[] = [];
  const addedEdgeIds: string[] = [];
  const updatedNodeIds: string[] = [];
  const deletedNodeIds: string[] = [];
  const deletedEdgeIds: string[] = [];
  const localRefs: Record<string, string> = {};
  const nodeRefIds = new Map<string, string>();
  const edgeRefIds = new Map<string, string>();

  // Pre-assign generated ids for add ops so refs can resolve. The order
  // here also defines the addedNodeIds/addedEdgeIds order in the result.
  // localRef is normalised by stripping a leading `@` so both `@foo` and
  // `foo` resolve identically — agents tend to use the `@`-prefixed form
  // consistent with how edge source/target references look.
  const normalizeRef = (r: string): string => r.startsWith('@') ? r.slice(1) : r;
  for (const op of ops) {
    if (op.kind === 'add_node') {
      const id = ctx.idGen.node();
      addedNodeIds.push(id);
      if (op.localRef) {
        const key = normalizeRef(op.localRef);
        nodeRefIds.set(key, id);
        localRefs[op.localRef] = id;
      }
    } else if (op.kind === 'add_edge') {
      const id = ctx.idGen.edge();
      addedEdgeIds.push(id);
      if (op.localRef) {
        const key = normalizeRef(op.localRef);
        edgeRefIds.set(key, id);
        localRefs[op.localRef] = id;
      }
    }
  }

  const resolveNodeRef = (s: string): string => s.startsWith('@') ? (nodeRefIds.get(s.slice(1)) ?? s.slice(1)) : s;

  let addNodeIdx = 0;
  let addEdgeIdx = 0;
  for (const op of ops) {
    if (op.kind === 'add_node') {
      const id = addedNodeIds[addNodeIdx++]!;
      const assembledNode = {
        ...(resolveLocalRefsInValue(op.node, nodeRefIds) as any),
        id,
        position: op.node.position ?? DEFAULT_AGENT_NODE_POSITION,
        addedBy: 'agent',
        // `addedInRunId` is `z.string().min(1).optional()` — provenance is
        // OMITTED (not an empty string) when no run id is available. Stamping
        // `''` violated the optional-min(1) contract and made the post-apply
        // `workflowDefinitionSchema.parse` reject the whole batch.
        ...(ctx.runId ? { addedInRunId: ctx.runId } : {}),
      };
      nodes.push(assembledNode as unknown as WorkflowNode);
    } else if (op.kind === 'add_edge') {
      const id = addedEdgeIds[addEdgeIdx++]!;
      edges.push({
        id,
        source: resolveNodeRef(op.edge.source),
        target: resolveNodeRef(op.edge.target),
        ...(op.edge.data ? { data: resolveLocalRefsInValue(op.edge.data, nodeRefIds) as WorkflowEdge['data'] } : {}),
        addedBy: 'agent',
        ...(ctx.runId ? { addedInRunId: ctx.runId } : {}),
      });
    } else if (op.kind === 'update_node') {
      const idx = nodes.findIndex(n => n.id === op.nodeId);
      if (idx >= 0) {
        const existing = nodes[idx]!;
        // `update_node` is a FIRST-CLASS, fully-sanctioned op (graph-evolution
        // policy: refining an existing node's instructions/command/config in
        // place is the correct move for output-quality feedback on a built
        // pipeline — it keeps downstream edges and `{{node.message}}` refs
        // intact; adding a parallel node or rebuilding would break them).
        // The ONLY genuinely risky update_node is one that changes a node's
        // IDENTITY/STRUCTURE — its `type` or `id` — because that repurposes
        // the node under a stable id and silently breaks provenance and any
        // routing built around its original role. The patch only ever merges
        // into `node.data` (type/id are never mutated here), so a patch that
        // carries a DIFFERENT `type` or `id` than the existing node signals
        // that provenance-breaking intent. Warn ONLY in that case so the
        // signal stays meaningful and we don't cry wolf on legitimate
        // in-place refinement; never hard-fail (the data merge still applies).
        const rawPatch = (op.patch ?? {}) as Record<string, unknown>;
        const patchedType =
          typeof rawPatch.type === 'string' ? rawPatch.type : undefined;
        const patchedId =
          typeof rawPatch.id === 'string' ? rawPatch.id : undefined;
        const existingType = (existing as { type?: string }).type;
        if (
          (patchedType !== undefined && patchedType !== existingType) ||
          (patchedId !== undefined && patchedId !== op.nodeId)
        ) {
          console.warn(
            `[modifyWorkflow] update_node on ${op.nodeId} attempts to change node ` +
            `IDENTITY/STRUCTURE (` +
            (patchedType !== undefined && patchedType !== existingType
              ? `type ${existingType} → ${patchedType}`
              : '') +
            (patchedId !== undefined && patchedId !== op.nodeId
              ? `${patchedType !== undefined && patchedType !== existingType ? ', ' : ''}id ${op.nodeId} → ${patchedId}`
              : '') +
            `). update_node only refines node.data; repurposing a node under a ` +
            `stable id breaks provenance and routing — add a new typed node and ` +
            `rewire instead. Refining instructions/command/config of a same-type ` +
            `node is legitimate and does NOT warn.`,
          );
        }
        // Tolerant patch unwrapping: agents commonly emit
        //   `patch: { data: { kind: "cron", ... } }`
        // or
        //   `patch: { data: { kind: "cron", ... }, type: "trigger" }`
        // instead of the canonical
        //   `patch: { kind: "cron", ... }`.
        // All three should mean "merge these fields into node.data". Detect
        // an inner `data` object and unwrap it, ignoring redundant outer
        // keys like `type` and `id` (which the agent often echoes back
        // from a topology snapshot). Without this, the result becomes a
        // nested `data.data` field that the engine never reads.
        let patch: Record<string, unknown> = op.patch as Record<string, unknown>;
        if (
          typeof patch.data === 'object' &&
          patch.data !== null &&
          !Array.isArray(patch.data)
        ) {
          console.warn(
            `[modifyWorkflow] update_node ${op.nodeId}: patch is wrapped as { data: {...} }; ` +
            `canonical shape is { ...fields } directly. Unwrapping for compatibility.`,
          );
          patch = patch.data as Record<string, unknown>;
        }
        const resolvedPatch = resolveLocalRefsInValue(patch, nodeRefIds) as Record<string, unknown>;
        nodes[idx] = {
          ...existing,
          data: { ...(existing.data as any), ...resolvedPatch },
        } as WorkflowNode;
        updatedNodeIds.push(op.nodeId);
      }
    } else if (op.kind === 'delete_node') {
      nodes = nodes.filter(n => n.id !== op.nodeId);
      edges = edges.filter(e => e.source !== op.nodeId && e.target !== op.nodeId);
      deletedNodeIds.push(op.nodeId);
    } else if (op.kind === 'delete_edge') {
      edges = edges.filter(e => e.id !== op.edgeId);
      deletedEdgeIds.push(op.edgeId);
    }
  }

  const newDef: WorkflowDefinition = { ...def, nodes, edges };
  workflowDefinitionSchema.parse(newDef);

  let takenEdgeId: string | undefined;
  if (thenTakeEdgeId) {
    if (thenTakeEdgeId.startsWith('@')) {
      const refId = edgeRefIds.get(thenTakeEdgeId.slice(1));
      if (!refId) {
        // The agent declared a routing intent referencing a localRef that
        // doesn't match any edge added in this batch. Fail loudly rather
        // than silently dropping the routing decision — otherwise a typo
        // would let the engine auto-route or terminate the run with no
        // signal to the agent that its intent was ignored.
        throw new Error(
          `thenTakeEdgeId: local ref "${thenTakeEdgeId}" does not match any edge added in this batch`,
        );
      }
      takenEdgeId = refId;
    } else {
      takenEdgeId = thenTakeEdgeId;
    }
  }

  // If a routing decision was specified, verify it resolves to a real edge
  // OUTGOING FROM the currently-executing node in the post-apply graph.
  // Without this check, an agent could pass a bogus edge id and silently
  // terminate the run (engine.pickNext returns nextId=null when the declared
  // edge isn't in the outgoing set), or route through an unrelated edge that
  // happens to share an id elsewhere.
  if (takenEdgeId) {
    const taken = newDef.edges.find(e => e.id === takenEdgeId);
    if (!taken) {
      throw new Error(`thenTakeEdgeId: edge "${thenTakeEdgeId}" does not exist in the post-apply graph`);
    }
    if (taken.source !== ctx.currentNodeId) {
      throw new Error(`thenTakeEdgeId: edge "${takenEdgeId}" is not an outgoing edge of the currently-executing node (${ctx.currentNodeId})`);
    }
  }

  return { def: newDef, addedNodeIds, addedEdgeIds, updatedNodeIds, deletedNodeIds, deletedEdgeIds, localRefs, takenEdgeId };
}

function resolveLocalRefsInValue(value: unknown, nodeRefIds: Map<string, string>): unknown {
  if (typeof value === 'string') {
    return value.replace(
      /\{\{\s*@([A-Za-z0-9_-]+)((?:\.[\w$][\w$.]*)?)\s*\}\}/g,
      (match, ref: string, rest: string = '') => {
        const id = nodeRefIds.get(ref);
        return id ? `{{${id}${rest}}}` : match;
      },
    );
  }

  if (Array.isArray(value)) {
    return value.map(item => resolveLocalRefsInValue(item, nodeRefIds));
  }

  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = resolveLocalRefsInValue(child, nodeRefIds);
    }
    return out;
  }

  return value;
}

/**
 * Render the workflow topology.
 *
 * Two call shapes — both formats are stable contracts:
 *
 *   1. `formatTopology(def, currentNodeId)` — LEGACY. Renders the current
 *      node plus its outgoing edges (with descriptions and target types).
 *      Used by AgentNodeExecutor's system prompt (`<workflow_topology>`)
 *      and by `modify_workflow` tool results. Body preserved verbatim so
 *      these callers and their downstream snapshots are unaffected.
 *
 *   2. `formatTopology(def, { runState, cursorId? })` — RICH (Phase 1
 *      Working Memory). Renders the whole graph with per-node status
 *      badges, pinned data, and per-edge `[taken]` markers. Used by the
 *      agent loop to project run progress back into the prompt.
 */
export function formatTopology(def: WorkflowDefinition, currentNodeId: string): string;
export function formatTopology(def: WorkflowDefinition, opts: RichFormatOpts): string;
export function formatTopology(
  def: WorkflowDefinition,
  arg2: string | RichFormatOpts,
): string {
  if (typeof arg2 === 'object' && arg2 !== null && 'runState' in arg2) {
    return formatRich(def, arg2);
  }
  return formatLegacy(def, arg2 as string);
}

export interface RichFormatOpts {
  runState: RunState;
  cursorId?: string;
}

// --- Full whole-graph renderer (agent-legible, no run state) ----------------

const MAX_SNIPPET_LEN = 50;

/**
 * Render the ENTIRE workflow graph as a stable, parseable, agent-legible
 * string — every node and every edge, with NO dependency on run state.
 *
 * Unlike `formatTopology(def, currentNodeId)` (legacy: current node +
 * outgoing only) and `formatTopology(def, { runState })` (rich: requires a
 * RunState and emits status badges), this is a pure structural projection
 * the agent can read to understand the whole workflow before mutating it.
 *
 * Deterministic: node/edge order follows the input arrays verbatim.
 *
 *   Nodes:
 *     <id> [<type>] "<label|kind|instr-snippet>"
 *
 *   Edges:
 *     <source> -> <target>            (plus ` [<description>]` when present)
 *
 * The descriptor prefers `data.label`, then `data.kind` (so trigger nodes
 * surface `job-started`/`cron`), then a ~50-char snippet of
 * `data.instructions`/`data.command`, else empty string.
 */
/**
 * An "unbuilt seed" is an agent workflow that has a trigger (and possibly an
 * end marker) but NO work node — i.e. nothing the engine can actually execute.
 * After the in-graph planner was retired, the `general` agent template is
 * exactly this: a lone `job-started` trigger. Firing such a workflow on job
 * creation runs an empty ~28ms no-op and goes idle, so the user's goal never
 * reaches the conversational design loop.
 *
 * Returns `true` iff every node is a `trigger` or `end` (no chat/terminal/
 * http/file work node). An empty `nodes` array is also unbuilt.
 *
 * Canonical, side-effect-free. Both job-kickoff sites use this single
 * function to decide design-loop vs. fire-the-workflow.
 */
export function isUnbuiltSeed(def: WorkflowDefinition): boolean {
  return def.nodes.every(n => n.type === 'trigger' || n.type === 'end');
}

/**
 * Should a job's existing workflow TAKE OVER execution on job-start (fire its
 * job-started trigger) instead of routing the goal to the design loop?
 *
 * Only a BUILT pipeline that actually has a job-started trigger takes over.
 * An UNBUILT SEED is just a job-started trigger (+ end) with no work nodes —
 * firing it is an empty ~18ms no-op that loses the user's goal. Such a job
 * MUST fall through to `routeJobKickoff` (the conversational design loop) so
 * the pipeline actually gets built. Mirrors the seed-vs-built split
 * `routeJobKickoff` itself uses — same canonical `isUnbuiltSeed`.
 */
export function shouldWorkflowTakeOver(def: WorkflowDefinition): boolean {
  const hasJobStartedTrigger = def.nodes.some(
    n => n.type === 'trigger' && (n.data as { kind?: string } | undefined)?.kind === 'job-started',
  );
  return hasJobStartedTrigger && !isUnbuiltSeed(def);
}

export function formatFullTopology(def: WorkflowDefinition): string {
  const lines: string[] = ['Nodes:'];
  if (def.nodes.length === 0) {
    lines.push('  (none)');
  } else {
    for (const node of def.nodes) {
      lines.push(`  ${node.id} [${node.type}] "${nodeDescriptor(node)}"`);
    }
  }
  lines.push('', 'Edges:');
  if (def.edges.length === 0) {
    lines.push('  (none)');
  } else {
    for (const edge of def.edges) {
      const edgeId =
        typeof edge.id === 'string' && edge.id.length > 0 ? edge.id : '(no-id)';
      lines.push(
        `  ${edgeId}: ${edge.source} -> ${edge.target}${edgeDescriptor(edge)}`,
      );
    }
  }
  return lines.join('\n');
}

function nodeDescriptor(node: WorkflowNode): string {
  const data = (node.data ?? {}) as Record<string, unknown>;
  if (typeof data.label === 'string' && data.label.length > 0) return data.label;
  if (typeof data.kind === 'string' && data.kind.length > 0) return data.kind;
  const snippetSrc =
    (typeof data.instructions === 'string' && data.instructions) ||
    (typeof data.command === 'string' && data.command) ||
    '';
  if (snippetSrc.length === 0) return '';
  return snippetSrc.length <= MAX_SNIPPET_LEN
    ? snippetSrc
    : snippetSrc.slice(0, MAX_SNIPPET_LEN);
}

function edgeDescriptor(edge: WorkflowEdge): string {
  const data = (edge as { data?: { description?: unknown } }).data;
  const desc = data && typeof data.description === 'string' ? data.description.trim() : '';
  return desc.length > 0 ? ` [${desc}]` : '';
}

// --- Rich (Phase 1) renderer ------------------------------------------------

const MAX_PINNED_LEN = 120;
const MAX_ERROR_LEN = 240;

function formatRich(def: WorkflowDefinition, opts: RichFormatOpts): string {
  const lines: string[] = ['Nodes:'];
  if (def.nodes.length === 0) {
    lines.push('  (none)');
  } else {
    for (const node of def.nodes) {
      const ns = opts.runState.nodes[node.id];
      const cursor = opts.cursorId === node.id ? ' [CURSOR]' : '';
      lines.push(`  - ${node.id} (${node.type}) ${formatBadge(ns)}${cursor}${formatPinned(node.data as Record<string, unknown> | undefined)}`);
    }
  }
  lines.push('', 'Edges:');
  if (def.edges.length === 0) {
    lines.push('  (none)');
  } else {
    for (const edge of def.edges) {
      const taken = opts.runState.edges[edge.id]?.taken ? ' [taken]' : '';
      const edgeData = (edge as { data?: { description?: unknown } }).data;
      const desc = edgeData && typeof edgeData.description === 'string'
        ? `: ${truncPinned(edgeData.description)}`
        : '';
      lines.push(`  - ${edge.id}: ${edge.source} → ${edge.target}${desc}${taken}`);
    }
  }
  return lines.join('\n');
}

function formatBadge(s: NodeRunState | undefined): string {
  if (!s) return '[pending]';
  if (s.status === 'failed') {
    const err = s.lastError ? `, error="${s.lastError.slice(0, MAX_ERROR_LEN)}"` : '';
    return `[failed, attempts=${s.attempts}${err}]`;
  }
  return `[${s.status}]`;
}

function formatPinned(data: Record<string, unknown> | undefined): string {
  if (!data) return '';
  const parts: string[] = [];
  // Label first — it's the friendly name the agent / user picked. Surfacing
  // it teaches the design agent that label= is a settable field on every
  // work node, not just chat/end (where it was historically the only
  // schema-allowed location).
  if (typeof data.label === 'string' && data.label.length > 0) {
    parts.push(`label=${truncPinned(data.label)}`);
  }
  if (typeof data.url === 'string') parts.push(`url=${truncPinned(data.url)}`);
  if (typeof data.method === 'string') parts.push(`method=${data.method}`);
  if (typeof data.op === 'string') parts.push(`op=${data.op}`);
  if (typeof data.action === 'string') parts.push(`action=${data.action}`);
  if (typeof data.target === 'string') parts.push(`target=${truncPinned(data.target)}`);
  if (typeof data.command === 'string') parts.push(`command=${truncPinned(data.command)}`);
  if (typeof data.path === 'string') parts.push(`path=${truncPinned(data.path)}`);
  if (typeof data.schedule === 'string') parts.push(`schedule=${data.schedule}`);
  if (typeof data.kind === 'string') parts.push(`kind=${data.kind}`);
  if (typeof data.instructions === 'string') {
    const s = data.instructions;
    parts.push(s.length <= MAX_PINNED_LEN ? `instructions=${JSON.stringify(s)}` : `instructions=<${s.length} chars>`);
  }
  return parts.length ? ` {${parts.join(', ')}}` : '';
}

function truncPinned(s: string): string {
  return s.length <= MAX_PINNED_LEN ? s : s.slice(0, MAX_PINNED_LEN - 1) + '…';
}

// --- Legacy renderer — preserved VERBATIM from the original formatTopology --

function formatLegacy(def: WorkflowDefinition, currentNodeId: string): string {
  const currentNode = def.nodes.find(n => n.id === currentNodeId);
  if (!currentNode) return '';
  const outgoing = def.edges.filter(e => e.source === currentNodeId);
  const edgeLines = outgoing.length === 0
    ? '  (none — this is a terminal node)'
    : outgoing
        .map(e => {
          const desc = (e.data?.description ?? '').toString().trim() || '(no description)';
          const target = def.nodes.find(n => n.id === e.target);
          const targetType = target?.type ?? 'unknown';
          return `  - ${e.id} → ${e.target} [${targetType}]: ${desc}`;
        })
        .join('\n');
  return `Current node: ${currentNode.id} (${currentNode.type})\n\nOutgoing edges:\n${edgeLines}`;
}

/**
 * Render an `update_node` patch as a per-field diff the user can actually
 * read in the chat confirmation prompt. Strings shorter than 80 chars are
 * shown verbatim; longer values and nested structures are JSON-encoded with
 * a length cap so a giant `instructions` rewrite doesn't flood the chat.
 */
function renderUpdatePatch(
  existingData: Record<string, unknown> | undefined,
  patch: Record<string, unknown>,
): string {
  const keys = Object.keys(patch);
  if (keys.length === 0) return '    (no fields)';
  const MAX = 200;
  const renderValue = (v: unknown): string => {
    if (v === undefined) return '<unset>';
    if (typeof v === 'string') {
      return v.length <= 80 ? JSON.stringify(v) : JSON.stringify(v.slice(0, 80)) + ' …';
    }
    const j = JSON.stringify(v);
    return j.length <= MAX ? j : j.slice(0, MAX) + '…';
  };
  return keys
    .map(k => {
      const prev = existingData?.[k];
      const next = patch[k];
      return `    ${k}: ${renderValue(prev)} → ${renderValue(next)}`;
    })
    .join('\n');
}

export function summarizeOps(ops: ModifyOp[], def: WorkflowDefinition): string {
  const lines: string[] = [];
  for (const op of ops) {
    if (op.kind === 'add_node') {
      lines.push(`• Add node (${(op.node as any).type})`);
    } else if (op.kind === 'add_edge') {
      lines.push(`• Add edge ${op.edge.source} → ${op.edge.target}`);
    } else if (op.kind === 'update_node') {
      const existing = def.nodes.find(n => n.id === op.nodeId);
      const head = `• Update node ${op.nodeId}${existing ? ` (${existing.type})` : ''}`;
      const diff = renderUpdatePatch(
        existing?.data as Record<string, unknown> | undefined,
        op.patch as Record<string, unknown>,
      );
      lines.push(`${head}\n${diff}`);
    } else if (op.kind === 'delete_node') {
      const existing = def.nodes.find(n => n.id === op.nodeId);
      lines.push(`• Delete node ${op.nodeId}${existing ? ` (${existing.type})` : ''}`);
    } else if (op.kind === 'delete_edge') {
      const existing = def.edges.find(e => e.id === op.edgeId);
      const route = existing ? ` (${existing.source} → ${existing.target})` : '';
      lines.push(`• Delete edge ${op.edgeId}${route}`);
    }
  }
  return lines.join('\n');
}
