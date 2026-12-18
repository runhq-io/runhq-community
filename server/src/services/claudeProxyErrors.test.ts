import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseClaudeProxyError, logClaudeProxyError } from './claudeProxyErrors.js';

function mockResponse(status: number, body: string): Response {
  return {
    status,
    text: async () => body,
  } as unknown as Response;
}

describe('parseClaudeProxyError', () => {
  it('extracts code and message from JSON body', async () => {
    const resp = mockResponse(402, JSON.stringify({
      error: 'Subscription required',
      code: 'NO_SUBSCRIPTION',
      balanceCents: 0,
      plan: 'free',
    }));
    const info = await parseClaudeProxyError(resp);
    expect(info.status).toBe(402);
    expect(info.code).toBe('NO_SUBSCRIPTION');
    expect(info.message).toBe('Subscription required');
    expect(info.isBilling).toBe(true);
    expect(info.isAuth).toBe(false);
    expect(info.isSubscription).toBe(true);
  });

  it('flags 401 as auth error without subscription flag', async () => {
    const resp = mockResponse(401, JSON.stringify({ error: 'Missing or invalid Authorization header' }));
    const info = await parseClaudeProxyError(resp);
    expect(info.isAuth).toBe(true);
    expect(info.isBilling).toBe(false);
    expect(info.isSubscription).toBe(false);
    expect(info.message).toBe('Missing or invalid Authorization header');
  });

  it('flags 403 as auth error', async () => {
    const resp = mockResponse(403, '{}');
    const info = await parseClaudeProxyError(resp);
    expect(info.isAuth).toBe(true);
  });

  it('falls back to HTTP status when body is not JSON', async () => {
    const resp = mockResponse(500, 'Internal Server Error');
    const info = await parseClaudeProxyError(resp);
    expect(info.message).toBe('HTTP 500');
    expect(info.code).toBeUndefined();
    expect(info.isBilling).toBe(false);
    expect(info.isAuth).toBe(false);
  });

  it('truncates rawBody to 500 chars for safe logging', async () => {
    const resp = mockResponse(500, 'x'.repeat(2000));
    const info = await parseClaudeProxyError(resp);
    expect(info.rawBody.length).toBe(500);
  });

  it('treats INSUFFICIENT_CREDITS and PAYMENT_PAST_DUE as subscription errors', async () => {
    const a = await parseClaudeProxyError(mockResponse(402, JSON.stringify({ code: 'INSUFFICIENT_CREDITS' })));
    const b = await parseClaudeProxyError(mockResponse(402, JSON.stringify({ code: 'PAYMENT_PAST_DUE' })));
    expect(a.isSubscription).toBe(true);
    expect(b.isSubscription).toBe(true);
  });
});

describe('logClaudeProxyError', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escalates subscription failures to console.error with actionable text', () => {
    logClaudeProxyError('TitleGen', {
      status: 402,
      code: 'NO_SUBSCRIPTION',
      message: 'Subscription required',
      rawBody: '{"plan":"free"}',
      isBilling: true,
      isAuth: false,
      isSubscription: true,
    });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
    const logged = String(errSpy.mock.calls[0][0]);
    expect(logged).toContain('[TitleGen]');
    expect(logged).toContain('SUBSCRIPTION REQUIRED');
    expect(logged).toContain('NO_SUBSCRIPTION');
    expect(logged).toContain('Add a payment method');
  });

  it('escalates auth failures to console.error', () => {
    logClaudeProxyError('AgentSummary', {
      status: 401,
      message: 'Missing or invalid Authorization header',
      rawBody: '',
      isBilling: false,
      isAuth: true,
      isSubscription: false,
    });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toContain('AUTH ERROR');
  });

  it('logs other 4xx/5xx at warn', () => {
    logClaudeProxyError('SuggestAgent', {
      status: 500,
      message: 'HTTP 500',
      rawBody: 'Internal Server Error',
      isBilling: false,
      isAuth: false,
      isSubscription: false,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).not.toHaveBeenCalled();
  });
});
