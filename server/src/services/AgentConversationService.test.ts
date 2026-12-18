import { describe, it, expect } from 'vitest';
import { CANVAS_TOOL_POLICY, CHAT_TOOL_POLICY } from './AgentConversationService.js';

describe('AgentConversationService tool policies', () => {
  it('canvas adapter: design + clarify only', () => {
    expect(CANVAS_TOOL_POLICY.include).toEqual(expect.arrayContaining(['modify_workflow', 'ask_user']));
    expect(CANVAS_TOOL_POLICY.include).not.toContain('run_workflow');
  });
  it('chat adapter: design + clarify + run', () => {
    expect(CHAT_TOOL_POLICY.include).toEqual(expect.arrayContaining(['modify_workflow', 'ask_user', 'run_workflow']));
  });
});

describe('inspect_workflow exposure', () => {
  it('canvas policy exposes inspect_workflow alongside modify_workflow', () => {
    expect(CANVAS_TOOL_POLICY.include).toContain('inspect_workflow');
  });
  it('chat policy exposes inspect_workflow alongside modify_workflow', () => {
    expect(CHAT_TOOL_POLICY.include).toContain('inspect_workflow');
  });
});
