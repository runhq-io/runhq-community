import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildProxyHeaders } from './claudeProxyHeaders.js';
import { configureCloudAttestation } from './cloudAttestation.js';

const PROXY_URL = 'https://api.runhq.test/api/claude/tools';

/**
 * Tests for the shared `/api/claude/tools` header helper.
 *
 * This helper is the single source of truth for request headers across
 * ClaudeApiService and every direct-fetch call site. The goal is:
 *   - X-Server-Id is always present (so the backend can always attribute
 *     a usage event to the originating workspace server).
 *   - Every optional context field maps to the correct X-* header.
 *   - Labels are URL-encoded and capped at 512 bytes.
 */
describe('buildProxyHeaders', () => {
  const prevServerId = process.env.SERVER_ID;
  const prevFlyId = process.env.FLY_MACHINE_ID;

  beforeEach(() => {
    process.env.SERVER_ID = 'ws_test_workspace';
    process.env.FLY_MACHINE_ID = 'fly-test-machine';
  });

  afterEach(() => {
    if (prevServerId === undefined) delete process.env.SERVER_ID;
    else process.env.SERVER_ID = prevServerId;
    if (prevFlyId === undefined) delete process.env.FLY_MACHINE_ID;
    else process.env.FLY_MACHINE_ID = prevFlyId;
  });

  it('always emits Content-Type and X-Server-Id', () => {
    const h = buildProxyHeaders(PROXY_URL, undefined);
    expect(h['Content-Type']).toBe('application/json');
    expect(h['X-Server-Id']).toBe('ws_test_workspace');
    expect(h['Authorization']).toBeUndefined();
  });

  it('emits Authorization when authToken is provided', () => {
    const h = buildProxyHeaders(PROXY_URL, 'jwt-abc');
    expect(h['Authorization']).toBe('Bearer jwt-abc');
  });

  it('SERVER_ID takes precedence over FLY_MACHINE_ID when both are set', () => {
    // Both are set by beforeEach; SERVER_ID must win.
    const h = buildProxyHeaders(PROXY_URL, undefined);
    expect(h['X-Server-Id']).toBe('ws_test_workspace');
  });

  it('falls back to FLY_MACHINE_ID when SERVER_ID is unset', () => {
    delete process.env.SERVER_ID;
    const h = buildProxyHeaders(PROXY_URL, 'jwt-abc');
    expect(h['X-Server-Id']).toBe('fly-test-machine');
  });

  it('falls back to "local" when both SERVER_ID and FLY_MACHINE_ID are unset', () => {
    delete process.env.SERVER_ID;
    delete process.env.FLY_MACHINE_ID;
    const h = buildProxyHeaders(PROXY_URL, 'jwt-abc');
    expect(h['X-Server-Id']).toBe('local');
  });

  it('maps every context field to the correct X-* header', () => {
    const h = buildProxyHeaders(PROXY_URL, 'jwt', {
      taskId: 't1',          taskLabel: 'Task 1',
      channelId: 'c1',       channelLabel: '#chan',
      agentId: 'a1',         agentLabel: 'Agent 1',
      conversationId: 'conv1',
      jobId: 'job-1',
    });
    expect(h['X-Task-Id']).toBe('t1');
    expect(h['X-Task-Label']).toBe('Task%201');
    expect(h['X-Channel-Id']).toBe('c1');
    expect(h['X-Channel-Label']).toBe('%23chan');
    expect(h['X-Agent-Id']).toBe('a1');
    expect(h['X-Agent-Label']).toBe('Agent%201');
    expect(h['X-Conversation-Id']).toBe('conv1');
    expect(h['X-Job-Id']).toBe('job-1');
  });

  it('omits headers for fields that are undefined', () => {
    const h = buildProxyHeaders(PROXY_URL, 'jwt', { agentId: 'a1' });
    expect(h['X-Agent-Id']).toBe('a1');
    expect(h['X-Task-Id']).toBeUndefined();
    expect(h['X-Task-Label']).toBeUndefined();
    expect(h['X-Channel-Id']).toBeUndefined();
    expect(h['X-Channel-Label']).toBeUndefined();
    expect(h['X-Agent-Label']).toBeUndefined();
    expect(h['X-Conversation-Id']).toBeUndefined();
    expect(h['X-Job-Id']).toBeUndefined();
  });

  it('emits X-Job-Id only when jobId is present in context', () => {
    // Present
    const withJob = buildProxyHeaders(PROXY_URL, 'jwt', { jobId: 'job-xyz' });
    expect(withJob['X-Job-Id']).toBe('job-xyz');

    // Absent — other fields don't implicitly set it
    const withoutJob = buildProxyHeaders(PROXY_URL, 'jwt', { taskId: 't1', agentId: 'a1' });
    expect(withoutJob['X-Job-Id']).toBeUndefined();
  });

  it('truncates labels to 512 bytes after URL encoding', () => {
    const h = buildProxyHeaders(PROXY_URL, undefined, { channelLabel: 'a'.repeat(1000) });
    expect(h['X-Channel-Label']).toBe('a'.repeat(512));
  });

  it('does not emit a header for an empty-string label (treated as absent)', () => {
    // Empty string is falsy — we omit rather than emit a blank label.
    const h = buildProxyHeaders(PROXY_URL, undefined, { agentId: 'a1', agentLabel: '' });
    expect(h['X-Agent-Id']).toBe('a1');
    expect(h['X-Agent-Label']).toBeUndefined();
  });

  describe('workspace attestation', () => {
    afterEach(() => configureCloudAttestation({ cloudApiUrl: null, serverToken: null }));

    it('attaches X-Server-Token to a user-token call to the BE', () => {
      configureCloudAttestation({ cloudApiUrl: 'https://api.runhq.test', serverToken: 'wst_secret' });
      const h = buildProxyHeaders(PROXY_URL, 'jwt');
      expect(h['X-Server-Token']).toBe('wst_secret');
    });

    it('never sends the server token to another origin', () => {
      configureCloudAttestation({ cloudApiUrl: 'https://api.runhq.test', serverToken: 'wst_secret' });
      expect(buildProxyHeaders('https://proxy.example.com/api/claude/tools', 'jwt')['X-Server-Token']).toBeUndefined();
      // Same host, different scheme/port is a different origin.
      expect(buildProxyHeaders('http://api.runhq.test/api/claude/tools', 'jwt')['X-Server-Token']).toBeUndefined();
      expect(buildProxyHeaders('https://api.runhq.test:8443/api/claude/tools', 'jwt')['X-Server-Token']).toBeUndefined();
    });

    it('attaches nothing without a user token or without configuration', () => {
      configureCloudAttestation({ cloudApiUrl: 'https://api.runhq.test', serverToken: 'wst_secret' });
      expect(buildProxyHeaders(PROXY_URL, undefined)['X-Server-Token']).toBeUndefined();
      configureCloudAttestation({ cloudApiUrl: null, serverToken: 'wst_secret' });
      expect(buildProxyHeaders(PROXY_URL, 'jwt')['X-Server-Token']).toBeUndefined();
    });
  });
});
