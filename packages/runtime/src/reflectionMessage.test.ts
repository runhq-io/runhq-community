import { describe, it, expect } from 'vitest';
import { buildToolFailureReflection } from './reflectionMessage.js';
describe('buildToolFailureReflection', () => {
  it('formats with prefix, tool, error, count, actions', () => {
    const m = buildToolFailureReflection({ failingTool: 'http_request', error: 'ENOTFOUND x', currentNodeId: 'n1', consecutiveFailures: 3 });
    expect(m).toMatch(/^\[REFLECTION:TOOL_FAILURE\]/);
    expect(m).toMatch(/http_request/);
    expect(m).toMatch(/ENOTFOUND/);
    expect(m).toMatch(/3 consecutive/);
    expect(m).toMatch(/modify_workflow/);
    expect(m).toMatch(/ask_user/);
  });
  it('truncates long errors', () => {
    const m = buildToolFailureReflection({ failingTool: 't', error: 'x'.repeat(2000), currentNodeId: 'n', consecutiveFailures: 5 });
    expect(m.length).toBeLessThan(1200);
  });
});
