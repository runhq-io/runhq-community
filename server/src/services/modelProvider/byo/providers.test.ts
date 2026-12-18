/**
 * The three configured-provider adapters against fake endpoints: what each
 * sends (and only where), how it reads a structured answer, how a refusal
 * becomes a typed failure, and what a probe measures. No real network: a
 * test `fetch`, or a local HTTP server where the transport itself matters.
 */
import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelCall, StructuredModelCall } from '../ModelProvider.js';
import { AnthropicKeyProvider } from './AnthropicKeyProvider.js';
import { GeminiProvider, toGeminiSchema } from './GeminiProvider.js';
import { OpenAiCompatibleProvider } from './OpenAiCompatibleProvider.js';
import type { ModelSettings } from './types.js';

/** A fake key made at run time: nothing that looks like a real one is written down. */
const fakeKey = (): string => `test-${randomBytes(12).toString('hex')}`;

const call: ModelCall = { role: 'labeling', caller: 'Title', system: 'Name it.', user: 'fix the login bug', model: 'm-1', maxTokens: 30, timeoutMs: 5_000 };
const tool = { name: 'submit', description: 'Answer.', input_schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' }, why: { type: 'string' } } } };
const structuredCall: StructuredModelCall = { ...call, role: 'analysis', tool };

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type Seen = { url: string; init: RequestInit; body: Record<string, unknown> | null };
function fakeFetch(answer: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const s: Seen = { url, init: init ?? {}, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null };
    seen.push(s);
    return answer(s);
  });
  return { fetch: fn as unknown as typeof fetch, seen };
}

const headersOf = (init: RequestInit): Record<string, string> => {
  const h = new Headers(init.headers as HeadersInit);
  return Object.fromEntries([...h.entries()]);
};

const settings = (structuredOutput: ModelSettings['capabilities']['structuredOutput'], wire: ModelSettings['wire'] = {}) => (): ModelSettings => ({
  capabilities: { toolCalling: null, structuredOutput, contextTokens: null },
  wire,
});

describe('AnthropicKeyProvider', () => {
  it("sends a text call to the Messages API with the owner's key, to the configured endpoint only, refusing redirects", async () => {
    const key = fakeKey();
    const f = fakeFetch(() => json({ id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text: ' Fix login ' }], model: 'm-1', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    const provider = new AnthropicKeyProvider({ baseUrl: 'https://gateway.test', apiKey: key, fetch: f.fetch });
    await expect(provider.text({ ...call, cacheSystem: true })).resolves.toBe('Fix login');
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.url).toBe('https://gateway.test/v1/messages');
    expect(headersOf(f.seen[0]!.init)['x-api-key']).toBe(key);
    expect(f.seen[0]!.init.redirect).toBe('error');
    expect(f.seen[0]!.body).toMatchObject({
      model: 'm-1',
      max_tokens: 30,
      system: [{ type: 'text', text: 'Name it.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'fix the login bug' }],
    });
  });

  it('forces the answer tool and returns its input, checked against the schema', async () => {
    const f = fakeFetch(() => json({ content: [{ type: 'tool_use', id: 't', name: 'submit', input: { ok: true } }] }));
    const provider = new AnthropicKeyProvider({ baseUrl: null, apiKey: fakeKey(), fetch: f.fetch });
    await expect(provider.structured(structuredCall)).resolves.toEqual({ ok: true });
    expect(f.seen[0]!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(f.seen[0]!.body).toMatchObject({ tools: [tool], tool_choice: { type: 'tool', name: 'submit' } });

    const wrong = new AnthropicKeyProvider({ baseUrl: null, apiKey: fakeKey(), fetch: fakeFetch(() => json({ content: [{ type: 'tool_use', name: 'submit', input: { ok: 'yes' } }] })).fetch });
    await expect(wrong.structured(structuredCall)).rejects.toMatchObject({ failure: 'failed', message: expect.stringContaining('$.ok') });
  });

  it('types the refusals by status and error type', async () => {
    const failureOf = (res: () => Response) =>
      new AnthropicKeyProvider({ baseUrl: null, apiKey: fakeKey(), fetch: fakeFetch(res).fetch }).text(call).then(() => null, (e: { failure: string; provider: string }) => [e.failure, e.provider]);
    expect(await failureOf(() => json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401))).toEqual(['sign_in', 'anthropic-key']);
    expect(await failureOf(() => json({ type: 'error', error: { type: 'rate_limit_error', message: 'slow' } }, 429))).toEqual(['rate_limited', 'anthropic-key']);
    expect(await failureOf(() => json({ type: 'error', error: { type: 'invalid_request_error', message: 'model: not found' } }, 400))).toEqual(['bad_request', 'anthropic-key']);
    expect(await failureOf(() => json({ type: 'error', error: { type: 'billing_error', message: 'no credit' } }, 400))).toEqual(['billing', 'anthropic-key']);
    expect(await failureOf(() => json({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, 529))).toEqual(['failed', 'anthropic-key']);
    const unreachable = new AnthropicKeyProvider({ baseUrl: null, apiKey: fakeKey(), fetch: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch });
    await expect(unreachable.text(call)).rejects.toMatchObject({ name: 'ModelCallError', failure: 'network' });
  });

  it('probes with one forced tool call: tool calling and structured output via the tool', async () => {
    const f = fakeFetch(() => json({ content: [{ type: 'tool_use', name: 'report', input: { ok: true } }] }));
    const probe = await new AnthropicKeyProvider({ baseUrl: null, apiKey: fakeKey(), fetch: f.fetch }).probe('m-1', { timeoutMs: 5_000 });
    expect(probe.capabilities).toEqual({ toolCalling: true, structuredOutput: ['tool'], contextTokens: null });
    expect(f.seen).toHaveLength(1);
  });
});

describe('OpenAiCompatibleProvider', () => {
  it('sends a plain chat completion as a bearer to the configured base URL', async () => {
    const key = fakeKey();
    const f = fakeFetch(() => json({ choices: [{ message: { content: ' Fix login ' } }] }));
    const provider = new OpenAiCompatibleProvider({ baseUrl: 'http://localhost:11434/v1/', apiKey: key, fetch: f.fetch });
    await expect(provider.text(call)).resolves.toBe('Fix login');
    expect(f.seen[0]!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(headersOf(f.seen[0]!.init).authorization).toBe(`Bearer ${key}`);
    expect(f.seen[0]!.body).toEqual({ model: 'm-1', messages: [{ role: 'system', content: 'Name it.' }, { role: 'user', content: 'fix the login bug' }], max_tokens: 30, stream: false });
  });

  it('sends no Authorization header to a keyless endpoint', async () => {
    const f = fakeFetch(() => json({ choices: [{ message: { content: 'x' } }] }));
    await new OpenAiCompatibleProvider({ baseUrl: 'http://localhost:1234/v1', apiKey: null, fetch: f.fetch }).text(call);
    expect(headersOf(f.seen[0]!.init).authorization).toBeUndefined();
  });

  it('json_schema: the strict schema in response_format, nulls of optional fields dropped on the way back', async () => {
    const f = fakeFetch(() => json({ choices: [{ message: { content: '{"ok":true,"why":null}' } }] }));
    const provider = new OpenAiCompatibleProvider({ baseUrl: null, apiKey: fakeKey(), settingsOf: settings(['json_schema']), fetch: f.fetch });
    await expect(provider.structured(structuredCall)).resolves.toEqual({ ok: true });
    expect(f.seen[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(f.seen[0]!.body!.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'submit', description: 'Answer.', strict: true,
        schema: { type: 'object', additionalProperties: false, required: ['ok', 'why'], properties: { ok: { type: 'boolean' }, why: { type: ['string', 'null'] } } },
      },
    });
  });

  it('tool: a forced function call, its arguments the answer', async () => {
    const f = fakeFetch(() => json({ choices: [{ message: { content: null, tool_calls: [{ type: 'function', function: { name: 'submit', arguments: '{"ok":false,"why":"no"}' } }] } }] }));
    const provider = new OpenAiCompatibleProvider({ baseUrl: null, apiKey: fakeKey(), settingsOf: settings(['tool']), fetch: f.fetch });
    await expect(provider.structured(structuredCall)).resolves.toEqual({ ok: false, why: 'no' });
    expect(f.seen[0]!.body).toMatchObject({
      tools: [{ type: 'function', function: { name: 'submit', parameters: tool.input_schema } }],
      tool_choice: { type: 'function', function: { name: 'submit' } },
    });
  });

  it('json_mode: the schema goes in the instructions and an answer that does not match it is refused', async () => {
    const f = fakeFetch(() => json({ choices: [{ message: { content: '{"answer":"yes"}' } }] }));
    const provider = new OpenAiCompatibleProvider({ baseUrl: null, apiKey: fakeKey(), settingsOf: settings(['json_mode'], { tokenLimitParam: 'max_completion_tokens' }), fetch: f.fetch });
    await expect(provider.structured(structuredCall)).rejects.toMatchObject({ failure: 'failed', message: expect.stringContaining('missing ok') });
    expect(f.seen[0]!.body).toMatchObject({ response_format: { type: 'json_object' }, max_completion_tokens: 30 });
    expect((f.seen[0]!.body!.messages as Array<{ content: string }>)[0]!.content).toContain('"required":["ok"]');
  });

  it('refuses a structured call as unsupported when nothing says the model can, without a request', async () => {
    const f = fakeFetch(() => json({}));
    const untested = new OpenAiCompatibleProvider({ baseUrl: null, apiKey: fakeKey(), fetch: f.fetch });
    await expect(untested.structured(structuredCall)).rejects.toMatchObject({ failure: 'unsupported' });
    const unable = new OpenAiCompatibleProvider({ baseUrl: null, apiKey: fakeKey(), settingsOf: settings([]), fetch: f.fetch });
    await expect(unable.structured(structuredCall)).rejects.toMatchObject({ failure: 'unsupported' });
    expect(f.seen).toHaveLength(0);
  });

  it("types the refusals from the error object's fields", async () => {
    const failureOf = (res: Response) => new OpenAiCompatibleProvider({ baseUrl: null, apiKey: fakeKey(), fetch: fakeFetch(() => res).fetch }).text(call).then(() => null, (e: { failure: string }) => e.failure);
    expect(await failureOf(json({ error: { message: 'Incorrect API key', type: 'invalid_request_error', code: 'invalid_api_key' } }, 401))).toBe('sign_in');
    expect(await failureOf(json({ error: { message: 'quota', type: 'insufficient_quota', code: 'insufficient_quota' } }, 429))).toBe('billing');
    expect(await failureOf(json({ error: { message: 'slow down', type: 'requests', code: 'rate_limit_exceeded' } }, 429))).toBe('rate_limited');
    expect(await failureOf(json({ error: { message: 'model "x" not found' } }, 404))).toBe('bad_request');
    expect(await failureOf(new Response('upstream down', { status: 502 }))).toBe('failed');
  });

  it('times out as timeout, not as a network failure', async () => {
    const never = (async (_u: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    })) as unknown as typeof fetch;
    await expect(new OpenAiCompatibleProvider({ baseUrl: null, apiKey: null, fetch: never }).text({ ...call, timeoutMs: 50 })).rejects.toMatchObject({ failure: 'timeout' });
  });

  it("probes by behaviour: json_schema refused, the forced tool works, JSON mode works; the window from /models; max_completion_tokens learned from the refusal's param", async () => {
    const f = fakeFetch(({ url, body }) => {
      if (url.endsWith('/models')) return json({ data: [{ id: 'other', context_length: 4096 }, { id: 'm-1', context_length: 131072 }] });
      if (body && 'max_tokens' in body) return json({ error: { message: "Unsupported parameter: 'max_tokens'", type: 'invalid_request_error', param: 'max_tokens', code: 'unsupported_parameter' } }, 400);
      const format = body?.response_format as { type?: string } | undefined;
      if (format?.type === 'json_schema') return json({ error: { message: 'response_format json_schema is not supported' } }, 400);
      if (body?.tools) return json({ choices: [{ message: { tool_calls: [{ function: { name: 'report', arguments: '{"ok":true}' } }] } }] });
      if (format?.type === 'json_object') return json({ choices: [{ message: { content: '{"ok":true}' } }] });
      return json({ choices: [{ message: { content: 'hello' } }] });
    });
    const probe = await new OpenAiCompatibleProvider({ baseUrl: 'https://router.test/api/v1', apiKey: fakeKey(), fetch: f.fetch }).probe('m-1', { timeoutMs: 5_000 });
    expect(probe).toEqual({
      capabilities: { toolCalling: true, structuredOutput: ['tool', 'json_mode'], contextTokens: 131072 },
      wire: { tokenLimitParam: 'max_completion_tokens' },
    });
  });

  it('a probe that cannot reach the model at all throws the refusal (a wrong key is not "no capabilities")', async () => {
    const f = fakeFetch(() => json({ error: { message: 'bad key', code: 'invalid_api_key' } }, 401));
    await expect(new OpenAiCompatibleProvider({ baseUrl: null, apiKey: fakeKey(), fetch: f.fetch }).probe('m-1', { timeoutMs: 5_000 })).rejects.toMatchObject({ failure: 'sign_in' });
  });

  it('a server that ignores response_format and answers prose does not count as json_schema', async () => {
    const f = fakeFetch(({ url, body }) => {
      if (url.endsWith('/models')) return json({ data: [] });
      if (body?.tools) return json({ choices: [{ message: { content: 'I cannot call tools' } }] });
      return json({ choices: [{ message: { content: 'Sure! ok is true.' } }] });
    });
    const probe = await new OpenAiCompatibleProvider({ baseUrl: 'http://localhost:8000/v1', apiKey: null, fetch: f.fetch }).probe('m-1', { timeoutMs: 5_000 });
    expect(probe.capabilities).toEqual({ toolCalling: false, structuredOutput: [], contextTokens: null });
  });

  describe('over a real local HTTP server', () => {
    let server: http.Server | null = null;
    afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

    it('answers through Node fetch, and never follows a redirect with the key', async () => {
      const key = fakeKey();
      const hits: Array<{ path: string; auth: string | undefined }> = [];
      server = http.createServer((req, res) => {
        hits.push({ path: req.url ?? '', auth: req.headers.authorization });
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'local answer' } }] }));
        } else {
          res.writeHead(302, { Location: '/elsewhere/chat/completions' });
          res.end();
        }
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      await expect(new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: key }).text(call)).resolves.toBe('local answer');
      await expect(new OpenAiCompatibleProvider({ baseUrl: `http://127.0.0.1:${port}/moved`, apiKey: key }).text(call)).rejects.toMatchObject({ failure: 'network' });
      expect(hits.map((h) => h.path)).toEqual(['/v1/chat/completions', '/moved/chat/completions']);
      expect(hits.every((h) => h.auth === `Bearer ${key}`)).toBe(true);
    });
  });
});

describe('GeminiProvider', () => {
  it('restates a tool schema in the API subset', () => {
    expect(toGeminiSchema({
      type: 'object',
      additionalProperties: false,
      required: ['verdict'],
      properties: {
        verdict: { type: 'string', enum: ['safe', 'unsafe'] },
        reasons: { type: 'array', items: { type: 'string' }, maxItems: 3 },
        note: { type: ['string', 'null'] },
        score: { anyOf: [{ type: 'number' }, { type: 'null' }] },
      },
    })).toEqual({
      type: 'OBJECT',
      required: ['verdict'],
      propertyOrdering: ['verdict', 'reasons', 'note', 'score'],
      properties: {
        verdict: { type: 'STRING', format: 'enum', enum: ['safe', 'unsafe'] },
        reasons: { type: 'ARRAY', items: { type: 'STRING' }, maxItems: 3 },
        note: { type: 'STRING', nullable: true },
        score: { type: 'NUMBER', nullable: true },
      },
    });
  });

  it('asks generateContent with the key in a header and the schema as responseSchema', async () => {
    const key = fakeKey();
    const f = fakeFetch(() => json({ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: '{"ok":true}' }] } }] }));
    const provider = new GeminiProvider({ baseUrl: null, apiKey: key, fetch: f.fetch });
    await expect(provider.structured({ ...structuredCall, model: 'models/gemini-x' })).resolves.toEqual({ ok: true });
    expect(f.seen[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent');
    expect(f.seen[0]!.url).not.toContain(key);
    expect(headersOf(f.seen[0]!.init)['x-goog-api-key']).toBe(key);
    expect(f.seen[0]!.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'Name it.' }] },
      contents: [{ role: 'user', parts: [{ text: 'fix the login bug' }] }],
      generationConfig: { maxOutputTokens: 30, responseMimeType: 'application/json', responseSchema: { type: 'OBJECT', required: ['ok'] } },
    });
  });

  it('reads an invalid key from the error details, not the message', async () => {
    const f = fakeFetch(() => json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } }, 400));
    await expect(new GeminiProvider({ baseUrl: null, apiKey: fakeKey(), fetch: f.fetch }).text(call)).rejects.toMatchObject({ failure: 'sign_in' });
    const quota = fakeFetch(() => json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota' } }, 429));
    await expect(new GeminiProvider({ baseUrl: null, apiKey: fakeKey(), fetch: quota.fetch }).text(call)).rejects.toMatchObject({ failure: 'rate_limited' });
  });

  it("probes: the model's info for its window, then each structured mode", async () => {
    const f = fakeFetch(({ url, body }) => {
      if (url.endsWith('/models/gemma-x')) return json({ name: 'models/gemma-x', inputTokenLimit: 8192 });
      const config = body?.generationConfig as { responseSchema?: unknown; responseMimeType?: string } | undefined;
      if (config?.responseSchema) return json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'JSON mode is not enabled for this model' } }, 400);
      if (body?.tools) return json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Function calling is not enabled' } }, 400);
      if (config?.responseMimeType) return json({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] });
      return json({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] });
    });
    const probe = await new GeminiProvider({ baseUrl: null, apiKey: fakeKey(), fetch: f.fetch }).probe('gemma-x', { timeoutMs: 5_000 });
    expect(probe.capabilities).toEqual({ toolCalling: false, structuredOutput: ['json_mode'], contextTokens: 8192 });
  });
});
