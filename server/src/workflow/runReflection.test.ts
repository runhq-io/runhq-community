import { describe, it, expect } from 'vitest';
import { buildReflectionMessage } from './runReflection.js';

describe('buildReflectionMessage', () => {
  it('produces a STALL-prefixed message with stall duration + node id', () => {
    const m = buildReflectionMessage({
      kind: 'stall',
      stallSeconds: 75,
      currentNodeId: 'chat_xyz',
    });
    expect(m).toMatch(/^\[REFLECTION:STALL\]/);
    expect(m).toMatch(/75 seconds/);
    expect(m).toMatch(/chat_xyz/);
  });

  it('includes the last tool result when provided in a stall', () => {
    const m = buildReflectionMessage({
      kind: 'stall',
      stallSeconds: 60,
      currentNodeId: 'n1',
      lastToolResult: 'partial output here',
    });
    expect(m).toMatch(/partial output here/);
  });

  it('produces a TOOL_FAILURE message with tool name, error, count', () => {
    const m = buildReflectionMessage({
      kind: 'tool-failure',
      failingTool: 'http_request',
      error: 'getaddrinfo ENOTFOUND blog.example.com',
      currentNodeId: 'wnode_post',
      consecutiveFailures: 3,
    });
    expect(m).toMatch(/^\[REFLECTION:TOOL_FAILURE\]/);
    expect(m).toMatch(/http_request/);
    expect(m).toMatch(/ENOTFOUND/);
    expect(m).toMatch(/3 consecutive/);
  });

  it('always includes the four action options (modify_workflow, route, ask_user, continue)', () => {
    const m = buildReflectionMessage({ kind: 'stall', stallSeconds: 60, currentNodeId: 'x' });
    expect(m).toMatch(/modify_workflow/);
    expect(m).toMatch(/route/);
    expect(m).toMatch(/ask_user/);
    expect(m).toMatch(/continue/);
  });

  it('truncates very long error strings', () => {
    const longErr = 'x'.repeat(2000);
    const m = buildReflectionMessage({
      kind: 'tool-failure', failingTool: 't', error: longErr,
      currentNodeId: 'n', consecutiveFailures: 5,
    });
    // The message should not embed the full 2000-char error verbatim.
    expect(m.length).toBeLessThan(1500);
  });
});
