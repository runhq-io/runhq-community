import type { WorkflowDefinition } from '@runhq/server-protocol';

/**
 * Tarjan's strongly-connected-components algorithm.
 *
 * Iterative implementation to avoid recursion-depth limits on pathological
 * inputs (Zod caps node count at 30 today, so a recursive variant would be
 * safe — but Tarjan's iterative shape is well-known and keeps us cap-agnostic
 * if that bound is raised later).
 *
 * Returns the list of SCCs as arrays of node ids. Each node id appears in
 * exactly one SCC. The order between SCCs matches reverse-topological order
 * of the condensation, which we don't depend on — callers treat each SCC
 * independently.
 */
export function findStronglyConnectedComponents(def: WorkflowDefinition): string[][] {
  const adj = new Map<string, string[]>();
  for (const n of def.nodes) adj.set(n.id, []);
  for (const e of def.edges) {
    const list = adj.get(e.source);
    if (list) list.push(e.target);
  }

  const indexOf = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  let counter = 0;

  // Iterative DFS frame: nodeId + cursor into its adjacency list.
  interface Frame { id: string; iter: number }

  for (const start of def.nodes) {
    if (indexOf.has(start.id)) continue;

    const frames: Frame[] = [{ id: start.id, iter: 0 }];
    indexOf.set(start.id, counter);
    lowlink.set(start.id, counter);
    counter++;
    stack.push(start.id);
    onStack.add(start.id);

    while (frames.length > 0) {
      const top = frames[frames.length - 1];
      const neighbours = adj.get(top.id) ?? [];
      if (top.iter < neighbours.length) {
        const next = neighbours[top.iter];
        top.iter++;
        if (!indexOf.has(next)) {
          indexOf.set(next, counter);
          lowlink.set(next, counter);
          counter++;
          stack.push(next);
          onStack.add(next);
          frames.push({ id: next, iter: 0 });
        } else if (onStack.has(next)) {
          lowlink.set(top.id, Math.min(lowlink.get(top.id)!, indexOf.get(next)!));
        }
      } else {
        // All neighbours exhausted. If we're a root, pop the SCC.
        if (lowlink.get(top.id) === indexOf.get(top.id)) {
          const scc: string[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            scc.push(w);
            if (w === top.id) break;
          }
          sccs.push(scc);
        }
        frames.pop();
        if (frames.length > 0) {
          const parent = frames[frames.length - 1];
          lowlink.set(parent.id, Math.min(lowlink.get(parent.id)!, lowlink.get(top.id)!));
        }
      }
    }
  }
  return sccs;
}

export interface InescapableCycle {
  /** Node ids that participate in the inescapable cycle (the SCC). */
  members: string[];
}

/**
 * A non-trivial SCC is "inescapable" when no node in the SCC has an outgoing
 * edge to a node outside the SCC. A run that enters such a region cannot
 * terminate by design — every traversal step stays within the cycle.
 *
 * Single-node SCCs count as non-trivial only when they have a self-loop
 * (Tarjan emits single-node SCCs for every node; the no-self-loop case is
 * just a regular DAG vertex, not a cycle).
 */
export function findInescapableCycles(def: WorkflowDefinition): InescapableCycle[] {
  const sccs = findStronglyConnectedComponents(def);
  const result: InescapableCycle[] = [];
  for (const scc of sccs) {
    const memberSet = new Set(scc);
    const isCycle =
      scc.length > 1 ||
      (scc.length === 1 && def.edges.some(e => e.source === scc[0] && e.target === scc[0]));
    if (!isCycle) continue;
    const hasExit = def.edges.some(e => memberSet.has(e.source) && !memberSet.has(e.target));
    if (!hasExit) result.push({ members: [...scc].sort() });
  }
  return result;
}
