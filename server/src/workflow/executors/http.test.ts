import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HttpNodeExecutor } from './http.js';
import type { WorkflowEvent, WorkflowNode } from '@runhq/server-protocol';
import type { SsrfOptions } from '../security/ssrf.js';

const httpNode = (data: any): Extract<WorkflowNode, { type: 'http' }> => ({
  id: 'h', type: 'http', position: { x: 0, y: 0 }, data,
});

const baseCtx = (ctx: Record<string, unknown> = {}) => ({
  runId: 'r', jobId: 'j', agentId: 'a', ctx,
  signal: new AbortController().signal,
  emit: () => {},
  emitEvent: (_e: WorkflowEvent) => {},
  getOutgoingEdges: () => [],
});

/**
 * A fake DNS lookup that resolves any hostname to a public IP (203.0.113.8, RFC 5737).
 * Injected into the executor to avoid real DNS in unit tests.
 */
const publicLookup: SsrfOptions['lookupFn'] = async (_host, _opts) =>
  [{ address: '203.0.113.8', family: 4 }] as any;

/**
 * A fake DNS lookup that resolves a specific hostname to a private IP.
 */
function privateLookupFor(targetHost: string): SsrfOptions['lookupFn'] {
  return async (host, _opts) => {
    if (host === targetHost) return [{ address: '10.0.0.5', family: 4 }] as any;
    return [{ address: '203.0.113.8', family: 4 }] as any;
  };
}

describe('HttpNodeExecutor', () => {
  // Use the public fake lookup by default to avoid real DNS in tests.
  const exec = new HttpNodeExecutor({ lookupFn: publicLookup });
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('GETs a public URL with templated header', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('{"ok":1}', {
      status: 200, headers: { 'content-type': 'application/json' },
    })) as any;

    const node = httpNode({
      method: 'GET', url: 'https://api.example.com/x',
      headers: { Authorization: 'Bearer {{auth.token}}' },
    });
    const out = await exec.execute(node, baseCtx({ auth: { token: 'abc' } }));

    expect(out).toEqual({
      status: 200,
      headers: expect.objectContaining({ 'content-type': 'application/json' }),
      body: { ok: 1 },
    });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://api.example.com/x',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer abc' }),
      }),
    );
  });

  it('returns raw text when content-type is not JSON', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('plain text', {
      status: 200, headers: { 'content-type': 'text/plain' },
    })) as any;

    const out = await exec.execute(httpNode({ method: 'GET', url: 'https://api.example.com/x' }), baseCtx());
    expect((out as any).body).toBe('plain text');
  });

  it('rejects private host pre-fetch', async () => {
    globalThis.fetch = vi.fn();
    await expect(exec.execute(httpNode({ method: 'GET', url: 'http://10.0.0.5/x' }), baseCtx()))
      .rejects.toThrow(/ssrf/i);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects template-resolved private host', async () => {
    globalThis.fetch = vi.fn();
    const node = httpNode({ method: 'GET', url: '{{target}}' });
    await expect(exec.execute(node, baseCtx({ target: 'http://169.254.169.254/' })))
      .rejects.toThrow(/ssrf/i);
  });

  it('rejects hostname that resolves to private IP via DNS', async () => {
    globalThis.fetch = vi.fn();
    const execDns = new HttpNodeExecutor({ lookupFn: privateLookupFor('evil.example.com') });
    await expect(
      execDns.execute(httpNode({ method: 'GET', url: 'https://evil.example.com/x' }), baseCtx())
    ).rejects.toThrow(/ssrf.*private/i);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('re-validates redirect target — rejects redirect to private', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: 'http://10.0.0.5/x' } }));

    await expect(exec.execute(httpNode({ method: 'GET', url: 'https://example.com/start' }), baseCtx()))
      .rejects.toThrow(/ssrf/i);
  });

  it('follows redirect to another public host', async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: 'https://other.example.com/y' } }))
      .mockResolvedValueOnce(new Response('done', { status: 200, headers: { 'content-type': 'text/plain' } }));

    const out = await exec.execute(httpNode({ method: 'GET', url: 'https://example.com/start' }), baseCtx());
    expect((out as any).status).toBe(200);
    expect((out as any).body).toBe('done');
  });

  it('caps redirects at 3 hops', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('', { status: 302, headers: { location: 'https://example.com/loop' } }),
    ) as any;

    // After max hops we just stop redirecting and return the last 302 response.
    const out = await exec.execute(httpNode({ method: 'GET', url: 'https://example.com/start' }), baseCtx());
    expect((out as any).status).toBe(302);
  });

  it('passes JSON body and sets content-type when body is an object', async () => {
    const seen: any[] = [];
    globalThis.fetch = vi.fn(async (...args) => { seen.push(args); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); }) as any;

    const node = httpNode({ method: 'POST', url: 'https://api.example.com/x', body: { a: 1 } });
    await exec.execute(node, baseCtx());
    const init = seen[0][1];
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"a":1}');
    expect(init.headers['content-type']).toBe('application/json');
  });

  it('passes string body verbatim and does NOT override content-type', async () => {
    const seen: any[] = [];
    globalThis.fetch = vi.fn(async (...args) => { seen.push(args); return new Response('{}', { status: 200, headers: {} }); }) as any;

    const node = httpNode({ method: 'POST', url: 'https://api.example.com/x', body: 'raw=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    await exec.execute(node, baseCtx());
    const init = seen[0][1];
    expect(init.body).toBe('raw=1');
    expect(init.headers['content-type']).toBe('application/x-www-form-urlencoded');
  });

  it('templates body values in JSON shape', async () => {
    const seen: any[] = [];
    globalThis.fetch = vi.fn(async (...args) => { seen.push(args); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); }) as any;

    const node = httpNode({ method: 'POST', url: 'https://api.example.com/x', body: { msg: '{{n1}}', n: 42 } });
    await exec.execute(node, baseCtx({ n1: 'hello' }));
    expect(JSON.parse(seen[0][1].body)).toEqual({ msg: 'hello', n: 42 });
  });

  it('rejects non-http schemes', async () => {
    await expect(exec.execute(httpNode({ method: 'GET', url: 'file:///etc/passwd' }), baseCtx()))
      .rejects.toThrow(/scheme/i);
  });

  // --- P1-5: Cross-origin redirect header stripping ---

  it('strips Authorization on cross-origin redirect', async () => {
    const calls: any[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
      if (calls.length === 1) {
        return new Response('', { status: 302, headers: { location: 'https://attacker.example.com/x' } });
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as any;

    const node = httpNode({ method: 'GET', url: 'https://api.example.com/x', headers: { Authorization: 'Bearer secret' } });
    await exec.execute(node, baseCtx());

    expect(calls[0].headers.Authorization).toBe('Bearer secret');
    // After cross-origin redirect, Authorization must NOT be present.
    expect(calls[1].headers.Authorization).toBeUndefined();
  });

  it('preserves Authorization on same-origin redirect', async () => {
    const calls: any[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
      if (calls.length === 1) {
        return new Response('', { status: 302, headers: { location: 'https://api.example.com/y' } });
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as any;

    const node = httpNode({ method: 'GET', url: 'https://api.example.com/x', headers: { Authorization: 'Bearer secret' } });
    await exec.execute(node, baseCtx());

    // Same origin — Authorization must be preserved.
    expect(calls[1].headers.Authorization).toBe('Bearer secret');
  });

  it('also strips Cookie and x-api-key on cross-origin redirect', async () => {
    const calls: any[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
      if (calls.length === 1) {
        return new Response('', { status: 302, headers: { location: 'https://other.example.com/x' } });
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as any;

    const node = httpNode({
      method: 'GET', url: 'https://api.example.com/x',
      headers: { Cookie: 'session=abc', 'x-api-key': 'mysecretkey', 'x-custom': 'keep-me' },
    });
    await exec.execute(node, baseCtx());

    expect(calls[0].headers['Cookie']).toBe('session=abc');
    expect(calls[0].headers['x-api-key']).toBe('mysecretkey');
    // After cross-origin redirect, sensitive headers must be stripped.
    expect(calls[1].headers['Cookie']).toBeUndefined();
    expect(calls[1].headers['x-api-key']).toBeUndefined();
    // Non-sensitive custom header must survive.
    expect(calls[1].headers['x-custom']).toBe('keep-me');
  });

  // --- M1 Task 16: workflow.executor.stderr for non-2xx responses ---

  it('throws on a non-2xx by default AND emits the stderr event first', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('internal error', {
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'content-type': 'text/plain' },
      }),
    ) as any;

    const events: WorkflowEvent[] = [];
    const ctx = baseCtx();
    ctx.emitEvent = (e: WorkflowEvent) => events.push(e);

    // A 4xx/5xx must FAIL the node so the engine/RepairRunner can react.
    await expect(
      exec.execute(httpNode({ method: 'GET', url: 'https://api.example.com/x' }), ctx),
    ).rejects.toThrow(/HTTP 500/);

    // The observational stderr event is still emitted before the throw.
    const stderrs = events.filter(e => e.type === 'workflow.executor.stderr');
    expect(stderrs).toHaveLength(1);
    const ev = stderrs[0] as Extract<WorkflowEvent, { type: 'workflow.executor.stderr' }>;
    expect(ev.runId).toBe('r');
    expect(ev.nodeId).toBe('h');
    expect(ev.chunk).toContain('500');
    expect(ev.chunk).toContain('internal error');
  });

  it('throws on a 4xx by default — the Discord "empty message" 400 case', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('{"message":"Cannot send an empty message","code":50006}', {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'content-type': 'application/json' },
      }),
    ) as any;

    await expect(
      exec.execute(httpNode({ method: 'POST', url: 'https://discord.com/api/webhooks/x', body: {} }), baseCtx()),
    ).rejects.toThrow(/HTTP 400.*Cannot send an empty message/);
  });

  it('does NOT emit workflow.executor.stderr on 2xx', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
    ) as any;

    const events: WorkflowEvent[] = [];
    const ctx = baseCtx();
    ctx.emitEvent = (e: WorkflowEvent) => events.push(e);

    await exec.execute(httpNode({ method: 'GET', url: 'https://api.example.com/x' }), ctx);

    expect(events.filter(e => e.type === 'workflow.executor.stderr')).toHaveLength(0);
  });

  it('returns the parsed response (no throw) when failOnHttpError is false, body read once', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('{"err":"nope"}', {
        status: 422,
        statusText: 'Unprocessable Entity',
        headers: { 'content-type': 'application/json' },
      }),
    ) as any;

    const events: WorkflowEvent[] = [];
    const ctx = baseCtx();
    ctx.emitEvent = (e: WorkflowEvent) => events.push(e);

    // Opt-out: graphs that branch on status get the response back instead of a throw.
    const out = await exec.execute(
      httpNode({ method: 'GET', url: 'https://api.example.com/x', failOnHttpError: false }),
      ctx,
    );

    // Body must be parsed exactly once and reused for both the event chunk
    // and the executor's return value — re-consuming the response body
    // would throw "Body has already been read".
    expect((out as any).status).toBe(422);
    expect((out as any).body).toEqual({ err: 'nope' });
    const stderrs = events.filter(e => e.type === 'workflow.executor.stderr');
    expect(stderrs).toHaveLength(1);
    expect((stderrs[0] as any).chunk).toContain('422');
    expect((stderrs[0] as any).chunk).toContain('{"err":"nope"}');
  });

  // ---------------------------------------------------------------------------
  // Agentic mode — contract with AgentRun. Loop internals are tested in
  // src/agent/; here we only verify the executor configures AgentRun
  // correctly and translates results back.
  // ---------------------------------------------------------------------------

  describe('agentic mode', () => {
    const stubAgent = {
      id: 'agent-1', name: 'a', serverId: 'srv', systemPrompt: '', jobTitle: '', config: null,
    };

    function makeAgenticDeps(over: Record<string, unknown> = {}) {
      const calls: any[] = [];
      const runAgent = vi.fn(async (opts: any) => {
        calls.push(opts);
        return {
          result: Promise.resolve({
            finalText: 'ok',
            tokensConsumed: 100,
            toolCallCount: 1,
            failureCount: 0,
            takenEdgeId: 'eOk',
            chatPostedIncrementally: false,
          }),
          queueUserMessage: vi.fn(),
          abort: vi.fn(),
          on: vi.fn(() => () => {}),
        };
      });
      return {
        runAgent,
        resolveAgent: vi.fn(() => stubAgent),
        lookupFn: publicLookup,
        calls,
        ...over,
      } as any;
    }

    function makeAgenticExec(over: Record<string, unknown> = {}) {
      return {
        ...baseCtx(),
        runId: 'run-1',
        jobId: 'job-1',
        agentId: 'agent-1',
        emit: vi.fn(),
        emitEvent: vi.fn(),
        emitToolEvent: vi.fn(),
        getOutgoingEdges: vi.fn().mockReturnValue([
          { id: 'eOk', source: 'n1', target: 'n2', data: { description: 'success' } },
        ]),
        ...over,
      };
    }

    it('calls runAgent with workflow-node surface when instructions is set', async () => {
      const deps = makeAgenticDeps();
      const exec = new HttpNodeExecutor(deps);
      const result = await exec.execute(
        httpNode({ method: 'GET', url: 'https://api.example.com/foo', instructions: 'check it' }) as any,
        makeAgenticExec() as any,
      );
      expect(deps.runAgent).toHaveBeenCalledTimes(1);
      expect(deps.calls[0].surface).toBe('workflow-node');
      expect(result).toMatchObject({ takenEdgeId: 'eOk' });
    });

    it('exposes http_request as a node-scoped additionalTool', async () => {
      const deps = makeAgenticDeps();
      const exec = new HttpNodeExecutor(deps);
      await exec.execute(
        httpNode({ method: 'GET', url: 'https://api.example.com/foo', instructions: 'check' }) as any,
        makeAgenticExec() as any,
      );
      const tools = (deps.calls[0].additionalTools ?? []).map((t: any) => t.definition.name);
      expect(tools).toContain('http_request');
    });

    it('falls back to deterministic mode when runAgent is missing', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response('', { status: 200 }),
      ) as any;
      const exec = new HttpNodeExecutor({ lookupFn: publicLookup });
      const node = httpNode({ method: 'GET', url: 'https://api.example.com/foo', instructions: 'check' });
      await exec.execute(node as any, makeAgenticExec() as any);
      expect(globalThis.fetch).toHaveBeenCalled();
    });

    it('http_request tool description does not reference pre-configured auth (auth/credentials removed)', async () => {
      const deps = makeAgenticDeps();
      const exec = new HttpNodeExecutor(deps);
      await exec.execute(
        httpNode({ method: 'GET', url: 'https://api.example.com/foo', instructions: 'check' }) as any,
        makeAgenticExec() as any,
      );
      const httpTool = (deps.calls[0].additionalTools ?? [])
        .find((t: any) => t.definition.name === 'http_request');
      expect(httpTool.definition.description).not.toMatch(/pre-configured/i);
    });
  });

  // ---------------------------------------------------------------------------
  // Header handling (deterministic mode): node.data.auth / per-node credentials
  // were removed in Task 7. The agent supplies any Authorization header itself
  // (via headers + {{secret.NAME}} / {{ctx}} templating); the executor never
  // synthesizes auth headers.
  // ---------------------------------------------------------------------------

  describe('header handling (deterministic mode)', () => {
    let capturedInit: RequestInit | undefined;
    beforeEach(() => {
      capturedInit = undefined;
      globalThis.fetch = vi.fn(async (_url: any, init: any) => {
        capturedInit = init;
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as any;
    });

    it('agent-supplied Authorization header is passed through verbatim', async () => {
      await exec.execute(
        httpNode({
          method: 'GET',
          url: 'https://api.example.com/x',
          headers: { Authorization: 'kept' },
        }),
        baseCtx(),
      );
      expect((capturedInit?.headers as Record<string, string>).Authorization).toBe('kept');
    });

    it('no Authorization header is synthesized when none is supplied', async () => {
      await exec.execute(
        httpNode({
          method: 'GET',
          url: 'https://api.example.com/x',
          headers: { 'X-Foo': 'bar' },
        }),
        baseCtx(),
      );
      const hdrs = capturedInit?.headers as Record<string, string>;
      expect(hdrs.Authorization).toBeUndefined();
      expect(hdrs['X-Foo']).toBe('bar');
    });

    it('resolves {{secret.NAME}} in an agent-supplied Authorization header', async () => {
      await exec.execute(
        httpNode({
          method: 'GET',
          url: 'https://api.example.com/x',
          headers: { Authorization: 'Bearer {{secret.GH_TOKEN}}' },
        }),
        { ...baseCtx(), secrets: { GH_TOKEN: 'tok_abc' } } as any,
      );
      expect((capturedInit?.headers as Record<string, string>).Authorization).toBe('Bearer tok_abc');
    });
  });

  // ---------------------------------------------------------------------------
  // A4: ${VAR} secret substitution from WORKFLOW_SECRETS_ALLOWLIST.
  //
  // Agents emit `Authorization: Bearer ${OPENAI_API_KEY}` as a literal
  // placeholder. The http executor opportunistically substitutes ${NAME} from
  // process.env when NAME is in the server-side allowlist. Names NOT in the
  // allowlist are left literal — no silent leakage of arbitrary env state.
  // ---------------------------------------------------------------------------

  describe('${VAR} secret substitution', () => {
    let capturedInit: RequestInit | undefined;

    beforeEach(() => {
      capturedInit = undefined;
      globalThis.fetch = vi.fn(async (_url, init) => {
        capturedInit = init;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as any;
      process.env.OPENAI_API_KEY = 'sk-test';
      process.env.WP_API_TOKEN = 'wp-token';
    });

    afterEach(() => {
      delete process.env.OPENAI_API_KEY;
      delete process.env.WP_API_TOKEN;
    });

    it('substitutes ${VAR} in header values when VAR is in the allowlist', async () => {
      const execWithAllow = new HttpNodeExecutor({
        lookupFn: publicLookup,
        config: { workflowSecretsAllowlist: ['OPENAI_API_KEY'] } as any,
      });
      const node = httpNode({
        method: 'POST',
        url: 'https://api.example.com/x',
        headers: { Authorization: 'Bearer ${OPENAI_API_KEY}' },
      });
      await execWithAllow.execute(node, baseCtx());
      expect(globalThis.fetch).toHaveBeenCalled();
      expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-test');
    });

    it('leaves ${VAR} literal when VAR is NOT in the allowlist', async () => {
      const execWithAllow = new HttpNodeExecutor({
        lookupFn: publicLookup,
        config: { workflowSecretsAllowlist: ['OPENAI_API_KEY'] } as any,
      });
      const node = httpNode({
        method: 'POST',
        url: 'https://api.example.com/x',
        headers: { Authorization: 'Bearer ${WP_API_TOKEN}' },
      });
      await execWithAllow.execute(node, baseCtx());
      expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe('Bearer ${WP_API_TOKEN}');
    });

    it('leaves ${VAR} literal when no allowlist is configured (empty array)', async () => {
      const execNoAllow = new HttpNodeExecutor({ lookupFn: publicLookup });
      const node = httpNode({
        method: 'POST',
        url: 'https://api.example.com/x',
        headers: { Authorization: 'Bearer ${OPENAI_API_KEY}' },
      });
      await execNoAllow.execute(node, baseCtx());
      expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe('Bearer ${OPENAI_API_KEY}');
    });

    it('leaves ${VAR} literal when env var is unset, even if allowlisted', async () => {
      delete process.env.OPENAI_API_KEY;
      const execWithAllow = new HttpNodeExecutor({
        lookupFn: publicLookup,
        config: { workflowSecretsAllowlist: ['OPENAI_API_KEY'] } as any,
      });
      const node = httpNode({
        method: 'POST',
        url: 'https://api.example.com/x',
        headers: { Authorization: 'Bearer ${OPENAI_API_KEY}' },
      });
      await execWithAllow.execute(node, baseCtx());
      expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe('Bearer ${OPENAI_API_KEY}');
    });
  });

  // ---------------------------------------------------------------------------
  // Cross-origin redirect: the executor strips standard sensitive headers
  // (Authorization, Cookie, ...) before following a redirect to a different
  // origin so the agent's Authorization header is not exfiltrated. Per-node
  // auth/credentials were removed in Task 7; the agent supplies Authorization
  // itself via the request headers.
  // ---------------------------------------------------------------------------

  describe('cross-origin redirect header stripping', () => {
    it('strips an agent-supplied Authorization header on cross-origin redirect', async () => {
      const calls: Array<{ url: string; headers: Record<string, string> }> = [];
      globalThis.fetch = vi.fn(async (url: any, init: any) => {
        calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
        if (calls.length === 1) {
          return new Response('', { status: 302, headers: { location: 'https://other.example.com/target' } });
        }
        return new Response('done', { status: 200, headers: { 'content-type': 'text/plain' } });
      }) as any;

      const node = httpNode({
        method: 'GET',
        url: 'https://api.example.com/x',
        headers: { Authorization: 'Bearer agent_supplied_token' },
      });
      await exec.execute(node, baseCtx());

      // First request carries the agent-supplied Authorization header.
      expect(calls[0].headers['Authorization']).toBe('Bearer agent_supplied_token');
      // After cross-origin redirect, Authorization must be stripped.
      expect(calls[1].headers['Authorization']).toBeUndefined();
    });

    it('keeps non-sensitive headers across a cross-origin redirect', async () => {
      const calls: Array<{ url: string; headers: Record<string, string> }> = [];
      globalThis.fetch = vi.fn(async (url: any, init: any) => {
        calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
        if (calls.length === 1) {
          return new Response('', { status: 302, headers: { location: 'https://b.example.com/target' } });
        }
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      }) as any;

      const node = httpNode({
        method: 'GET',
        url: 'https://a.example.com/start',
        headers: { Authorization: 'Bearer t', 'X-Trace': 'keep-me' },
      });
      await exec.execute(node, baseCtx());

      expect(calls[1].headers['Authorization']).toBeUndefined();
      expect(calls[1].headers['X-Trace']).toBe('keep-me');
    });
  });

});
