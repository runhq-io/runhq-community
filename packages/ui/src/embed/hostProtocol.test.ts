import { describe, expect, it } from 'vitest';
import {
  encodeHostMessage, userAgentClaimsAppHost, isAppPath, parseEmbedToHost, parseHostToEmbed, readHostHandshake,
} from './hostProtocol';

const NONCE = 'n0nce-0123456789abcdef';

describe('host protocol messages', () => {
  it('round-trips each message type with the right nonce', () => {
    expect(parseEmbedToHost(encodeHostMessage({ type: 'auth.refresh', id: 'r1' }, NONCE), NONCE)).toEqual({ type: 'auth.refresh', id: 'r1' });
    expect(parseEmbedToHost(encodeHostMessage({ type: 'auth.signOut' }, NONCE), NONCE)).toEqual({ type: 'auth.signOut' });
    expect(parseEmbedToHost(encodeHostMessage({ type: 'auth.missing' }, NONCE), NONCE)).toEqual({ type: 'auth.missing' });
    expect(parseEmbedToHost(encodeHostMessage({ type: 'navigate', path: '/server/s1' }, NONCE), NONCE)).toEqual({ type: 'navigate', path: '/server/s1' });
    expect(parseEmbedToHost(encodeHostMessage({ type: 'back' }, NONCE), NONCE)).toEqual({ type: 'back' });
    expect(parseEmbedToHost(encodeHostMessage({ type: 'drawer.open' }, NONCE), NONCE)).toEqual({ type: 'drawer.open' });
    expect(parseHostToEmbed(encodeHostMessage({ type: 'auth.tokens', id: 'r1', accessToken: 'a', expiresAt: 5 }, NONCE), NONCE))
      .toEqual({ type: 'auth.tokens', id: 'r1', accessToken: 'a', expiresAt: 5 });
    expect(parseHostToEmbed(encodeHostMessage({ type: 'auth.refreshFailed', id: 'r1', reason: 'signed_out' }, NONCE), NONCE))
      .toEqual({ type: 'auth.refreshFailed', id: 'r1', reason: 'signed_out' });
    expect(parseHostToEmbed(encodeHostMessage({ type: 'theme', theme: 'sand' }, NONCE), NONCE)).toEqual({ type: 'theme', theme: 'sand' });
  });

  it('drops a theme the web does not have', () => {
    expect(parseHostToEmbed(JSON.stringify({ kind: 'runhq-host', v: 1, nonce: NONCE, type: 'theme', theme: 'neon' }), NONCE)).toBeNull();
    expect(parseHostToEmbed(JSON.stringify({ kind: 'runhq-host', v: 1, nonce: NONCE, type: 'theme' }), NONCE)).toBeNull();
  });

  it('drops a message from a frame that does not know the nonce', () => {
    const forged = encodeHostMessage({ type: 'auth.refresh', id: 'r1' }, 'guessed-nonce-000000');
    expect(parseEmbedToHost(forged, NONCE)).toBeNull();
    expect(parseHostToEmbed(encodeHostMessage({ type: 'auth.tokens', accessToken: 'evil', expiresAt: 1 }, 'x'), NONCE)).toBeNull();
  });

  it('drops malformed messages and the wrong direction', () => {
    expect(parseEmbedToHost('not json', NONCE)).toBeNull();
    expect(parseEmbedToHost(JSON.stringify({ kind: 'other', v: 1, nonce: NONCE, type: 'back' }), NONCE)).toBeNull();
    expect(parseEmbedToHost(encodeHostMessage({ type: 'auth.tokens', accessToken: 'a', expiresAt: 1 }, NONCE), NONCE)).toBeNull();
    expect(parseHostToEmbed(encodeHostMessage({ type: 'auth.tokens', accessToken: '', expiresAt: 1 }, NONCE), NONCE)).toBeNull();
    expect(parseEmbedToHost(encodeHostMessage({ type: 'auth.refresh', id: '' }, NONCE), NONCE)).toBeNull();
    expect(parseEmbedToHost('x', '')).toBeNull();
  });

  it('only navigates to same-origin app paths', () => {
    expect(isAppPath('/server/s1/project/p1/jobs/j1')).toBe(true);
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', 'server', '/a b', '/a\nb', '']) expect(isAppPath(bad)).toBe(false);
    expect(parseEmbedToHost(encodeHostMessage({ type: 'navigate', path: '//evil.example' }, NONCE), NONCE)).toBeNull();
  });
});

describe('readHostHandshake', () => {
  it('reads a well-formed handshake and refuses a weak or partial one', () => {
    expect(readHostHandshake({ __RUNHQ_APP_HOST__: { protocol: 1, nonce: NONCE, platform: 'android' } })).toEqual({ protocol: 1, nonce: NONCE, platform: 'android' });
    expect(readHostHandshake({ __RUNHQ_APP_HOST__: { protocol: 1, nonce: 'short', platform: 'ios' } })).toBeNull();
    expect(readHostHandshake({ __RUNHQ_APP_HOST__: { protocol: 2, nonce: NONCE, platform: 'ios' } })).toBeNull();
    expect(readHostHandshake({})).toBeNull();
    expect(readHostHandshake(undefined)).toBeNull();
  });
});

describe('userAgentClaimsAppHost', () => {
  it('spots the host token as a whole user-agent word', () => {
    expect(userAgentClaimsAppHost('Mozilla/5.0 (Linux; Android 14; wv) Chrome/130 Mobile Safari/537.36 RunHQApp/1')).toBe(true);
    expect(userAgentClaimsAppHost('Mozilla/5.0 Chrome/130 Safari/537.36')).toBe(false);
    expect(userAgentClaimsAppHost('Mozilla/5.0 NotRunHQApp/1x')).toBe(false);
    expect(userAgentClaimsAppHost(undefined)).toBe(false);
  });
});
