import { describe, expect, it } from 'vitest';
import { ipNotAllowedResponse, parseIpNotAllowed, readIpNotAllowed } from './networkBlock';

describe('parseIpNotAllowed', () => {
  it('reads a full refusal, bypass offer included', () => {
    expect(parseIpNotAllowed({
      error: 'IP_NOT_ALLOWED',
      ip: '203.0.113.7',
      workspaces: [{ id: 'ws_1', name: 'Acme HQ' }],
      bypass: { challengeToken: 'tok', expiresAt: '2026-10-22T10:00:00Z', methods: ['totp', 'bogus', 'passkey'], grantTtlSeconds: 43200 },
    })).toEqual({
      error: 'IP_NOT_ALLOWED',
      ip: '203.0.113.7',
      workspaces: [{ id: 'ws_1', name: 'Acme HQ' }],
      bypass: { challengeToken: 'tok', expiresAt: '2026-10-22T10:00:00Z', methods: ['totp', 'passkey'], grantTtlSeconds: 43200 },
    });
  });

  it('a missing address reads as "could not be determined"; malformed workspaces are dropped', () => {
    expect(parseIpNotAllowed({ error: 'IP_NOT_ALLOWED', workspaces: [{ id: 1 }, null, { id: 'a', name: 'A' }] }))
      .toEqual({ error: 'IP_NOT_ALLOWED', ip: null, workspaces: [{ id: 'a', name: 'A' }] });
  });

  it('anything else is not a refusal', () => {
    expect(parseIpNotAllowed({ error: 'Forbidden' })).toBeNull();
    expect(parseIpNotAllowed(null)).toBeNull();
    expect(parseIpNotAllowed('IP_NOT_ALLOWED')).toBeNull();
  });
});

describe('readIpNotAllowed', () => {
  it('reads a 403 refusal from a clone — the caller can still read the body', async () => {
    const res = ipNotAllowedResponse({ error: 'IP_NOT_ALLOWED', ip: '198.51.100.4', workspaces: [] });
    expect(await readIpNotAllowed(res)).toEqual({ error: 'IP_NOT_ALLOWED', ip: '198.51.100.4', workspaces: [] });
    expect((await res.json()).ip).toBe('198.51.100.4');
  });

  it('ignores other statuses and non-JSON 403s', async () => {
    expect(await readIpNotAllowed(new Response(JSON.stringify({ error: 'IP_NOT_ALLOWED' }), { status: 401 }))).toBeNull();
    expect(await readIpNotAllowed(new Response('<html>nope</html>', { status: 403 }))).toBeNull();
  });
});
