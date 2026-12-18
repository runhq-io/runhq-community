import { describe, it, expect, vi } from 'vitest';
import { Hono, type Context } from 'hono';
import type { AssistantToolDefinition } from '@runhq/server-protocol';
import type { EngineTurn, ToolOutcome } from '../../assistant/engines/AssistantEngine.js';
import { TurnRegistry, ASSISTANT_TURN_HEADER } from '../../assistant/mcp/TurnRegistry.js';
import { registerInternalAssistantTurnRoute, isLoopbackRequest } from './assistant-turn-tools.js';

const LIST_TASKS: AssistantToolDefinition = {
  name: 'list_tasks',
  description: 'List the project tasks.',
  label: 'Reading tasks',
  annotations: { readOnlyHint: true },
  input_schema: {
    type: 'object',
    properties: { limit: { type: 'number' } },
  },
};

function setup(opts: { isLoopback?: boolean | ((c: Context) => boolean) } = {}) {
  const call = vi.fn(async (_name: string, _input: Record<string, unknown>): Promise<ToolOutcome> => ({ ok: true, result: { items: [1, 2] } }));
  const turn: EngineTurn = {
    turnId: 'turn_1',
    system: 'sys',
    messages: [],
    tools: [LIST_TASKS],
    call,
    emit: () => {},
    attachments: [],
    sessionId: null,
    rememberSession: () => {},
    cwd: null,
    signal: new AbortController().signal,
  };
  const registry = new TurnRegistry();
  const { token } = registry.open(turn);
  const app = new Hono();
  const isLoopback = typeof opts.isLoopback === 'function' ? opts.isLoopback : () => (opts.isLoopback as boolean | undefined) ?? true;
  registerInternalAssistantTurnRoute(app, registry, { isLoopback });
  return { app, token, call, registry };
}

describe('internal assistant-turn routes', () => {
  it('GET tools without the turn header → 401', async () => {
    const { app } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools');
    expect(res.status).toBe(401);
  });

  it('GET tools with a wrong token → 401', async () => {
    const { app } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools', {
      headers: { [ASSISTANT_TURN_HEADER]: 'f'.repeat(64) },
    });
    expect(res.status).toBe(401);
  });

  it('GET tools for an unknown turn → 401 (never 404: existence is not leaked)', async () => {
    const { app, token } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_other/tools', {
      headers: { [ASSISTANT_TURN_HEADER]: token },
    });
    expect(res.status).toBe(401);
  });

  it('GET tools with the right token → 200 and the MCP-shaped tool list', async () => {
    const { app, token } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools', {
      headers: { [ASSISTANT_TURN_HEADER]: token },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0]).toEqual({
      name: 'list_tasks',
      description: 'List the project tasks.',
      inputSchema: LIST_TASKS.input_schema,
      annotations: { readOnlyHint: true },
    });
  });

  it('POST tools/:name runs turn.call with the input and returns { ok, result }', async () => {
    const { app, token, call } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools/list_tasks', {
      method: 'POST',
      headers: { [ASSISTANT_TURN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { limit: 2 } }),
    });
    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith('list_tasks', { limit: 2 });
    await expect(res.json()).resolves.toEqual({ ok: true, result: { items: [1, 2] } });
  });

  it('POST tools/:name with no input runs the tool with {}', async () => {
    const { app, token, call } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools/list_tasks', {
      method: 'POST',
      headers: { [ASSISTANT_TURN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(call).toHaveBeenCalledWith('list_tasks', {});
  });

  it('POST tools/:name returns 200 with ok:false when the tool fails — the CLI decides', async () => {
    const { app, token, call } = setup();
    call.mockResolvedValueOnce({ ok: false, result: { error: 'permission_denied' } });
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools/list_tasks', {
      method: 'POST',
      headers: { [ASSISTANT_TURN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: false, result: { error: 'permission_denied' } });
  });

  it('POST tools/:name with a malformed body → 400 and no call', async () => {
    const { app, token, call } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools/list_tasks', {
      method: 'POST',
      headers: { [ASSISTANT_TURN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'not-an-object' }),
    });
    expect(res.status).toBe(400);
    expect(call).not.toHaveBeenCalled();
  });

  it('POST tools/:name without the header → 401 and no call', async () => {
    const { app, call } = setup();
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools/list_tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    });
    expect(res.status).toBe(401);
    expect(call).not.toHaveBeenCalled();
  });

  it('non-loopback caller → 403 even with a valid token', async () => {
    const { app, token, call } = setup({ isLoopback: false });
    const get = await app.request('/api/internal/assistant-turns/turn_1/tools', {
      headers: { [ASSISTANT_TURN_HEADER]: token },
    });
    expect(get.status).toBe(403);
    const post = await app.request('/api/internal/assistant-turns/turn_1/tools/list_tasks', {
      method: 'POST',
      headers: { [ASSISTANT_TURN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    });
    expect(post.status).toBe(403);
    expect(call).not.toHaveBeenCalled();
  });

  it('after the turn closes the token stops working → 401', async () => {
    const { app, token, registry } = setup();
    registry.close('turn_1');
    const res = await app.request('/api/internal/assistant-turns/turn_1/tools', {
      headers: { [ASSISTANT_TURN_HEADER]: token },
    });
    expect(res.status).toBe(401);
  });

  describe('default loopback check (Node socket bindings)', () => {
    const bindings = (remoteAddress: string | undefined) => ({ incoming: { socket: { remoteAddress } } });

    it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('accepts %s', async (address) => {
      const { app, token } = setup({ isLoopback: isLoopbackRequest });
      const res = await app.request(
        '/api/internal/assistant-turns/turn_1/tools',
        { headers: { [ASSISTANT_TURN_HEADER]: token } },
        bindings(address),
      );
      expect(res.status).toBe(200);
    });

    it('refuses an off-machine address', async () => {
      const { app, token } = setup({ isLoopback: isLoopbackRequest });
      const res = await app.request(
        '/api/internal/assistant-turns/turn_1/tools',
        { headers: { [ASSISTANT_TURN_HEADER]: token } },
        bindings('10.0.0.7'),
      );
      expect(res.status).toBe(403);
    });

    it('fails closed when the app was invoked without Node bindings', async () => {
      const { app, token } = setup({ isLoopback: isLoopbackRequest });
      const res = await app.request('/api/internal/assistant-turns/turn_1/tools', {
        headers: { [ASSISTANT_TURN_HEADER]: token },
      });
      expect(res.status).toBe(403);
    });
  });
});
