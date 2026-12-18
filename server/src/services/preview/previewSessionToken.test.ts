import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  signPreviewSessionToken,
  verifyPreviewSessionToken,
  previewCredential,
  previewClaimsOpenPort,
  PREVIEW_SESSION_TOKEN_PREFIX,
} from './previewSessionToken.js';

const SECRET = 'workspace-a-secret';
const NOW = 1_786_971_784_680;
const claims = { userId: 'u1', userName: 'Ada', isOwner: true, expMs: NOW + 3_600_000 };

/** Mint a correctly-signed token over an arbitrary (possibly malformed) body,
 *  so tests can reach the claims-validation branches that run after the
 *  signature check. Mirrors the module's own signing. */
function signRaw(secret: string, body: string): string {
  const payload = `rhqpv1.${body}`;
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

describe('previewSessionToken', () => {
  it('round-trips claims', () => {
    const t = signPreviewSessionToken(SECRET, claims);
    expect(verifyPreviewSessionToken(SECRET, t, NOW)).toEqual(claims);
  });

  it('carries the minting session\'s network clause, so the derived credential is held to it', () => {
    const net = { v: 1 as const, allow: ['198.51.100.0/24'], bypass: { ip: '203.0.113.5', exp: 1_786_975_000 } };
    const t = signPreviewSessionToken(SECRET, { ...claims, net });
    expect(verifyPreviewSessionToken(SECRET, t, NOW)).toEqual({ ...claims, net });
  });

  it('carries the minting session\'s issue time, so the derived credential dies with it on a sign-out-all', () => {
    const issuedAtMs = NOW - 60_000;
    const t = signPreviewSessionToken(SECRET, { ...claims, issuedAtMs });
    const verified = verifyPreviewSessionToken(SECRET, t, NOW);
    expect(verified).toEqual({ ...claims, issuedAtMs });
    expect(previewCredential(verified!)).toEqual({ userId: 'u1', issuedAtMs });
    // A token minted before the claim existed has no issue time to offer.
    expect(previewCredential(verifyPreviewSessionToken(SECRET, signPreviewSessionToken(SECRET, claims), NOW)!))
      .toEqual({ userId: 'u1' });
  });

  it('carries the local session it came from, so the derived credential ends with that session', () => {
    const t = signPreviewSessionToken(SECRET, { ...claims, sessionId: 'sess_1' });
    const verified = verifyPreviewSessionToken(SECRET, t, NOW);
    expect(verified).toEqual({ ...claims, sessionId: 'sess_1' });
    // What the network policy judges it by: the session source ends it with the session.
    expect(previewCredential(verified!)).toEqual({ userId: 'u1', sessionId: 'sess_1' });
  });

  it('a port-bound token opens its own port only; an unbound one (cloud) opens every port', () => {
    const bound = verifyPreviewSessionToken(SECRET, signPreviewSessionToken(SECRET, { ...claims, port: 5173 }), NOW)!;
    expect(bound.port).toBe(5173);
    expect(previewClaimsOpenPort(bound, 5173)).toBe(true);
    expect(previewClaimsOpenPort(bound, 5174)).toBe(false);
    const unbound = verifyPreviewSessionToken(SECRET, signPreviewSessionToken(SECRET, claims), NOW)!;
    expect(unbound.port).toBeUndefined();
    expect(previewClaimsOpenPort(unbound, 5174)).toBe(true);
    // A `p` that is not a port opens none.
    const odd = verifyPreviewSessionToken(SECRET, signRaw(SECRET, b64(JSON.stringify({ u: 'u1', n: null, o: false, e: NOW + 1000, p: '5173' }))), NOW)!;
    expect(previewClaimsOpenPort(odd, 5173)).toBe(false);
  });

  it('a network clause that is present but malformed narrows to one that admits nothing', () => {
    const t = signRaw(SECRET, b64(JSON.stringify({ u: 'u1', n: null, o: false, e: NOW + 1000, w: 'everyone' })));
    expect(verifyPreviewSessionToken(SECRET, t, NOW)?.net).toEqual({ v: 1, allow: [] });
  });

  it('is recognisable by prefix', () => {
    expect(signPreviewSessionToken(SECRET, claims).startsWith(PREVIEW_SESSION_TOKEN_PREFIX)).toBe(true);
  });

  it('preserves a null userName', () => {
    const c = { ...claims, userName: null };
    expect(verifyPreviewSessionToken(SECRET, signPreviewSessionToken(SECRET, c), NOW)).toEqual(c);
  });

  it('rejects a token signed with another workspace secret', () => {
    const t = signPreviewSessionToken('workspace-b-secret', claims);
    expect(verifyPreviewSessionToken(SECRET, t, NOW)).toBeNull();
  });

  it('rejects a tampered payload', () => {
    const t = signPreviewSessionToken(SECRET, claims);
    const [p, body, sig] = t.split('.');
    const evil = Buffer.from(JSON.stringify({ u: 'attacker', n: null, o: true, e: claims.expMs }))
      .toString('base64url');
    expect(verifyPreviewSessionToken(SECRET, `${p}.${evil}.${sig}`, NOW)).toBeNull();
    expect(body).toBeTruthy();
  });

  it('rejects a tampered signature', () => {
    const t = signPreviewSessionToken(SECRET, claims);
    expect(verifyPreviewSessionToken(SECRET, `${t}x`, NOW)).toBeNull();
  });

  it('rejects an expired token', () => {
    const t = signPreviewSessionToken(SECRET, { ...claims, expMs: NOW - 1 });
    expect(verifyPreviewSessionToken(SECRET, t, NOW)).toBeNull();
  });

  it('rejects malformed input without throwing', () => {
    for (const bad of ['', 'rhqpv1.', 'rhqpv1.a.b.c', 'not-a-token', 'rhqpv1.!!!.sig']) {
      expect(verifyPreviewSessionToken(SECRET, bad, NOW)).toBeNull();
    }
  });

  describe('claims validation (after signature check)', () => {
    it('rejects a validly-signed token with invalid JSON body', () => {
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, '!!!not-base64!!!'), NOW)).toBeNull();
    });

    it('rejects a validly-signed token whose body decodes to null', () => {
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, b64('null')), NOW)).toBeNull();
    });

    it('rejects a validly-signed token whose body decodes to a number', () => {
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, b64('5')), NOW)).toBeNull();
    });

    it('rejects a validly-signed token whose body decodes to an array', () => {
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, b64('[]')), NOW)).toBeNull();
    });

    it('rejects a validly-signed token whose body decodes to a boolean', () => {
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, b64('true')), NOW)).toBeNull();
    });

    it('rejects a validly-signed body that decodes to a string', () => {
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, b64('"hello"')), NOW)).toBeNull();
    });

    it('rejects a validly-signed token missing the u (userId) field', () => {
      const body = b64(JSON.stringify({ n: 'Ada', o: true, e: NOW + 3_600_000 }));
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, body), NOW)).toBeNull();
    });

    it('rejects a validly-signed token missing the e (expMs) field', () => {
      const body = b64(JSON.stringify({ u: 'u1', n: 'Ada', o: true }));
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, body), NOW)).toBeNull();
    });

    it('rejects a validly-signed token with u (userId) of wrong type', () => {
      const body = b64(JSON.stringify({ u: 5, n: 'Ada', o: true, e: NOW + 3_600_000 }));
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, body), NOW)).toBeNull();
    });

    it('rejects a validly-signed token with e (expMs) of wrong type', () => {
      const body = b64(JSON.stringify({ u: 'u1', n: 'Ada', o: true, e: 'soon' }));
      expect(verifyPreviewSessionToken(SECRET, signRaw(SECRET, body), NOW)).toBeNull();
    });

    it('coerces o=1 to isOwner=false', () => {
      const body = b64(JSON.stringify({ u: 'u1', n: 'Ada', o: 1, e: NOW + 3_600_000 }));
      const result = verifyPreviewSessionToken(SECRET, signRaw(SECRET, body), NOW);
      expect(result).toEqual({ userId: 'u1', userName: 'Ada', isOwner: false, expMs: NOW + 3_600_000 });
    });

    it('coerces o="yes" to isOwner=false', () => {
      const body = b64(JSON.stringify({ u: 'u1', n: 'Ada', o: 'yes', e: NOW + 3_600_000 }));
      const result = verifyPreviewSessionToken(SECRET, signRaw(SECRET, body), NOW);
      expect(result).toEqual({ userId: 'u1', userName: 'Ada', isOwner: false, expMs: NOW + 3_600_000 });
    });

    it('coerces n=5 to userName=null', () => {
      const body = b64(JSON.stringify({ u: 'u1', n: 5, o: true, e: NOW + 3_600_000 }));
      const result = verifyPreviewSessionToken(SECRET, signRaw(SECRET, body), NOW);
      expect(result).toEqual({ userId: 'u1', userName: null, isOwner: true, expMs: NOW + 3_600_000 });
    });
  });
});
