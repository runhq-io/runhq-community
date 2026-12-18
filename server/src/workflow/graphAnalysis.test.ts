import { describe, it, expect } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { findStronglyConnectedComponents, findInescapableCycles } from './graphAnalysis.js';

function def(
  nodeIds: string[],
  edges: { id: string; source: string; target: string }[],
): WorkflowDefinition {
  return {
    nodes: nodeIds.map(id => ({ id, type: 'terminal' as const, position: { x: 0, y: 0 }, data: { command: 'echo ok' } })),
    edges,
  };
}

describe('findStronglyConnectedComponents', () => {
  it('returns one trivial SCC per node for an empty graph', () => {
    const sccs = findStronglyConnectedComponents(def(['a', 'b', 'c'], []));
    expect(sccs.flat().sort()).toEqual(['a', 'b', 'c']);
    // No non-trivial SCCs.
    expect(sccs.every(s => s.length === 1)).toBe(true);
  });

  it('detects a 2-cycle as one SCC', () => {
    const sccs = findStronglyConnectedComponents(def(['a', 'b'], [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
    ]));
    const big = sccs.find(s => s.length > 1)!;
    expect(big.sort()).toEqual(['a', 'b']);
  });

  it('detects a 3-cycle as one SCC', () => {
    const sccs = findStronglyConnectedComponents(def(['a', 'b', 'c'], [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'c' },
      { id: 'e3', source: 'c', target: 'a' },
    ]));
    const big = sccs.find(s => s.length > 1)!;
    expect(big.sort()).toEqual(['a', 'b', 'c']);
  });

  it('handles a node with a self-loop', () => {
    const sccs = findStronglyConnectedComponents(def(['a'], [
      { id: 'e1', source: 'a', target: 'a' },
    ]));
    expect(sccs).toEqual([['a']]);
  });
});

describe('findInescapableCycles', () => {
  it('returns empty for an acyclic graph', () => {
    expect(findInescapableCycles(def(['a', 'b'], [
      { id: 'e1', source: 'a', target: 'b' },
    ]))).toEqual([]);
  });

  it('flags a self-loop with no escape', () => {
    const cycles = findInescapableCycles(def(['a'], [
      { id: 'e1', source: 'a', target: 'a' },
    ]));
    expect(cycles).toHaveLength(1);
    expect(cycles[0].members).toEqual(['a']);
  });

  it('flags a 2-cycle with no escape', () => {
    const cycles = findInescapableCycles(def(['a', 'b'], [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
    ]));
    expect(cycles).toHaveLength(1);
    expect(cycles[0].members).toEqual(['a', 'b']);
  });

  it('does NOT flag a cycle with an exit edge', () => {
    // a ↔ b cycle but a → c is an exit; SCC {a,b} has an outgoing edge.
    const cycles = findInescapableCycles(def(['a', 'b', 'c'], [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
      { id: 'e3', source: 'a', target: 'c' },
    ]));
    expect(cycles).toEqual([]);
  });

  it('does NOT flag the predecessor as part of the cycle', () => {
    // trigger → a → b → a: SCC is {a, b}; trigger is upstream, not in cycle.
    const cycles = findInescapableCycles(def(['t', 'a', 'b'], [
      { id: 'e0', source: 't', target: 'a' },
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
    ]));
    expect(cycles).toHaveLength(1);
    expect(cycles[0].members).toEqual(['a', 'b']);
  });

  it('flags multiple independent inescapable cycles', () => {
    const cycles = findInescapableCycles(def(['a', 'b', 'c', 'd'], [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
      { id: 'e3', source: 'c', target: 'd' },
      { id: 'e4', source: 'd', target: 'c' },
    ]));
    expect(cycles).toHaveLength(2);
    const memberSets = cycles.map(c => c.members);
    expect(memberSets).toContainEqual(['a', 'b']);
    expect(memberSets).toContainEqual(['c', 'd']);
  });
});
