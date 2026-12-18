import { describe, it, expect } from 'vitest';
import { autoLayout, hasUnpositionedNodes, type LayoutNodeInput, type LayoutEdgeInput } from './autoLayout';
import { DEFAULT_AGENT_NODE_POSITION } from '@runhq/server-protocol';

const node = (id: string, type: string, x = 0, y = 0): LayoutNodeInput => ({ id, type, position: { x, y } });
const edge = (source: string, target: string): LayoutEdgeInput => ({ source, target });

describe('autoLayout', () => {
  it('returns the input unchanged for an empty graph', () => {
    expect(autoLayout([], [])).toEqual([]);
  });

  it('produces a finite position for a single node', () => {
    const out = autoLayout([node('a', 'chat')], []);
    expect(out).toHaveLength(1);
    expect(Number.isFinite(out[0].position.x)).toBe(true);
    expect(Number.isFinite(out[0].position.y)).toBe(true);
  });

  it('lays a linear chain left-to-right (x strictly increasing along edges)', () => {
    const nodes = [node('t', 'trigger'), node('c', 'chat'), node('e', 'end')];
    const edges = [edge('t', 'c'), edge('c', 'e')];
    const out = autoLayout(nodes, edges);
    const byId = Object.fromEntries(out.map(n => [n.id, n.position]));
    expect(byId.t.x).toBeLessThan(byId.c.x);
    expect(byId.c.x).toBeLessThan(byId.e.x);
  });

  it('places parallel branches at the same rank with distinct y-coordinates', () => {
    // t → a, t → b: a and b are siblings, same rank
    const nodes = [node('t', 'trigger'), node('a', 'chat'), node('b', 'chat')];
    const edges = [edge('t', 'a'), edge('t', 'b')];
    const out = autoLayout(nodes, edges);
    const byId = Object.fromEntries(out.map(n => [n.id, n.position]));
    expect(byId.a.x).toBeCloseTo(byId.b.x, 0);   // same x (same rank in LR layout)
    expect(byId.a.y).not.toBe(byId.b.y);          // different y
  });

  it('does not throw or produce NaN on cyclic graphs', () => {
    const nodes = [node('a', 'chat'), node('b', 'chat')];
    const edges = [edge('a', 'b'), edge('b', 'a')];
    const out = autoLayout(nodes, edges);
    for (const n of out) {
      expect(Number.isFinite(n.position.x)).toBe(true);
      expect(Number.isFinite(n.position.y)).toBe(true);
    }
  });

  it('places an isolated node (no edges) at a finite coordinate', () => {
    const out = autoLayout([node('a', 'chat'), node('b', 'chat')], []);
    for (const n of out) {
      expect(Number.isFinite(n.position.x)).toBe(true);
      expect(Number.isFinite(n.position.y)).toBe(true);
    }
  });

  it('is deterministic: same input → same output', () => {
    const nodes = [node('t', 'trigger'), node('c', 'chat'), node('e', 'end')];
    const edges = [edge('t', 'c'), edge('c', 'e')];
    expect(autoLayout(nodes, edges)).toEqual(autoLayout(nodes, edges));
  });

  it('preserves non-position fields on each node (provenance, data, type)', () => {
    const original: LayoutNodeInput & { addedBy: string; data: { foo: string } } = {
      id: 'a', type: 'chat', position: { x: 0, y: 0 },
      addedBy: 'agent', data: { foo: 'bar' },
    };
    const out = autoLayout([original], []);
    expect(out[0].addedBy).toBe('agent');
    expect(out[0].data).toEqual({ foo: 'bar' });
    expect(out[0].id).toBe('a');
    expect(out[0].type).toBe('chat');
  });
});

describe('hasUnpositionedNodes', () => {
  it('returns true when any node sits at the sentinel coordinate', () => {
    const nodes = [
      { position: { x: 100, y: 200 } },
      { position: { ...DEFAULT_AGENT_NODE_POSITION } },
    ];
    expect(hasUnpositionedNodes(nodes, DEFAULT_AGENT_NODE_POSITION)).toBe(true);
  });

  it('returns false on a graph with all nodes at distinct, non-sentinel positions', () => {
    const nodes = [
      { position: { x: 10, y: 20 } },
      { position: { x: 30, y: 40 } },
    ];
    expect(hasUnpositionedNodes(nodes, DEFAULT_AGENT_NODE_POSITION)).toBe(false);
  });

  it('returns false on an empty array', () => {
    expect(hasUnpositionedNodes([], DEFAULT_AGENT_NODE_POSITION)).toBe(false);
  });

  it('treats a node with a missing/undefined position as unpositioned (no crash)', () => {
    const nodes = [
      { position: { x: 10, y: 20 } },
      {} as { position?: { x: number; y: number } },
    ];
    expect(() => hasUnpositionedNodes(nodes, DEFAULT_AGENT_NODE_POSITION)).not.toThrow();
    expect(hasUnpositionedNodes(nodes, DEFAULT_AGENT_NODE_POSITION)).toBe(true);
  });

  it('treats a node with a null position as unpositioned', () => {
    const nodes = [{ position: null }];
    expect(hasUnpositionedNodes(nodes, DEFAULT_AGENT_NODE_POSITION)).toBe(true);
  });
});
