import { describe, it, expect } from 'vitest';
import { classifyPatch } from './patchClassifier.js';
import { pinDestructiveApprovalEnabled } from './destructiveApprovalPolicy.testenv.js';
import type { WorkflowPatch } from '@runhq/server-protocol';

const trivialNode = { id: 'n1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } } as any;
const trivialEdge = { id: 'e1', source: 'a', target: 'b' } as any;

describe('classifyPatch', () => {
  // This suite is about the gate semantics, so pin approval ON. Production
  // defaults to OFF (see destructiveApprovalPolicy.ts) — covered separately
  // in the "approval-disabled bypass" suite below.
  pinDestructiveApprovalEnabled();

  it('add_node is additive', () => {
    const p: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'add_node', node: trivialNode }] };
    expect(classifyPatch(p).destructive).toBe(false);
  });

  it('add_edge is additive', () => {
    const p: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'add_edge', edge: trivialEdge }] };
    expect(classifyPatch(p).destructive).toBe(false);
  });

  it('remove_node is destructive', () => {
    const p: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'remove_node', nodeId: 'n1' }] };
    expect(classifyPatch(p).destructive).toBe(true);
  });

  it('remove_edge is destructive', () => {
    const p: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'remove_edge', edgeId: 'e1' }] };
    expect(classifyPatch(p).destructive).toBe(true);
  });

  it('update_node with new key is additive', () => {
    const p: WorkflowPatch = {
      baseVersion: 1,
      ops: [{ kind: 'update_node', nodeId: 'n1', dataPatch: { newField: 'value' } }],
    };
    expect(classifyPatch(p).destructive).toBe(false);
  });

  it('update_node setting key to undefined is destructive', () => {
    const p: WorkflowPatch = {
      baseVersion: 1,
      ops: [{ kind: 'update_node', nodeId: 'n1', dataPatch: { existingKey: undefined } }],
    };
    expect(classifyPatch(p).destructive).toBe(true);
  });

  it('mixed patch with one destructive op is destructive overall', () => {
    const p: WorkflowPatch = {
      baseVersion: 1,
      ops: [
        { kind: 'add_node', node: trivialNode },
        { kind: 'remove_node', nodeId: 'n2' },
      ],
    };
    expect(classifyPatch(p).destructive).toBe(true);
    expect(classifyPatch(p).perOp).toEqual(['additive', 'destructive']);
  });

  it('summary is human-readable', () => {
    const p: WorkflowPatch = {
      baseVersion: 1,
      ops: [
        { kind: 'add_node', node: { ...trivialNode, id: 'http_1', type: 'http' } },
        { kind: 'remove_node', nodeId: 'old_node' },
      ],
    };
    const c = classifyPatch(p);
    expect(c.summary).toContain('add_node http_1');
    expect(c.summary).toContain('remove_node old_node');
  });
});

describe('classifyPatch — approval-disabled bypass (production default)', () => {
  // No pin: exercises the real production default (approval OFF), where the
  // operator tools must treat every patch as non-destructive so the agent
  // can remove/replace without an approval card.
  it('a remove_node patch is reported non-destructive when approval is disabled', () => {
    const p: WorkflowPatch = { baseVersion: 1, ops: [{ kind: 'remove_node', nodeId: 'n1' }] };
    const c = classifyPatch(p);
    expect(c.destructive).toBe(false);
    // Per-op verdicts stay truthful for summary/telemetry.
    expect(c.perOp).toEqual(['destructive']);
  });
});
