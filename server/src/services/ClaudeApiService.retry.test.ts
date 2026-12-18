/**
 * ClaudeApiService.retry.test.ts — transient failures are retried.
 *
 * Regression: the cloud proxy returned 429 ("Rate limit
 * exceeded") during a saturated minute window; callWithTools threw on the
 * FIRST response, the ToolAgentLoop died at turn 0, and every workflow node
 * in flight failed. Contract: 429/5xx responses and network-level fetch
 * failures are retried with backoff (honoring Retry-After) before giving up;
 * non-retryable statuses and caller aborts still throw immediately.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CreditLimitError } from '@runhq/server-runtime';
import { ClaudeApiService, CLAUDE_API_MAX_ATTEMPTS } from './ClaudeApiService.js';

const okBody = JSON.stringify({
  content: [{ type: 'text', text: 'hi' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

const realFetch = globalThis.fetch;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

function call(svc: ClaudeApiService) {
  return svc.callWithTools({ system: 's', messages: [{ role: 'user', content: 'x' }] as any, tools: [] as any });
}

describe('ClaudeApiService retry policy', () => {
  it('retries a 429 and succeeds on the next attempt', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":"Rate limit exceeded"}', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response(okBody, { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test');
    const p = call(svc);
    await vi.advanceTimersByTimeAsync(1_100);
    const res = await p;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.content[0]).toMatchObject({ type: 'text' });
  });

  it('gives up after CLAUDE_API_MAX_ATTEMPTS persistent 429s', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response('{"error":"Rate limit exceeded - please wait before trying again"}', { status: 429 }));
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test');
    const p = call(svc);
    const assertion = expect(p).rejects.toThrow(/Rate limit exceeded/);
    await vi.advanceTimersByTimeAsync(120_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(CLAUDE_API_MAX_ATTEMPTS);
  });

  it('does NOT retry a non-retryable status (400)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{"error":"bad request"}', { status: 400 }));
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test');
    await expect(call(svc)).rejects.toThrow(/bad request/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('names the upstream request id on a rejection, so the reply is something support can look up', async () => {
    // The proxy's INVALID_REQUEST shape (ticket e0100013): the upstream
    // message plus the request id Anthropic assigned.
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: 'tools.1.custom.label: Extra inputs are not permitted', code: 'INVALID_REQUEST', requestId: 'req_example0000000000001' }),
      { status: 400 },
    )) as any;

    const svc = new ClaudeApiService('http://proxy.test');
    await expect(call(svc)).rejects.toThrow('tools.1.custom.label: Extra inputs are not permitted (request req_example0000000000001)');
  });

  it('retries network-level fetch failures', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('fetch failed'), { name: 'TypeError' }))
      .mockResolvedValueOnce(new Response(okBody, { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test');
    const p = call(svc);
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await p;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.stop_reason).toBe('end_turn');
  });

  it('fails fast (no retry) on a 503 carrying PLATFORM_CREDITS_EXHAUSTED', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'AI provider temporarily unavailable: the platform AI credit balance is exhausted.', code: 'PLATFORM_CREDITS_EXHAUSTED' }),
        { status: 503 },
      ));
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test');
    const err = await call(svc).then(
      () => { throw new Error('expected rejection'); },
      (e: unknown) => e,
    );
    // Typed error even on the legacy 503 shape (older BE deploys) so the
    // agent runtime routes it to state:usage_limit, not a raw state:error.
    expect(err).toBeInstanceOf(CreditLimitError);
    expect((err as Error).message).toMatch(/platform AI credit balance is exhausted/);
    // No backoff retries — credit exhaustion is non-transient.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Regression: widget chats failed with a bare "API error: 504". The BE now surfaces
  // platform credit exhaustion as a 402 + PLATFORM_CREDITS_EXHAUSTED because
  // DO's edge destroys app-emitted 503s (rewritten to a bodyless 504). The
  // workspace must classify that 402 as a typed, non-retryable credit error.
  it('throws a typed CreditLimitError on a 402 carrying PLATFORM_CREDITS_EXHAUSTED (no retry)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: 'The AI service is temporarily unavailable: the platform is out of AI credits. Please contact support.', code: 'PLATFORM_CREDITS_EXHAUSTED' }),
        { status: 402 },
      ));
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test');
    const err = await call(svc).then(
      () => { throw new Error('expected rejection'); },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CreditLimitError);
    expect((err as CreditLimitError).code).toBe('PLATFORM_CREDITS_EXHAUSTED');
    expect((err as Error).message).toMatch(/temporarily unavailable/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still retries a generic 503 (no platform-credit code)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":"upstream unavailable"}', { status: 503 }))
      .mockResolvedValueOnce(new Response(okBody, { status: 200 }));
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test');
    const p = call(svc);
    await vi.advanceTimersByTimeAsync(10_000);
    await p;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry when the caller aborted', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const fetchMock = vi.fn().mockImplementation(async () => { ac.abort(); throw abortErr; });
    globalThis.fetch = fetchMock as any;

    const svc = new ClaudeApiService('http://proxy.test', undefined, ac.signal);
    await expect(call(svc)).rejects.toThrow(/aborted/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
