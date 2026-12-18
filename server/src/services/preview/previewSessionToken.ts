/**
 * Preview session token — the credential the preview proxy stores in the
 * browser once a workspace session has been proven.
 *
 * Why this exists: the preview cookie used to hold the user's *workspace
 * session JWT* (`scope: 'server:connect'`), the same credential the client
 * uses to connect to the workspace. Anything that got hold of it held the
 * user's workspace access. This token grants one thing — viewing previews on
 * the workspace that minted it — and nothing else.
 *
 * Signed with `deriveSharedKey(SERVER_TOKEN)`, which is per-workspace, so a
 * token minted by one workspace is not even verifiable by another. That limits
 * blast radius; it does NOT stop replay against the minting workspace, which is
 * why cross-tenant delivery-prevention lives in the Cloudflare Worker.
 *
 * Format: `rhqpv1.<base64url(JSON claims)>.<HMAC-SHA256>`
 * base64url contains no `.`, so the three segments are unambiguous, and the
 * `rhqpv1.` prefix makes the token recognisable without parsing.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WorkspaceNetworkClaim } from '@runhq/server-protocol';
import type { NetworkCredential } from '../../auth/accessPolicy.js';

export const PREVIEW_SESSION_TOKEN_PREFIX = 'rhqpv1.';

export interface PreviewSessionClaims {
  userId: string;
  userName: string | null;
  isOwner: boolean;
  /** Absolute epoch-ms expiry. Copied from the session that minted it. */
  expMs: number;
  /**
   * The network clause of the session that minted it (its `net` claim), so the
   * derived credential is held to the same allowlist snapshot — and the same
   * bypass expiry — as the session it came from. Absent ⇒ that session had none.
   */
  net?: WorkspaceNetworkClaim;
  /**
   * When the session that minted it was issued (epoch ms), so the derived
   * credential dies with that session when its holder signs out of all
   * devices. Absent on tokens minted before it was carried ⇒ issue time
   * unknown, which a sign-out cutoff refuses.
   */
  issuedAtMs?: number;
  /**
   * The local session it was derived from (RunHQ Community), so it ends the
   * moment that session does: sign-out, revocation, a password change
   * (`AccessPolicy.addSessionSource`). Absent on cloud tokens, whose sessions
   * end by the sign-out cutoff above.
   */
  sessionId?: string;
  /**
   * The one preview port it opens. Absent: every port of the workspace that
   * minted it (cloud tokens, whose cookie the edge shares across a
   * workspace's ports).
   */
  port?: number;
}

interface WireClaims {
  u: string;
  n: string | null;
  o: boolean;
  e: number;
  w?: WorkspaceNetworkClaim;
  i?: number;
  s?: string;
  p?: number;
}

/** The credential a preview session token stands for, as the live policy judges it. */
export function previewCredential(claims: PreviewSessionClaims): NetworkCredential {
  return {
    userId: claims.userId,
    ...(claims.net && { net: claims.net }),
    ...(claims.issuedAtMs !== undefined && { issuedAtMs: claims.issuedAtMs }),
    ...(claims.sessionId !== undefined && { sessionId: claims.sessionId }),
  };
}

/** Whether `claims` may open preview port `port`: a port-bound token opens its own port only. */
export function previewClaimsOpenPort(claims: PreviewSessionClaims, port: number): boolean {
  return claims.port === undefined || claims.port === port;
}

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function signPreviewSessionToken(secret: string, claims: PreviewSessionClaims): string {
  const wire: WireClaims = {
    u: claims.userId,
    n: claims.userName,
    o: claims.isOwner,
    e: claims.expMs,
    ...(claims.net && { w: claims.net }),
    ...(claims.issuedAtMs !== undefined && { i: claims.issuedAtMs }),
    ...(claims.sessionId !== undefined && { s: claims.sessionId }),
    ...(claims.port !== undefined && { p: claims.port }),
  };
  const body = Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url');
  const payload = `${PREVIEW_SESSION_TOKEN_PREFIX}${body}`;
  return `${payload}.${sign(secret, payload)}`;
}

/** Claims when the token is well-formed, correctly signed and unexpired; null otherwise. */
export function verifyPreviewSessionToken(
  secret: string,
  token: string,
  nowMs: number,
): PreviewSessionClaims | null {
  if (!token.startsWith(PREVIEW_SESSION_TOKEN_PREFIX)) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, body, providedSig] = parts;
  if (!body || !providedSig) return null;

  const expectedSig = sign(secret, `${PREVIEW_SESSION_TOKEN_PREFIX}${body}`);
  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  let wire: WireClaims;
  try {
    wire = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as WireClaims;
  } catch {
    return null;
  }
  if (typeof wire?.u !== 'string' || typeof wire?.e !== 'number') return null;
  if (!Number.isFinite(wire.e) || wire.e < nowMs) return null;

  return {
    userId: wire.u,
    userName: typeof wire.n === 'string' ? wire.n : null,
    isOwner: wire.o === true,
    expMs: wire.e,
    // Signed by this workspace, so well-formed in practice; a `w` that is
    // present but not an object must still narrow access, never drop it.
    ...(wire.w !== undefined && {
      net: wire.w && typeof wire.w === 'object' ? wire.w : { v: 1 as const, allow: [] },
    }),
    ...(typeof wire.i === 'number' && Number.isFinite(wire.i) && { issuedAtMs: wire.i }),
    ...(typeof wire.s === 'string' && { sessionId: wire.s }),
    // Signed by this server, so well-formed in practice; a `p` that is present but not a port opens no port.
    ...(wire.p !== undefined && { port: Number.isInteger(wire.p) ? wire.p : -1 }),
  };
}
