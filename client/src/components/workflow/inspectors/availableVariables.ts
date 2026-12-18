// Computes the set of templating variables available to a node, given the
// workflow's static structure. Feeds `findUnresolvedReferences` (below),
// which the inspector renders as the save-time warning banner that flags
// `{{...}}` references no upstream node (or well-known variable) can satisfy.
//
// Important caveat — the upstream walk treats every reachable predecessor as
// "available," but at runtime only one branch downstream of a Router actually
// populates `ctx[branchNodeId]`. References to nodes on the *not-taken* side
// of a router will succeed during validation (they're reachable) but fail at
// runtime (UnresolvedReferenceError). Those nodes' groups are flagged
// `conditional` so the warnings system knows the reference is design-time-
// valid even though it may not resolve on every run.

import type {
  WorkflowDefinition,
  WorkflowNode,
  TriggerData,
  NodeOutputSchema,
  NodeOutputField,
} from '@runhq/server-protocol';
import {
  NODE_OUTPUT_SCHEMAS,
  triggerOutputForKind,
  JOB_CONTEXT_VARIABLES,
  CODER_CONTEXT_VARIABLES,
} from '@runhq/server-protocol';

export interface VariableGroup {
  /** Stable key for keyed React rendering. */
  id: string;
  /** Source category. */
  kind: 'job' | 'trigger' | 'node';
  /** Header line shown above the field list (e.g. `http_abc123`). */
  title: string;
  /** Subtitle (e.g. `HTTP request`, `Trigger (Webhook)`). */
  subtitle: string;
  /**
   * For `kind === 'node'`: true when this group's node is downstream of a
   * Router and therefore only available on one branch at runtime.
   */
  conditional?: boolean;
  /** The reachable fields, with their declared type + description. */
  fields: NodeOutputField[];
  /** True when additional top-level fields may exist at run time. */
  allowsDynamicFields?: boolean;
  /**
   * Root segment used to match a `{{...}}` reference back to this group
   * during warnings checking — `findUnresolvedReferences` looks up the
   * first dotted segment of each reference path against `prefix`.
   */
  prefix: string;
}

/**
 * Build the list of variable groups available *as input* to the given node.
 *
 * Strategy:
 *   1. `$job` is always available.
 *   2. `$trigger` is available iff there is at least one trigger node
 *      reachable backwards from `forNodeId`. (For the trigger's own
 *      inspector, we hide `$trigger` — a trigger doesn't reference itself.)
 *   3. Each non-trigger upstream node contributes its declared output
 *      schema, keyed by its node id.
 *
 * Returns groups in insertion-friendly order: `$trigger`, `$job`, then
 * upstream nodes by topological proximity (closest first).
 */
export function computeAvailableVariables(
  def: WorkflowDefinition,
  forNodeId: string,
): VariableGroup[] {
  const upstream = collectUpstream(def, forNodeId);
  const groups: VariableGroup[] = [];

  // $trigger — derived from the (single) trigger reachable upstream. When
  // multiple triggers are reachable (rare; user has wired branches that
  // converge from different entry points), we surface only the first so
  // the warnings system has an unambiguous root to match against; the
  // typed reference `{{<triggerNodeId>.field}}` is always available via
  // the per-node groups below.
  const upstreamTrigger = upstream.nodes.find(n => n.type === 'trigger');
  if (upstreamTrigger && upstreamTrigger.id !== forNodeId) {
    const t = upstreamTrigger as Extract<WorkflowNode, { type: 'trigger' }>;
    const schema = triggerOutputForKind(t.data.kind);
    groups.push({
      id: '$trigger',
      kind: 'trigger',
      title: '$trigger',
      subtitle: `Trigger (${triggerKindLabel(t.data.kind)})`,
      fields: schema.fields,
      prefix: '$trigger',
    });
  }

  // $job — always available; populated by JobContextResolver before the
  // first step runs.
  groups.push({
    id: '$job',
    kind: 'job',
    title: JOB_CONTEXT_VARIABLES.prefix,
    subtitle: JOB_CONTEXT_VARIABLES.label,
    fields: JOB_CONTEXT_VARIABLES.fields,
    prefix: JOB_CONTEXT_VARIABLES.prefix,
  });

  // $coder — the task's resumable coder session. Offered on the nodes the engine
  // binds it on: every Terminal node and every Live Coder node. On a Terminal node
  // that launches no coder it resolves to '' (there is no session), which is why the
  // engine binds it there too rather than letting the reference throw mid-run.
  const focused = def.nodes.find(n => n.id === forNodeId);
  const drivesCoder = focused?.type === 'live-coder' || focused?.type === 'terminal';
  if (drivesCoder) {
    groups.push({
      id: '$coder',
      kind: 'job',
      title: CODER_CONTEXT_VARIABLES.prefix,
      subtitle: CODER_CONTEXT_VARIABLES.label,
      fields: CODER_CONTEXT_VARIABLES.fields,
      prefix: CODER_CONTEXT_VARIABLES.prefix,
    });
  }

  // $date / $now — run-context builtins seeded by the engine in
  // `server/src/workflow/engine.ts` on every run. Scalar leaves (no
  // dotted-field shape) so `findUnresolvedReferences` accepts a bare
  // `{{$date}}` reference without entering the per-field check. Added
  // because the design agent kept reaching for `{{$date}}` in
  // daily-cron file paths and the run failed with an unresolved reference.
  groups.push({
    id: '$date',
    kind: 'job',
    title: '$date',
    subtitle: 'Run start, UTC YYYY-MM-DD (e.g. 2026-05-20)',
    fields: [],
    prefix: '$date',
  });
  groups.push({
    id: '$now',
    kind: 'job',
    title: '$now',
    subtitle: 'Run start, full UTC ISO timestamp',
    fields: [],
    prefix: '$now',
  });

  // secret.* — project Secret Variables, referenced as `{{secret.NAME}}` in any
  // node's config/instructions and resolved by the engine's secrets reader at
  // run time. Names are project-scoped and dynamic (any UPPER_SNAKE_CASE name
  // the project defines), so this group accepts any field rather than
  // enumerating names — without it, EVERY legit `{{secret.X}}` reference was
  // flagged "not a reachable upstream node or well-known variable". (Typo'd
  // secret names are caught server-side via modify_workflow's secretWarnings.)
  groups.push({
    id: 'secret',
    kind: 'job',
    title: 'secret',
    subtitle: 'Project Secret Variables ({{secret.NAME}})',
    fields: [],
    allowsDynamicFields: true,
    prefix: 'secret',
  });

  // memory.* — cross-run agent memory, resolved by the engine's read proxy
  // (`memoryTemplateValue`) on every node's template context. The runtime has
  // always advertised it to agents ("also available in templates as
  // {{memory.namespace.key}}" — see server/src/workflow/memoryTools.ts), but the
  // validator did not know it, so every legitimate use was flagged. Namespaces and
  // keys are created at run time, so — like `secret` — the group accepts any field
  // rather than enumerating them.
  groups.push({
    id: 'memory',
    kind: 'job',
    title: 'memory',
    subtitle: 'Cross-run agent memory ({{memory.namespace.key}})',
    fields: [],
    allowsDynamicFields: true,
    prefix: 'memory',
  });

  // Per-node groups (excluding the focused node and excluding the trigger,
  // which is exposed via the $trigger alias above to avoid duplicate group
  // prefixes during warnings lookup).
  for (const upstreamNode of upstream.nodes) {
    if (upstreamNode.id === forNodeId) continue;
    if (upstreamNode.type === 'trigger') continue;
    const schema = schemaFor(upstreamNode);
    if (!schema) continue;
    groups.push({
      id: upstreamNode.id,
      kind: 'node',
      title: upstreamNode.id,
      subtitle: nodeSubtitle(upstreamNode),
      conditional: upstream.conditional.has(upstreamNode.id),
      fields: schema.fields,
      allowsDynamicFields: schema.allowsDynamicFields,
      prefix: upstreamNode.id,
    });
  }

  return groups;
}

/**
 * Output schema for a single node, forwarding to the internal `schemaFor`
 * helper. No current importers after the OUTPUTS section was removed
 * from the inspector — kept as a public surface in case downstream
 * tooling re-introduces a single-node lookup. Returns null for trigger
 * nodes whose kind hasn't yet been configured.
 */
export function outputSchemaForNode(node: WorkflowNode): NodeOutputSchema | null {
  return schemaFor(node);
}

/**
 * Flatten {@link computeAvailableVariables}' grouped result into the flat
 * `{ path, desc }` shape `TemplateHelpers` consumes for its
 * click-to-insert picker.
 *
 * Single source of truth: the engine seeds these in `ctx`, the validator
 * (`findUnresolvedReferences`) accepts them, and the inspector picker
 * surfaces them. Adding a new well-known variable in `engine.ts` +
 * `computeAvailableVariables` here automatically lights it up in every
 * inspector that wires this helper into `<TemplateHelpers variables=…>`.
 *
 * Output ordering preserves group order (well-knowns first, then upstream
 * nodes closest-first) and field order within each group, so the picker is
 * deterministic for a given graph.
 *
 *   - Scalar groups (`$date`, `$now`) — emitted as a single leaf entry
 *     `{ path: '$date', desc: subtitle }`. No field expansion.
 *   - Object groups (`$job`, upstream nodes) — one entry per declared field:
 *     `{ path: '$job.taskTitle', desc: field.description }`, etc.
 *   - Conditional / dynamic-shape groups are still emitted; the picker is
 *     UX, not validation. Reference warnings remain the source of truth
 *     for "this is safe to use right now."
 */
export function availableTemplateVariables(
  def: WorkflowDefinition,
  forNodeId: string,
): Array<{ path: string; desc: string }> {
  const out: Array<{ path: string; desc: string }> = [];
  for (const group of computeAvailableVariables(def, forNodeId)) {
    if (group.fields.length === 0) {
      // A dynamic-only prefix (e.g. `secret`) needs a name segment to be
      // usable — `{{secret}}` alone is meaningless — so don't surface it as a
      // click-to-insert leaf; it's still accepted by the validator.
      if (group.allowsDynamicFields) continue;
      // Scalar root variable (e.g. `$date`, `$now`) — no dotted field access.
      out.push({ path: group.prefix, desc: group.subtitle });
      continue;
    }
    for (const field of group.fields) {
      out.push({
        path: `${group.prefix}.${field.name}`,
        desc: field.description ?? group.subtitle,
      });
    }
  }
  return out;
}

/**
 * Walk a templated string and return the references whose root segment
 * doesn't match anything in `availableGroups`. Used by the inspector to
 * render the red "unresolved reference" banner.
 *
 * `availableGroups` is the same shape returned by `computeAvailableVariables`.
 * A reference like `{{http_abc.body.user.id}}` validates at the *root*
 * (`http_abc`) and the *first segment* (`body`) — deeper paths are dynamic
 * (HTTP body shape, agent message contents) and intentionally not validated.
 */
export interface UnresolvedReference {
  /** Full path as written, e.g. `http_abc.body.user.id`. */
  path: string;
  /** The root segment that failed to match (e.g. `http_abc`). */
  rootSegment: string;
  /** True when the root resolved but the first field segment did not. */
  rootResolvedButFieldDidNot: boolean;
}

export function findUnresolvedReferences(
  paths: string[],
  availableGroups: VariableGroup[],
): UnresolvedReference[] {
  const unresolved: UnresolvedReference[] = [];
  for (const path of paths) {
    const segments = path.split('.');
    const root = segments[0];
    const group = availableGroups.find(g => g.prefix === root);
    if (!group) {
      unresolved.push({ path, rootSegment: root, rootResolvedButFieldDidNot: false });
      continue;
    }
    if (segments.length > 1) {
      const fieldSegment = segments[1];
      if (group.allowsDynamicFields) continue;
      const matchesField = group.fields.some(f => f.name === fieldSegment);
      if (!matchesField) {
        unresolved.push({ path, rootSegment: root, rootResolvedButFieldDidNot: true });
      }
    }
  }
  return unresolved;
}

// ---------------------------------------------------------------------------
// internals
// ---------------------------------------------------------------------------

interface UpstreamWalk {
  /** Reachable predecessor nodes, closest first. */
  nodes: WorkflowNode[];
  /** Node ids that are downstream of at least one router on the way back. */
  conditional: Set<string>;
}

function collectUpstream(def: WorkflowDefinition, forNodeId: string): UpstreamWalk {
  const nodesById = new Map(def.nodes.map(n => [n.id, n]));
  const incoming = new Map<string, string[]>();
  for (const e of def.edges) {
    const arr = incoming.get(e.target) ?? [];
    arr.push(e.source);
    incoming.set(e.target, arr);
  }

  const visited = new Set<string>();
  const conditional = new Set<string>();
  const ordered: WorkflowNode[] = [];
  const queue: { id: string; viaRouter: boolean }[] = [];
  for (const src of incoming.get(forNodeId) ?? []) {
    queue.push({ id: src, viaRouter: false });
  }

  while (queue.length > 0) {
    const { id, viaRouter } = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodesById.get(id);
    if (!node) continue;
    ordered.push(node);
    if (viaRouter) conditional.add(id);
    const nextViaRouter = viaRouter;
    for (const src of incoming.get(id) ?? []) {
      queue.push({ id: src, viaRouter: nextViaRouter });
    }
  }
  return { nodes: ordered, conditional };
}

function schemaFor(node: WorkflowNode): NodeOutputSchema | null {
  if (node.type === 'trigger') {
    return triggerOutputForKind((node.data as TriggerData).kind);
  }
  const base = NODE_OUTPUT_SCHEMAS[node.type] ?? null;
  if (!base) return null;
  // Agentic nodes (terminal/http/file with `instructions`) run an agent
  // loop that can `provide_output` arbitrary fields beyond the node type's
  // static schema — e.g. a terminal node told to write a blog post exposes
  // {{node.title}}/{{node.content}}. Those are dynamic, so don't flag downstream
  // references to them as unresolved. (chat already declares allowsDynamicFields.)
  const instructions = (node.data as { instructions?: string }).instructions;
  const isAgentic = typeof instructions === 'string' && instructions.trim().length > 0;
  if (isAgentic && !base.allowsDynamicFields) {
    return { ...base, allowsDynamicFields: true };
  }
  return base;
}

function nodeSubtitle(node: WorkflowNode): string {
  switch (node.type) {
    case 'http':     return `HTTP ${(node.data as { method?: string }).method ?? ''}`.trim();
    case 'terminal': return 'Terminal';
    case 'file':     return `File ${(node.data as { op?: string }).op ?? ''}`.trim();
    case 'trigger':  return `Trigger (${triggerKindLabel((node.data as TriggerData).kind)})`;
    case 'end':      return 'End';
  }
}

function triggerKindLabel(kind: TriggerData['kind']): string {
  switch (kind) {
    case 'job-started': return 'Job started';
    case 'cron':        return 'Cron';
    case 'webhook':     return 'Webhook';
  }
}
