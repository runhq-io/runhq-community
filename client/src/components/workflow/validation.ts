import { workflowDefinitionSchema, type WorkflowDefinition } from '@runhq/server-protocol';
import { findInescapableCycles } from './graphAnalysis';

export type ValidationResult = { ok: true } | { ok: false; error: string };

export function validateDefinition(def: WorkflowDefinition): ValidationResult {
  const z = workflowDefinitionSchema.safeParse(def);
  if (!z.success) {
    const first = z.error.issues[0];
    return { ok: false, error: first?.message ?? 'invalid definition' };
  }

  // Inescapable-cycle detection (mirrors server-side `assertNoInescapableCycles`).
  // A cycle (non-trivial strongly-connected component) is allowed as long as
  // at least one of its nodes has an outgoing edge leaving the SCC — that
  // gives the run a way to terminate. The MAX_VISITS_PER_NODE runtime cap
  // remains a defense-in-depth backstop.
  const cycles = findInescapableCycles(def);
  if (cycles.length > 0) {
    const first = cycles[0];
    return {
      ok: false,
      error:
        `inescapable cycle: nodes [${first.members.join(', ')}] form a loop with no outgoing edge to escape; ` +
        `add an edge from one of these nodes to a node outside the cycle (e.g. a router branch to an end node)`,
    };
  }

  // Edge shape: end-node sink; multi-edge sources of any node type require
  // per-edge descriptions (mirrors server `assertMultiEdgeDescriptions`).
  // Multi-edge nodes are routed by the engine's `EdgePicker` at run time —
  // the description is the LLM's ground truth for the routing decision.
  const outDegree = new Map<string, number>();
  for (const e of def.edges) outDegree.set(e.source, (outDegree.get(e.source) ?? 0) + 1);
  for (const node of def.nodes) {
    const out = outDegree.get(node.id) ?? 0;
    if (node.type === 'end') {
      if (out > 0) return { ok: false, error: `end node ${node.id} must have zero outgoing edges (has ${out})` };
    }
  }

  // Multi-edge sources (any node type with ≥2 outgoing edges) must label
  // every outgoing edge with a non-empty description. Mirrors server-side
  // `assertMultiEdgeDescriptions`. The router-specific check above is
  // intentionally redundant — it produces a clearer "router edge…" error
  // message before this generic rule runs.
  const sourceCounts = new Map<string, number>();
  for (const e of def.edges) sourceCounts.set(e.source, (sourceCounts.get(e.source) ?? 0) + 1);
  for (const e of def.edges) {
    if ((sourceCounts.get(e.source) ?? 0) < 2) continue;
    const desc = e.data?.description;
    if (!desc || !desc.trim()) {
      return {
        ok: false,
        error: `edge ${e.id} from ${e.source}: description is required when the source has more than one outgoing edge`,
      };
    }
  }

  return { ok: true };
}
