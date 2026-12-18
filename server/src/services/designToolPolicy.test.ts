import { describe, it, expect } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import {
  designToolPolicyForJob,
  buildFirstClarificationLayer,
  CHAT_TOOL_POLICY,
} from './AgentConversationService.js';

/**
 * Per-turn ask-XOR-build policy.
 *
 * `ask_user` is now ALWAYS included in the job-scoped design tool policy,
 * regardless of whether the seed is built or not. The per-turn ask-vs-build
 * decision lives in the templateEditorAgent prompt and is structurally
 * enforced in ServerToolExecutor (modify_workflow rejects if ask_user is
 * in-flight in the same tool batch). Tool removal was the old build-first
 * approach and has been retired.
 */
describe('designToolPolicyForJob', () => {
  const unbuiltSeed: WorkflowDefinition = {
    nodes: [
      { id: 't1', type: 'trigger', data: { kind: 'job-started' } },
      { id: 'e1', type: 'end', data: {} },
    ],
    edges: [{ id: 'x', source: 't1', target: 'e1' }],
  } as unknown as WorkflowDefinition;

  const emptyDef: WorkflowDefinition = {
    nodes: [],
    edges: [],
  } as unknown as WorkflowDefinition;

  const builtDef: WorkflowDefinition = {
    nodes: [
      { id: 't1', type: 'trigger', data: { kind: 'job-started' } },
      { id: 'c1', type: 'chat', data: {} },
      { id: 'e1', type: 'end', data: {} },
    ],
    edges: [
      { id: 'a', source: 't1', target: 'c1' },
      { id: 'b', source: 'c1', target: 'e1' },
    ],
  } as unknown as WorkflowDefinition;

  it('always includes ask_user — even for an unbuilt seed', () => {
    const policy = designToolPolicyForJob(unbuiltSeed);
    expect(policy.include).toContain('ask_user');
    expect(policy.include).toContain('modify_workflow');
    expect(policy.include).toContain('inspect_workflow');
    expect(policy.include).toContain('run_workflow');
  });

  it('always includes ask_user when there is no def yet (null)', () => {
    const policy = designToolPolicyForJob(null);
    expect(policy.include).toContain('ask_user');
    expect(policy.include).toContain('modify_workflow');
  });

  it('always includes ask_user for an empty (zero-node) def', () => {
    const policy = designToolPolicyForJob(emptyDef);
    expect(policy.include).toContain('ask_user');
    expect(policy.include).toContain('modify_workflow');
  });

  it('returns the full CHAT_TOOL_POLICY regardless of def state (unbuilt or built)', () => {
    for (const def of [null, emptyDef, unbuiltSeed, builtDef]) {
      const policy = designToolPolicyForJob(def);
      expect(policy.include.slice().sort()).toEqual(CHAT_TOOL_POLICY.include.slice().sort());
    }
  });
});

/**
 * buildFirstClarificationLayer always returns undefined under the new policy.
 * The function is retained for import compatibility but is a no-op.
 */
describe('buildFirstClarificationLayer', () => {
  it('always returns undefined — clarification layer is no longer injected', () => {
    const policyWithout = { include: ['modify_workflow', 'inspect_workflow'] };
    const policyWith = { include: ['modify_workflow', 'inspect_workflow', 'ask_user'] };
    expect(buildFirstClarificationLayer(policyWithout)).toBeUndefined();
    expect(buildFirstClarificationLayer(policyWith)).toBeUndefined();
    expect(buildFirstClarificationLayer(policyWithout, null)).toBeUndefined();
    expect(buildFirstClarificationLayer(policyWith, null)).toBeUndefined();
  });
});
