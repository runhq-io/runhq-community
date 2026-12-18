// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { validateDefinition } from './validation';
import type { WorkflowDefinition } from '@runhq/server-protocol';

const validDef: WorkflowDefinition = {
  nodes: [
    { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo' } },
  ],
  edges: [{ id: 'e1', source: 't', target: 'a' }],
};

describe('validateDefinition', () => {
  it('accepts a valid graph', () => {
    expect(validateDefinition(validDef)).toEqual({ ok: true });
  });

  it('rejects an inescapable cycle (no exit edge from the SCC)', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
      ],
      edges: [
        { id: 'e1', source: 'a', target: 'b' },
        { id: 'e2', source: 'b', target: 'a' },
      ],
    };
    const r = validateDefinition(def);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/inescapable cycle/);
  });

  it('accepts a cycle that has an exit edge to an end node', () => {
    // Multi-edge non-router fan-out: terminal with two described outgoing edges.
    // The engine routes via EdgePicker at run time.
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger',  position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
        { id: 'end', type: 'end',    position: { x: 0, y: 0 }, data: {} },
      ],
      edges: [
        { id: 'e0', source: 't',  target: 'tm' },
        { id: 'e1', source: 'tm', target: 'tm',  data: { description: 'retry' } },
        { id: 'e2', source: 'tm', target: 'end', data: { description: 'done' } },
      ],
    };
    expect(validateDefinition(def)).toEqual({ ok: true });
  });

  it('rejects an end node with outgoing edges', () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'e', type: 'end',     position: { x: 0, y: 0 }, data: {} },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
      ],
      edges: [
        { id: 'e0', source: 't', target: 'e' },
        { id: 'e1', source: 'e', target: 'a' },
      ],
    };
    const r = validateDefinition(def);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/end node.*zero outgoing/);
  });

  it('rejects multi-edge non-router source when any edge lacks a description', () => {
    // Non-router fan-out is allowed when every edge has a description — the
    // engine routes via EdgePicker at run time. Missing the description is
    // what we reject (parity with server-side assertMultiEdgeDescriptions).
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
        { id: 'b', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
        { id: 'c', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
      ],
      edges: [
        { id: 'e1', source: 'a', target: 'b', data: { description: 'success path' } },
        { id: 'e2', source: 'a', target: 'c' }, // missing description
      ],
    };
    const r = validateDefinition(def);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/description is required/i);
  });

  it('accepts multi-edge non-router source when every edge has a description', () => {
    // The engine's EdgePicker (engine.ts pickNext) routes multi-edge
    // non-routers using these descriptions, so this shape must save and run.
    const def: WorkflowDefinition = {
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal',   position: { x: 0, y: 0 }, data: { command: 'echo' } },
        { id: 'b', type: 'terminal',   position: { x: 0, y: 0 }, data: { command: 'echo' } },
        { id: 'c', type: 'terminal',   position: { x: 0, y: 0 }, data: { command: 'echo' } },
      ],
      edges: [
        { id: 'e0', source: 't', target: 'a' },
        { id: 'e1', source: 'a', target: 'b', data: { description: 'success path' } },
        { id: 'e2', source: 'a', target: 'c', data: { description: 'failure path' } },
      ],
    };
    expect(validateDefinition(def)).toEqual({ ok: true });
  });

  it('rejects max-nodes exceeded', () => {
    const def: WorkflowDefinition = {
      nodes: Array.from({ length: 31 }, (_, i) => ({
        id: `n${i}`, type: 'terminal' as const, position: { x: 0, y: 0 }, data: { command: 'echo' },
      })),
      edges: [],
    };
    expect(validateDefinition(def).ok).toBe(false);
  });
});
