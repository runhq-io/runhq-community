import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ClaudeApiService } from './ClaudeApiService.js';

/**
 * Tests that ClaudeApiService.callWithTools sends the correct HTTP headers
 * to /api/claude/tools: a mandatory X-Server-Id and optional context headers.
 */
describe('ClaudeApiService.callWithTools headers', () => {
  const prevFetch = (globalThis as any).fetch;
  const prevServerId = process.env.SERVER_ID;
  const prevFlyId = process.env.FLY_MACHINE_ID;

  beforeEach(() => {
    process.env.SERVER_ID = 'ws_test_workspace';
    process.env.FLY_MACHINE_ID = 'fly-test-machine';
  });

  afterEach(() => {
    (globalThis as any).fetch = prevFetch;
    if (prevServerId === undefined) delete process.env.SERVER_ID;
    else process.env.SERVER_ID = prevServerId;
    if (prevFlyId === undefined) delete process.env.FLY_MACHINE_ID;
    else process.env.FLY_MACHINE_ID = prevFlyId;
  });

  function makeFetchMock() {
    return vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        content: [],
        stop_reason: 'end_turn',
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    });
  }

  const minimalParams = {
    system: 'test system',
    messages: [{ role: 'user' as const, content: 'hi' }],
    tools: [] as any,
    maxTokens: 100,
  };

  it('sends X-Server-Id on every call using SERVER_ID (ws_...)', async () => {
    const fetchMock = makeFetchMock();
    (globalThis as any).fetch = fetchMock;

    const svc = new ClaudeApiService('http://be.test', 'fake-jwt');

    await svc.callWithTools(minimalParams);

    expect(fetchMock).toHaveBeenCalledOnce();
    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['X-Server-Id']).toBe('ws_test_workspace');
  });

  it('SERVER_ID takes precedence over FLY_MACHINE_ID when both are set', async () => {
    // Both are set by beforeEach; SERVER_ID must win.
    const fetchMock = makeFetchMock();
    (globalThis as any).fetch = fetchMock;

    const svc = new ClaudeApiService('http://be.test', 'fake-jwt');
    await svc.callWithTools(minimalParams);

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['X-Server-Id']).toBe('ws_test_workspace');
  });

  it('falls back to FLY_MACHINE_ID for X-Server-Id when SERVER_ID is unset', async () => {
    delete process.env.SERVER_ID;

    const fetchMock = makeFetchMock();
    (globalThis as any).fetch = fetchMock;

    const svc = new ClaudeApiService('http://be.test', 'fake-jwt');

    await svc.callWithTools(minimalParams);

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['X-Server-Id']).toBe('fly-test-machine');
  });

  it('falls back to "local" for X-Server-Id when both SERVER_ID and FLY_MACHINE_ID are unset', async () => {
    delete process.env.SERVER_ID;
    delete process.env.FLY_MACHINE_ID;

    const fetchMock = makeFetchMock();
    (globalThis as any).fetch = fetchMock;

    const svc = new ClaudeApiService('http://be.test', 'fake-jwt');

    await svc.callWithTools(minimalParams);

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['X-Server-Id']).toBe('local');
  });

  it('sends context headers when provided', async () => {
    const fetchMock = makeFetchMock();
    (globalThis as any).fetch = fetchMock;

    const svc = new ClaudeApiService('http://be.test', 'fake-jwt');

    await svc.callWithTools(minimalParams, {
      taskId: 'task-1',
      taskLabel: 'Fix / login',
      agentId: 'agent-1',
      agentLabel: 'Bot',
      jobId: 'job-1',
    });

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['X-Task-Id']).toBe('task-1');
    expect(headers['X-Task-Label']).toBe('Fix%20%2F%20login');  // URL-encoded
    expect(headers['X-Agent-Id']).toBe('agent-1');
    expect(headers['X-Agent-Label']).toBe('Bot');
    expect(headers['X-Job-Id']).toBe('job-1');
    // Fields not provided must be absent
    expect(headers['X-Channel-Id']).toBeUndefined();
    expect(headers['X-Channel-Label']).toBeUndefined();
    expect(headers['X-Conversation-Id']).toBeUndefined();
  });

  it('omits all context headers when context is not provided', async () => {
    const fetchMock = makeFetchMock();
    (globalThis as any).fetch = fetchMock;

    const svc = new ClaudeApiService('http://be.test', 'fake-jwt');

    await svc.callWithTools(minimalParams);

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['X-Task-Id']).toBeUndefined();
    expect(headers['X-Task-Label']).toBeUndefined();
    expect(headers['X-Channel-Id']).toBeUndefined();
    expect(headers['X-Channel-Label']).toBeUndefined();
    expect(headers['X-Agent-Id']).toBeUndefined();
    expect(headers['X-Agent-Label']).toBeUndefined();
    expect(headers['X-Conversation-Id']).toBeUndefined();
    // X-Server-Id is always sent (uses SERVER_ID ws_... canonical identifier)
    expect(headers['X-Server-Id']).toBe('ws_test_workspace');
  });

  it('URL-encodes labels and truncates to 512 chars', async () => {
    const fetchMock = makeFetchMock();
    (globalThis as any).fetch = fetchMock;

    const svc = new ClaudeApiService('http://be.test', 'fake-jwt');

    const longLabel = 'a'.repeat(1000);

    await svc.callWithTools(minimalParams, {
      channelId: 'ch-1',
      channelLabel: longLabel,
    });

    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers['X-Channel-Id']).toBe('ch-1');
    // 'a' URL-encodes to 'a' — still gets truncated at 512
    expect(headers['X-Channel-Label']).toBe('a'.repeat(512));
  });
});
