import { describe, it, expect } from 'vitest';
import { modifyOpSchema, modifyWorkflowInputSchema, modifyWorkflowOutputSchema } from './modifyWorkflow.js';

describe('modifyOpSchema', () => {
  it('parses add_node op with localRef', () => {
    const op = {
      kind: 'add_node',
      localRef: 'n1',
      node: { type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } },
    };
    expect(() => modifyOpSchema.parse(op)).not.toThrow();
  });

  it('parses add_edge with @ref source/target', () => {
    const op = {
      kind: 'add_edge',
      localRef: 'e1',
      edge: { source: '@n1', target: 'existing_node', data: { description: 'next' } },
    };
    expect(() => modifyOpSchema.parse(op)).not.toThrow();
  });

  it('parses update_node patch (subset of data fields)', () => {
    const op = { kind: 'update_node', nodeId: 'n1', patch: { instructions: 'new text' } };
    expect(() => modifyOpSchema.parse(op)).not.toThrow();
  });

  it('parses delete_node', () => {
    expect(() => modifyOpSchema.parse({ kind: 'delete_node', nodeId: 'n1' })).not.toThrow();
  });

  it('parses delete_edge', () => {
    expect(() => modifyOpSchema.parse({ kind: 'delete_edge', edgeId: 'e1' })).not.toThrow();
  });

  it('rejects unknown kind', () => {
    expect(() => modifyOpSchema.parse({ kind: 'cosmic_ray' })).toThrow();
  });
});

describe('modifyWorkflowInputSchema', () => {
  it('accepts a batch with ops + reason', () => {
    const input = {
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'cleanup',
    };
    expect(() => modifyWorkflowInputSchema.parse(input)).not.toThrow();
  });

  it('rejects empty ops array', () => {
    expect(() => modifyWorkflowInputSchema.parse({ ops: [], reason: 'x' })).toThrow();
  });

  it('accepts pendingApprovalToken on a re-submission', () => {
    expect(() => modifyWorkflowInputSchema.parse({
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'x',
      pendingApprovalToken: 'token_abc',
    })).not.toThrow();
  });

  it('rejects an unknown field (Zod strips confirmed so it never reaches downstream code)', () => {
    // The schema strips unknown fields by default. Verify the parsed shape
    // does NOT include `confirmed`, so any stale agent payload that ships it
    // does not silently survive into downstream code.
    const r = modifyWorkflowInputSchema.parse({
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'x',
      confirmed: true as any,
    });
    expect('confirmed' in r).toBe(false);
  });

  it('accepts thenTakeEdgeId as plain id or @ref', () => {
    expect(() => modifyWorkflowInputSchema.parse({
      ops: [{ kind: 'add_node', localRef: 'n1', node: { type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } } }],
      reason: 'x',
      thenTakeEdgeId: '@e1',
    })).not.toThrow();
  });
});
