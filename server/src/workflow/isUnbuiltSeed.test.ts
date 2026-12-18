import { describe, it, expect } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { isUnbuiltSeed } from './modifyWorkflow.js';
import { getTemplate } from './templates.js';

const trigger = { id: 't', type: 'trigger' as const, position: { x: 0, y: 0 }, data: { kind: 'job-started' as const } };
const end = { id: 'e', type: 'end' as const, position: { x: 100, y: 0 }, data: {} };
const chat = { id: 'c', type: 'chat' as const, position: { x: 50, y: 0 }, data: { instructions: 'do' } };
const terminal = { id: 'x', type: 'terminal' as const, position: { x: 50, y: 0 }, data: { command: 'ls' } };

describe('isUnbuiltSeed', () => {
  it('empty nodes array ⇒ true', () => {
    expect(isUnbuiltSeed({ nodes: [], edges: [] })).toBe(true);
  });

  it('trigger-only (planner-free general seed) ⇒ true', () => {
    expect(isUnbuiltSeed({ nodes: [trigger], edges: [] })).toBe(true);
  });

  it('trigger + end (no work node) ⇒ true', () => {
    expect(isUnbuiltSeed({ nodes: [trigger, end], edges: [{ id: 'ed', source: 't', target: 'e' }] })).toBe(true);
  });

  it('trigger → chat (a designed work node) ⇒ false', () => {
    expect(isUnbuiltSeed({ nodes: [trigger, chat], edges: [{ id: 'ed', source: 't', target: 'c' }] })).toBe(false);
  });

  it('trigger → terminal (claude-code/codex template) ⇒ false', () => {
    expect(isUnbuiltSeed({ nodes: [trigger, terminal], edges: [{ id: 'ed', source: 't', target: 'x' }] })).toBe(false);
  });

  it('real general template graph ⇒ true', () => {
    expect(isUnbuiltSeed(getTemplate('general').graph as WorkflowDefinition)).toBe(true);
  });

  it('real claude-code template graph ⇒ false', () => {
    expect(isUnbuiltSeed(getTemplate('claude-code').graph as WorkflowDefinition)).toBe(false);
  });

  it('real codex template graph ⇒ false', () => {
    expect(isUnbuiltSeed(getTemplate('codex').graph as WorkflowDefinition)).toBe(false);
  });
});
