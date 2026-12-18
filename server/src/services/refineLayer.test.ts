import { describe, it, expect } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { buildRefineLayer } from './AgentConversationService.js';

const seed: WorkflowDefinition = { nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }], edges: [] } as any;
const built: WorkflowDefinition = { nodes: [
  { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
  { id: 'c', type: 'chat', position: { x: 1, y: 0 }, data: { instructions: 'gen' } },
  { id: 'e', type: 'end', position: { x: 2, y: 0 }, data: {} },
], edges: [] } as any;

/**
 * buildRefineLayer is retained for import compatibility but is
 * no longer chained in the clarificationPolicy wiring (the `?? buildRefineLayer(...)`
 * was removed). The new policy: NO automatic post-build ask_user; the agent
 * describes what it built and stops. The user requests changes on a later turn.
 *
 * The function's internal logic is unchanged (still returns undefined for
 * unbuilt seeds / missing ask_user, and a directive string for built graphs
 * with ask_user). These tests verify the logic hasn't regressed — even though
 * the call site is no longer active.
 */
describe('buildRefineLayer', () => {
  it('returns undefined while ask_user is ABSENT', () => {
    expect(buildRefineLayer({ include: ['modify_workflow', 'inspect_workflow'] }, seed)).toBeUndefined();
  });
  it('returns undefined when ask_user present but the def is still an unbuilt seed', () => {
    expect(buildRefineLayer({ include: ['modify_workflow', 'ask_user'] }, seed)).toBeUndefined();
  });
  it('returns a directive string when ask_user present AND the graph is built (function behavior unchanged)', () => {
    const layer = buildRefineLayer({ include: ['modify_workflow', 'inspect_workflow', 'ask_user'] }, built);
    expect(layer).toBeTruthy();
    expect(layer!).toMatch(/just built|already built/i);
    expect(layer!).toMatch(/ask_user/);
    expect(layer!.toLowerCase()).toMatch(/one|single/);
    expect(layer!.toLowerCase()).toMatch(/update_node/);
    expect(layer!.toLowerCase()).toMatch(/do not rebuild|never rebuild|in place/);
  });
});
