/**
 * Who is on the other end of a request — the client address the workspace's
 * IP allowlist is evaluated against.
 *
 * The workspace is reached four ways, and each has exactly ONE source it may
 * believe. Everything else a request says about its origin is attacker-chosen
 * text: a direct hit on the machine's public app hostname can send any `Fly-Client-IP`,
 * `CF-Connecting-IP` or `X-Forwarded-For` it likes. So a forwarding header is
 * read only from the peer that is known to set it, and in this order:
 *
 *   1. A valid `x-runhq-edge-client` signature → the address the preview edge
 *      (the preview-router Worker) signed. Cryptographic, so the peer does not
 *      matter: the Worker reaches us through the Fly proxy or a BYOD tunnel.
 *   2. Loopback peer carrying `cf-connecting-ip` → that header (cloudflared, the
 *      BYOD tunnel, connects from loopback and always sets it).
 *   3. Loopback peer carrying no forwarding header at all → a process inside
 *      this machine (the agent browser, the MCP shim, the CLI). It is inside
 *      the perimeter by definition: `internal`.
 *   4. On Fly, a peer in 172.16.0.0/12 (the Fly proxy, observed) → `fly-client-ip`.
 *   5. Anything else → the peer address itself.
 *
 * Strict throughout: a header that is repeated, holds a list, or is not exactly
 * one well-formed address yields an UNKNOWN address (`ip: null`), which no
 * allowlist entry matches — unknown fails closed, it never falls back to a
 * weaker source.
 */
import type { IncomingMessage } from 'node:http';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { ipMatchesAny, normalizeIp } from '@runhq/server-protocol';

/** Where a request came from, as far as the network policy is concerned. */
export type ClientOrigin =
  /** A client outside this machine; `ip` null when its address could not be established. */
  | { kind: 'client'; ip: string | null; via: ClientIpSource }
  /** A process inside this machine (loopback, no forwarding headers). */
  | { kind: 'internal' };

export type ClientIpSource = 'edge' | 'cloudflared' | 'fly-proxy' | 'peer';

/**
 * The network facts `AuthService.authenticate` judges a credential against.
 * Every call site must supply it — the type system is what guarantees no
 * authentication path silently skips the allowlist.
 */
export interface AuthNetworkContext {
  /** Canonical client address, or null when unknown. Ignored when `internal`. */
  clientIp: string | null;
  /** True for an in-machine caller, which the allowlist never applies to. */
  internal: boolean;
}

/** The context for a caller whose origin was never established: unknown, fails closed. */
export const UNKNOWN_NETWORK: AuthNetworkContext = Object.freeze({ clientIp: null, internal: false });

export function networkContextOfOrigin(origin: ClientOrigin): AuthNetworkContext {
  return origin.kind === 'internal'
    ? { clientIp: null, internal: true }
    : { clientIp: origin.ip, internal: false };
}

// ── Edge signature ──────────────────────────────────────────────────────────

export const EDGE_CLIENT_HEADER = 'x-runhq-edge-client';
export const PREVIEW_HOST_HEADER = 'x-runhq-preview-host';
/** How far an edge signature's timestamp may sit from our clock, either way. */
export const EDGE_SIGNATURE_MAX_SKEW_SECONDS = 30;

/** The exact bytes the preview edge signs. */
export function edgeClientSignedMessage(args: {
  unixSeconds: number;
  ip: string;
  host: string;
  method: string;
  pathAndQuery: string;
}): string {
  return `runhq-edge-client:v1\n${args.unixSeconds}\n${args.ip}\n${args.host}\n${args.method}\n${args.pathAndQuery}`;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * The client address the preview edge vouched for on this request, or null
 * when the header is absent, malformed, stale, signed by another key, or
 * signed for a different host / method / path. Never throws.
 */
export function verifyEdgeClientHeader(
  req: IncomingMessage,
  publicKey: KeyObject | null,
  nowMs: number,
): string | null {
  if (!publicKey) return null;
  const header = singleHeader(req, EDGE_CLIENT_HEADER);
  if (header === null) return null;

  const parts = header.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const [, tsText, ipB64, sigB64] = parts;
  if (!/^[0-9]{1,12}$/.test(tsText)) return null;
  if (!BASE64URL.test(ipB64) || !BASE64URL.test(sigB64)) return null;
  const unixSeconds = Number(tsText);
  if (Math.abs(nowMs / 1000 - unixSeconds) > EDGE_SIGNATURE_MAX_SKEW_SECONDS) return null;

  const signedIp = Buffer.from(ipB64, 'base64url').toString('utf8');
  const ip = normalizeIp(signedIp);
  if (!ip) return null;
  const signature = Buffer.from(sigB64, 'base64url');
  if (signature.length !== 64) return null;

  // The host the client addressed: what the Worker forwards in
  // `x-runhq-preview-host` (it cannot set Host), else Host itself (the BYOD
  // pass-through). Read from the RAW headers — server.ts later copies the
  // preview host onto `req.headers.host`.
  const host = hasHeader(req, PREVIEW_HOST_HEADER)
    ? singleHeader(req, PREVIEW_HOST_HEADER)
    : singleHeader(req, 'host');
  if (!host || !req.method || !req.url) return null;
  // The edge signs the WHATWG form (`pathname + search`), which normalises
  // the target (a bare trailing `?` disappears, dot segments resolve…).
  // Rebuild it the same way, or such requests would never verify.
  let pathAndQuery: string;
  try {
    const target = new URL(req.url, 'http://edge.invalid');
    pathAndQuery = target.pathname + target.search;
  } catch {
    return null;
  }

  const message = edgeClientSignedMessage({
    unixSeconds,
    ip: signedIp,
    host,
    method: req.method.toUpperCase(),
    pathAndQuery,
  });
  try {
    return verify(null, Buffer.from(message, 'utf8'), publicKey, signature) ? ip : null;
  } catch {
    return null;
  }
}

/** Parse the edge's Ed25519 public key; null (with a warning) when unusable. */
export function parseEdgePublicKey(pem: string | null | undefined): KeyObject | null {
  if (!pem) return null;
  try {
    const key = createPublicKey(pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      console.warn(`[NetworkPolicy] edge client-IP key is ${key.asymmetricKeyType}, not ed25519 — ignored`);
      return null;
    }
    return key;
  } catch (err) {
    console.warn('[NetworkPolicy] edge client-IP public key unparseable — ignored:', err instanceof Error ? err.message : err);
    return null;
  }
}

// ── Resolution ──────────────────────────────────────────────────────────────

// Each request's resolved origin, readable by code that only holds the request.
const recorded = new WeakMap<IncomingMessage, ClientOrigin>();

/** Fly's proxy reaches the machine from here (observed 172.16.13.106 → :61987). */
const FLY_PROXY_PEERS = ['172.16.0.0/12'];
const LOOPBACK = ['127.0.0.0/8', '::1'];

/**
 * Headers that mean "this request was relayed for someone else". A loopback
 * peer carrying any of them is a relay, not an in-machine process, and is not
 * exempt.
 */
const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-real-ip',
  'true-client-ip',
  'cf-connecting-ip',
  'fly-client-ip',
  EDGE_CLIENT_HEADER,
  PREVIEW_HOST_HEADER,
];

export interface ClientIpEnvironment {
  /** Running on a Fly machine (`FLY_MACHINE_ID` set) — enables step 4. */
  onFly: boolean;
  /** The preview edge's verification key, when known. */
  edgePublicKey: KeyObject | null;
  nowMs: number;
}

/** Resolve one request's origin. Pure; see the module doc for the order. */
export function resolveClientOrigin(req: IncomingMessage, env: ClientIpEnvironment): ClientOrigin {
  const edgeIp = verifyEdgeClientHeader(req, env.edgePublicKey, env.nowMs);
  if (edgeIp) return { kind: 'client', ip: edgeIp, via: 'edge' };

  const peer = normalizeIp(req.socket?.remoteAddress ?? '');
  if (peer && ipMatchesAny(peer, LOOPBACK)) {
    if (hasHeader(req, 'cf-connecting-ip')) {
      return { kind: 'client', ip: singleAddressHeader(req, 'cf-connecting-ip'), via: 'cloudflared' };
    }
    if (!FORWARDING_HEADERS.some((name) => hasHeader(req, name))) return { kind: 'internal' };
    // A loopback relay that is not cloudflared: whatever it relays for is
    // unknown to us. The peer address (loopback) matches no allowlist.
    return { kind: 'client', ip: peer, via: 'peer' };
  }

  if (env.onFly && peer && ipMatchesAny(peer, FLY_PROXY_PEERS)) {
    return { kind: 'client', ip: singleAddressHeader(req, 'fly-client-ip'), via: 'fly-proxy' };
  }

  return { kind: 'client', ip: peer, via: 'peer' };
}

/**
 * Resolves and remembers each request's origin. The ingress gate resolves
 * every request before any handler runs (handlers rewrite `Host` and `url`),
 * and everything downstream — auth, the preview proxy, the WebSocket servers —
 * reads the remembered answer for the same `IncomingMessage`.
 */
export class ClientIpResolver {
  constructor(
    private readonly env: {
      onFly: boolean;
      edgePublicKey: () => KeyObject | null;
      now?: () => number;
    },
  ) {}

  resolve(req: IncomingMessage): ClientOrigin {
    const known = recorded.get(req);
    if (known) return known;
    const origin = resolveClientOrigin(req, {
      onFly: this.env.onFly,
      edgePublicKey: this.env.edgePublicKey(),
      nowMs: (this.env.now ?? Date.now)(),
    });
    recorded.set(req, origin);
    return origin;
  }
}

/** The origin the ingress gate resolved for `req`, if it ran. */
export function originOf(req: IncomingMessage | undefined | null): ClientOrigin | undefined {
  return req ? recorded.get(req) : undefined;
}

/**
 * The network context of a request for `AuthService.authenticate`. A request
 * the ingress never saw (a unit test, a synthetic request) is UNKNOWN — which
 * refuses wherever a restriction applies and changes nothing where none does.
 */
export function networkContextOf(req: IncomingMessage | undefined | null): AuthNetworkContext {
  const origin = originOf(req);
  return origin ? networkContextOfOrigin(origin) : UNKNOWN_NETWORK;
}

// ── Header helpers ──────────────────────────────────────────────────────────

function hasHeader(req: IncomingMessage, name: string): boolean {
  const raw = req.rawHeaders ?? [];
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === name) return true;
  }
  return false;
}

/**
 * The value of a header sent exactly once, from the raw header list (so a
 * handler rewriting `req.headers` later cannot change the answer). Null when
 * absent or repeated.
 */
function singleHeader(req: IncomingMessage, name: string): string | null {
  const raw = req.rawHeaders ?? [];
  let value: string | null = null;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() !== name) continue;
    if (value !== null) return null;
    value = raw[i + 1] ?? '';
  }
  return value;
}

/** A header that must hold exactly one address; anything else is unknown. */
function singleAddressHeader(req: IncomingMessage, name: string): string | null {
  const value = singleHeader(req, name);
  if (value === null || value.includes(',')) return null;
  return normalizeIp(value);
}
