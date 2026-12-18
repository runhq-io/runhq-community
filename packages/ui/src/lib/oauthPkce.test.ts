import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform', () => ({
  platform: () => ({ env: { consoleUrl: 'https://console.test', oauthClientId: 'client-1' } }),
}));

import { generatePkce, generateState, refreshTokens, OAuthRefreshError } from './oauthPkce';

describe('PKCE helpers', () => {
  it('generatePkce produces an RFC-7636-compliant verifier + S256 challenge', async () => {
    const { verifier, challenge } = await generatePkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge.length).toBe(43);
  });

  it('generatePkce produces fresh values per call', async () => {
    const a = await generatePkce();
    const b = await generatePkce();
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.challenge).not.toBe(b.challenge);
  });

  it('generateState returns a non-empty base64url string', () => {
    const s = generateState();
    expect(s).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(s.length).toBeGreaterThan(8);
  });
});

describe('refreshTokens failure classification', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function failure(): Promise<OAuthRefreshError> {
    try { await refreshTokens('r'); } catch (err) { return err as OAuthRefreshError; }
    throw new Error('expected refreshTokens to throw');
  }
  function respond(status: number, body: string) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
  }

  it("a 400 invalid_grant is 'invalid' — the grant is dead (RFC 6749 §5.2)", async () => {
    respond(400, JSON.stringify({ error: 'invalid_grant', error_description: 'revoked' }));
    const err = await failure();
    expect(err).toBeInstanceOf(OAuthRefreshError);
    expect(err.kind).toBe('invalid');
    expect(err.oauthError).toBe('invalid_grant');
  });

  it("a 401 invalid_client is 'invalid'", async () => {
    respond(401, JSON.stringify({ error: 'invalid_client' }));
    expect((await failure()).kind).toBe('invalid');
  });

  it("429 / 5xx are 'transient' — no verdict on the token", async () => {
    respond(429, JSON.stringify({ error: 'invalid_request', error_description: 'Too many requests' }));
    expect((await failure()).kind).toBe('transient');
    respond(503, 'Service Unavailable');
    expect((await failure()).kind).toBe('transient');
  });

  it("a network failure (fetch throws) is 'transient'", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect((await failure()).kind).toBe('transient');
  });

  it("a 400 with a non-OAuth body (proxy error page) is 'transient', not a logout", async () => {
    respond(400, '<html>Bad Gateway</html>');
    expect((await failure()).kind).toBe('transient');
  });

  it('sends the app\'s OWN client id with the refresh grant', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      access_token: 'a', refresh_token: 'r2', expires_in: 900, token_type: 'Bearer', scope: 'profile',
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await refreshTokens('r');
    const body = new URLSearchParams((fetchMock.mock.calls[0] as any)[1].body as string);
    expect(body.get('client_id')).toBe('client-1');
    expect(body.get('grant_type')).toBe('refresh_token');
  });
});
