import { describe, it, expect } from 'vitest';
import { ToolLoopRunner } from './ToolLoopRunner.js';
import { resolveMonitorAuthToken } from './monitorAuth.js';

// These tests drive the REAL ToolLoopRunner auth-token machinery (no mock):
// the constructor only stashes deps, and getLatestAuthToken / the authTokens
// map use none of them, so an empty deps object exercises the real method
// bodies — the exact code that runs in production.
function makeRunner(): ToolLoopRunner {
  return new ToolLoopRunner({} as never);
}

describe('getLatestAuthToken — the production failure state', () => {
  it('returns undefined when an agent ran without a user bearer token (empty string stored)', () => {
    const runner = makeRunner();
    // This is exactly what ToolLoopRunner.run() does for a system/workflow
    // job: `this.authTokens.set(agentId, authToken || '')`.
    runner.setExternalAuthToken('agent-1', '');
    expect(runner.getLatestAuthToken()).toBeUndefined();
  });

  it('returns the user token when one was actually captured', () => {
    const runner = makeRunner();
    runner.setExternalAuthToken('agent-1', 'user-bearer-abc');
    expect(runner.getLatestAuthToken()).toBe('user-bearer-abc');
  });
});

describe('resolveMonitorAuthToken — server-internal fallback', () => {
  it('falls back to the workspace SERVER_TOKEN when no user bearer exists (the screenshot bug)', () => {
    const runner = makeRunner();
    runner.setExternalAuthToken('agent-1', ''); // system/workflow job
    const resolved = resolveMonitorAuthToken(runner.getLatestAuthToken(), 'srv-token-xyz');
    expect(resolved).toBe('srv-token-xyz');
  });

  it('prefers a real user bearer over the server token when one is present', () => {
    const runner = makeRunner();
    runner.setExternalAuthToken('agent-1', 'user-bearer-abc');
    expect(resolveMonitorAuthToken(runner.getLatestAuthToken(), 'srv-token-xyz')).toBe('user-bearer-abc');
  });

  it('returns undefined only when neither a user bearer nor a server token exists (dev mode)', () => {
    expect(resolveMonitorAuthToken(undefined, null)).toBeUndefined();
    expect(resolveMonitorAuthToken(undefined, undefined)).toBeUndefined();
    expect(resolveMonitorAuthToken('', '')).toBeUndefined();
  });
});
