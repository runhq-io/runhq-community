import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ASSISTANT_TURN_HEADER } from './TurnRegistry.js';
import { createBridgeServer, readBridgeEnv, type BridgeEnv } from './stdioBridge.js';

const ENV: BridgeEnv = { url: 'http://127.0.0.1:3001', turnId: 'turn_1', token: 'a'.repeat(64) };

const TOOLS = [
  {
    name: 'list_tasks',
    description: 'List the project tasks.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
    annotations: { readOnlyHint: true },
  },
];

interface Seen { url: string; method: string; headers: Record<string, string>; body: unknown }

/** A fetch that records every request and answers from a per-path table. */
function fakeFetch(routes: Record<string, (seen: Seen) => { status?: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const entry: Seen = {
      url,
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    seen.push(entry);
    const path = new URL(url).pathname;
    const handler = routes[`${entry.method} ${path}`];
    if (!handler) return new Response('not found', { status: 404 });
    const out = handler(entry);
    return new Response(JSON.stringify(out.body), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, seen };
}

async function connect(env: BridgeEnv, fetchImpl: typeof fetch) {
  const server = createBridgeServer(env, fetchImpl);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, server };
}

describe('readBridgeEnv', () => {
  it('reads the three variables', () => {
    expect(
      readBridgeEnv({
        RUNHQ_ASSISTANT_URL: 'http://127.0.0.1:3001',
        RUNHQ_ASSISTANT_TURN: 'turn_1',
        RUNHQ_ASSISTANT_TOKEN: 'tok',
      }),
    ).toEqual({ url: 'http://127.0.0.1:3001', turnId: 'turn_1', token: 'tok' });
  });

  it('throws naming the missing variable', () => {
    expect(() => readBridgeEnv({})).toThrow(/RUNHQ_ASSISTANT_URL/);
    expect(() =>
      readBridgeEnv({ RUNHQ_ASSISTANT_URL: 'http://127.0.0.1:3001', RUNHQ_ASSISTANT_TURN: 'turn_1' }),
    ).toThrow(/RUNHQ_ASSISTANT_TOKEN/);
  });
});

describe('createBridgeServer', () => {
  it('listTools fetches the turn tool list with the turn header and maps it 1:1', async () => {
    const { fetchImpl, seen } = fakeFetch({
      'GET /api/internal/assistant-turns/turn_1/tools': () => ({ body: { tools: TOOLS } }),
    });
    const { client } = await connect(ENV, fetchImpl);
    const listed = await client.listTools();
    expect(listed.tools).toEqual(TOOLS);
    expect(seen).toHaveLength(1);
    expect(seen[0].headers[ASSISTANT_TURN_HEADER]).toBe(ENV.token);
    await client.close();
  });

  it('callTool posts { input } and returns the JSON result as text content', async () => {
    const result = { items: [{ id: 't1' }] };
    const { fetchImpl, seen } = fakeFetch({
      'POST /api/internal/assistant-turns/turn_1/tools/list_tasks': () => ({ body: { ok: true, result } }),
    });
    const { client } = await connect(ENV, fetchImpl);
    const out = await client.callTool({ name: 'list_tasks', arguments: { limit: 2 } });
    expect(seen[0].method).toBe('POST');
    expect(seen[0].headers[ASSISTANT_TURN_HEADER]).toBe(ENV.token);
    expect(seen[0].body).toEqual({ input: { limit: 2 } });
    expect(out.isError).toBe(false);
    expect(out.content).toEqual([{ type: 'text', text: JSON.stringify(result) }]);
    await client.close();
  });

  it('callTool without arguments posts an empty input', async () => {
    const { fetchImpl, seen } = fakeFetch({
      'POST /api/internal/assistant-turns/turn_1/tools/list_tasks': () => ({ body: { ok: true, result: null } }),
    });
    const { client } = await connect(ENV, fetchImpl);
    await client.callTool({ name: 'list_tasks' });
    expect(seen[0].body).toEqual({ input: {} });
    await client.close();
  });

  it('callTool marks a failed tool with isError and keeps the result text', async () => {
    const result = { error: 'permission_denied' };
    const { fetchImpl } = fakeFetch({
      'POST /api/internal/assistant-turns/turn_1/tools/list_tasks': () => ({ body: { ok: false, result } }),
    });
    const { client } = await connect(ENV, fetchImpl);
    const out = await client.callTool({ name: 'list_tasks', arguments: {} });
    expect(out.isError).toBe(true);
    expect(out.content).toEqual([{ type: 'text', text: JSON.stringify(result) }]);
    await client.close();
  });

  it('a non-2xx from the workspace (the turn ended) surfaces as an error result, not a crash', async () => {
    const { fetchImpl } = fakeFetch({
      'POST /api/internal/assistant-turns/turn_1/tools/list_tasks': () => ({ status: 401, body: { error: 'unauthorized' } }),
    });
    const { client } = await connect(ENV, fetchImpl);
    const out = await client.callTool({ name: 'list_tasks', arguments: {} });
    expect(out.isError).toBe(true);
    expect(String((out.content as Array<{ text: string }>)[0].text)).toMatch(/401/);
    await client.close();
  });

  it('a base url with a trailing slash still produces a single-slash path', async () => {
    const { fetchImpl, seen } = fakeFetch({
      'GET /api/internal/assistant-turns/turn_1/tools': () => ({ body: { tools: [] } }),
    });
    const { client } = await connect({ ...ENV, url: 'http://127.0.0.1:3001/' }, fetchImpl);
    await client.listTools();
    expect(seen[0].url).toBe('http://127.0.0.1:3001/api/internal/assistant-turns/turn_1/tools');
    await client.close();
  });
});
