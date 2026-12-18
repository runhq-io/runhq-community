import { describe, it, expect } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  ClientIpResolver,
  EDGE_CLIENT_HEADER,
  edgeClientSignedMessage,
  networkContextOf,
  parseEdgePublicKey,
  resolveClientOrigin,
  verifyEdgeClientHeader,
  UNKNOWN_NETWORK,
} from './clientIp.js';
import { req } from './clientIp.testing.js';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

const edgeKeys = generateKeyPairSync('ed25519');
const otherKeys = generateKeyPairSync('ed25519');

function edgeHeader(args: {
  ip: string;
  host: string;
  method?: string;
  path?: string;
  ts?: number;
  key?: KeyObject;
}): string {
  const ts = args.ts ?? NOW_S;
  const message = edgeClientSignedMessage({
    unixSeconds: ts,
    ip: args.ip,
    host: args.host,
    method: args.method ?? 'GET',
    pathAndQuery: args.path ?? '/app?x=1',
  });
  const sig = sign(null, Buffer.from(message, 'utf8'), args.key ?? edgeKeys.privateKey);
  return `v1.${ts}.${Buffer.from(args.ip, 'utf8').toString('base64url')}.${sig.toString('base64url')}`;
}

const FLY = { onFly: true, edgePublicKey: edgeKeys.publicKey, nowMs: NOW_MS };
const OFF_FLY = { onFly: false, edgePublicKey: edgeKeys.publicKey, nowMs: NOW_MS };

describe('resolveClientOrigin — each ingress', () => {
  it('Fly proxy peer → Fly-Client-IP', () => {
    const origin = resolveClientOrigin(req({ peer: '172.16.13.106', headers: [['Fly-Client-IP', '198.51.100.7']] }), FLY);
    expect(origin).toEqual({ kind: 'client', ip: '198.51.100.7', via: 'fly-proxy' });
  });

  it('Fly proxy peer seen through a dual-stack socket (::ffff:) is still the proxy', () => {
    const origin = resolveClientOrigin(req({ peer: '::ffff:172.19.0.4', headers: [['fly-client-ip', '2001:db8::1']] }), FLY);
    expect(origin).toEqual({ kind: 'client', ip: '2001:db8::1', via: 'fly-proxy' });
  });

  it('Fly proxy peer without Fly-Client-IP → unknown (never the proxy address)', () => {
    expect(resolveClientOrigin(req({ peer: '172.16.13.106' }), FLY)).toEqual({ kind: 'client', ip: null, via: 'fly-proxy' });
  });

  it('BYOD cloudflared (loopback + CF-Connecting-IP) → CF-Connecting-IP', () => {
    const origin = resolveClientOrigin(req({ peer: '127.0.0.1', headers: [['CF-Connecting-IP', '203.0.113.9']] }), OFF_FLY);
    expect(origin).toEqual({ kind: 'client', ip: '203.0.113.9', via: 'cloudflared' });
  });

  it('loopback with no forwarding header → an in-machine process', () => {
    expect(resolveClientOrigin(req({ peer: '127.0.0.1', headers: [['Host', 'localhost:3001']] }), FLY)).toEqual({ kind: 'internal' });
    expect(resolveClientOrigin(req({ peer: '::1' }), FLY)).toEqual({ kind: 'internal' });
    expect(resolveClientOrigin(req({ peer: '::ffff:127.0.0.1' }), FLY)).toEqual({ kind: 'internal' });
  });

  it('a loopback relay that is not cloudflared is NOT in-machine', () => {
    const origin = resolveClientOrigin(req({ peer: '127.0.0.1', headers: [['X-Forwarded-For', '198.51.100.7']] }), FLY);
    expect(origin).toEqual({ kind: 'client', ip: '127.0.0.1', via: 'peer' });
  });

  it('anything else (local Docker dev, direct peers) → the peer address', () => {
    expect(resolveClientOrigin(req({ peer: '172.17.0.1' }), OFF_FLY)).toEqual({ kind: 'client', ip: '172.17.0.1', via: 'peer' });
    expect(resolveClientOrigin(req({ peer: '198.51.100.7' }), FLY)).toEqual({ kind: 'client', ip: '198.51.100.7', via: 'peer' });
  });

  it('Fly 6PN private traffic (fdaa::/16) is judged by its own address', () => {
    const origin = resolveClientOrigin(req({ peer: 'fdaa:0:1::3', headers: [['Fly-Client-IP', '198.51.100.7']] }), FLY);
    expect(origin).toEqual({ kind: 'client', ip: 'fdaa:0:1::3', via: 'peer' });
  });

  it('no peer address at all → unknown', () => {
    expect(resolveClientOrigin(req({ peer: undefined }), FLY)).toEqual({ kind: 'client', ip: null, via: 'peer' });
  });
});

describe('resolveClientOrigin — forged headers from the wrong peer', () => {
  it('Fly-Client-IP from a direct (non-proxy) peer is ignored', () => {
    const origin = resolveClientOrigin(req({ peer: '198.51.100.66', headers: [['Fly-Client-IP', '10.0.0.1']] }), FLY);
    expect(origin).toEqual({ kind: 'client', ip: '198.51.100.66', via: 'peer' });
  });

  it('Fly-Client-IP is not trusted off Fly, even from a 172.16/12 peer', () => {
    const origin = resolveClientOrigin(req({ peer: '172.17.0.1', headers: [['Fly-Client-IP', '10.0.0.1']] }), OFF_FLY);
    expect(origin).toEqual({ kind: 'client', ip: '172.17.0.1', via: 'peer' });
  });

  it('CF-Connecting-IP from a non-loopback peer is ignored (direct hit on the Fly host)', () => {
    const origin = resolveClientOrigin(
      req({ peer: '172.16.13.106', headers: [['Fly-Client-IP', '198.51.100.66'], ['CF-Connecting-IP', '10.0.0.1']] }),
      FLY,
    );
    expect(origin).toEqual({ kind: 'client', ip: '198.51.100.66', via: 'fly-proxy' });
  });

  it('X-Forwarded-For / X-RunHQ-Client-IP are never read', () => {
    const origin = resolveClientOrigin(
      req({ peer: '198.51.100.66', headers: [['X-Forwarded-For', '10.0.0.1'], ['X-RunHQ-Client-IP', '10.0.0.1'], ['X-Real-IP', '10.0.0.1']] }),
      FLY,
    );
    expect(origin).toEqual({ kind: 'client', ip: '198.51.100.66', via: 'peer' });
  });

  it('a repeated or list-valued trusted header is unknown, never "the first one"', () => {
    const repeated = req({ peer: '172.16.0.9', headers: [['Fly-Client-IP', '198.51.100.7'], ['Fly-Client-IP', '10.0.0.1']] });
    expect(resolveClientOrigin(repeated, FLY)).toEqual({ kind: 'client', ip: null, via: 'fly-proxy' });
    const list = req({ peer: '127.0.0.1', headers: [['CF-Connecting-IP', '10.0.0.1, 198.51.100.7']] });
    expect(resolveClientOrigin(list, OFF_FLY)).toEqual({ kind: 'client', ip: null, via: 'cloudflared' });
  });

  it('a trusted header that is not one well-formed address is unknown', () => {
    for (const bad of ['', 'localhost', '010.1.1.1', '192.0.2.4:5678', 'fe80::1%eth0']) {
      const r = req({ peer: '172.16.0.9', headers: [['Fly-Client-IP', bad]] });
      expect(resolveClientOrigin(r, FLY)).toEqual({ kind: 'client', ip: null, via: 'fly-proxy' });
    }
  });

  it('normalizes what it trusts (IPv4-mapped collapses, IPv6 is canonical)', () => {
    const mapped = req({ peer: '172.16.0.9', headers: [['Fly-Client-IP', '::ffff:198.51.100.7']] });
    expect(resolveClientOrigin(mapped, FLY)).toMatchObject({ ip: '198.51.100.7' });
    const v6 = req({ peer: '172.16.0.9', headers: [['Fly-Client-IP', '2001:DB8:0:0:0:0:0:1']] });
    expect(resolveClientOrigin(v6, FLY)).toMatchObject({ ip: '2001:db8::1' });
  });
});

describe('x-runhq-edge-client (preview edge signature)', () => {
  const host = '3000-abc.preview.example.test';
  const signedReq = (header: string, over: { method?: string; url?: string; host?: string; previewHost?: string | null } = {}) =>
    req({
      peer: '172.16.0.9',
      method: over.method ?? 'GET',
      url: over.url ?? '/app?x=1',
      headers: [
        ['Host', over.host ?? 'tenant.example.test'],
        ...(over.previewHost === null ? [] : [['X-RunHQ-Preview-Host', over.previewHost ?? host] as [string, string]]),
        ['Fly-Client-IP', '203.0.113.1'], // the Worker's address, as Fly sees it
        [EDGE_CLIENT_HEADER, header],
      ],
    });

  it('a valid signature yields the signed address, over the Fly proxy\'s view', () => {
    const r = signedReq(edgeHeader({ ip: '198.51.100.7', host }));
    expect(resolveClientOrigin(r, FLY)).toEqual({ kind: 'client', ip: '198.51.100.7', via: 'edge' });
  });

  it('verifies against Host when there is no preview-host header (BYOD pass-through)', () => {
    const r = req({
      peer: '127.0.0.1',
      url: '/app?x=1',
      headers: [['Host', host], ['CF-Connecting-IP', '203.0.113.1'], [EDGE_CLIENT_HEADER, edgeHeader({ ip: '2001:db8::7', host })]],
    });
    expect(resolveClientOrigin(r, OFF_FLY)).toEqual({ kind: 'client', ip: '2001:db8::7', via: 'edge' });
  });

  it('honours ±30s of clock skew and no more', () => {
    expect(verifyEdgeClientHeader(signedReq(edgeHeader({ ip: '198.51.100.7', host, ts: NOW_S - 30 })), edgeKeys.publicKey, NOW_MS)).toBe('198.51.100.7');
    expect(verifyEdgeClientHeader(signedReq(edgeHeader({ ip: '198.51.100.7', host, ts: NOW_S + 30 })), edgeKeys.publicKey, NOW_MS)).toBe('198.51.100.7');
    expect(verifyEdgeClientHeader(signedReq(edgeHeader({ ip: '198.51.100.7', host, ts: NOW_S - 31 })), edgeKeys.publicKey, NOW_MS)).toBeNull();
    expect(verifyEdgeClientHeader(signedReq(edgeHeader({ ip: '198.51.100.7', host, ts: NOW_S + 31 })), edgeKeys.publicKey, NOW_MS)).toBeNull();
  });

  it('is bound to the host, method and path+query it was signed for', () => {
    const header = edgeHeader({ ip: '198.51.100.7', host });
    expect(verifyEdgeClientHeader(signedReq(header, { previewHost: '3000-other.preview.example.test' }), edgeKeys.publicKey, NOW_MS)).toBeNull();
    expect(verifyEdgeClientHeader(signedReq(header, { method: 'POST' }), edgeKeys.publicKey, NOW_MS)).toBeNull();
    expect(verifyEdgeClientHeader(signedReq(header, { url: '/app?x=2' }), edgeKeys.publicKey, NOW_MS)).toBeNull();
    expect(verifyEdgeClientHeader(signedReq(header, { url: '/admin' }), edgeKeys.publicKey, NOW_MS)).toBeNull();
    // Moving the signed host from preview-host to Host does not help either.
    expect(verifyEdgeClientHeader(signedReq(header, { previewHost: null, host: 'tenant.example.test' }), edgeKeys.publicKey, NOW_MS)).toBeNull();
  });

  it('refuses another key, a tampered address, and garbage', () => {
    expect(verifyEdgeClientHeader(signedReq(edgeHeader({ ip: '198.51.100.7', host, key: otherKeys.privateKey })), edgeKeys.publicKey, NOW_MS)).toBeNull();
    const [v, ts, , sig] = edgeHeader({ ip: '198.51.100.7', host }).split('.');
    const swapped = `${v}.${ts}.${Buffer.from('10.0.0.1').toString('base64url')}.${sig}`;
    expect(verifyEdgeClientHeader(signedReq(swapped), edgeKeys.publicKey, NOW_MS)).toBeNull();
    for (const junk of ['', 'v1', 'v2.a.b.c', `v1.${NOW_S}.!!.!!`, `v1.${NOW_S}.${Buffer.from('nope').toString('base64url')}.AAAA`]) {
      expect(verifyEdgeClientHeader(signedReq(junk), edgeKeys.publicKey, NOW_MS)).toBeNull();
    }
  });

  it('refuses a repeated edge header', () => {
    const header = edgeHeader({ ip: '198.51.100.7', host });
    const r = req({ peer: '172.16.0.9', url: '/app?x=1', headers: [['X-RunHQ-Preview-Host', host], [EDGE_CLIENT_HEADER, header], [EDGE_CLIENT_HEADER, header]] });
    expect(verifyEdgeClientHeader(r, edgeKeys.publicKey, NOW_MS)).toBeNull();
  });

  it('without a configured key nothing verifies, and resolution falls through to the transport', () => {
    const r = signedReq(edgeHeader({ ip: '198.51.100.7', host }));
    expect(resolveClientOrigin(r, { ...FLY, edgePublicKey: null })).toEqual({ kind: 'client', ip: '203.0.113.1', via: 'fly-proxy' });
  });

  it('a forged (invalid) edge header from a direct client falls through to its real address', () => {
    const r = req({ peer: '198.51.100.66', url: '/', headers: [[EDGE_CLIENT_HEADER, edgeHeader({ ip: '10.0.0.1', host, key: otherKeys.privateKey })]] });
    expect(resolveClientOrigin(r, FLY)).toEqual({ kind: 'client', ip: '198.51.100.66', via: 'peer' });
  });

  it('a loopback request carrying the edge header is not an in-machine one', () => {
    const r = req({ peer: '127.0.0.1', headers: [[EDGE_CLIENT_HEADER, 'v1.garbage']] });
    expect(resolveClientOrigin(r, FLY)).toEqual({ kind: 'client', ip: '127.0.0.1', via: 'peer' });
  });

  it('parseEdgePublicKey accepts the PEM (escaped newlines too) and rejects non-Ed25519 keys', () => {
    const pem = edgeKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(parseEdgePublicKey(pem)?.asymmetricKeyType).toBe('ed25519');
    expect(parseEdgePublicKey(pem.replace(/\n/g, '\\n'))?.asymmetricKeyType).toBe('ed25519');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(parseEdgePublicKey(rsa)).toBeNull();
    expect(parseEdgePublicKey('not a key')).toBeNull();
    expect(parseEdgePublicKey(null)).toBeNull();
  });
});

describe('ClientIpResolver', () => {
  it('resolves once per request and survives later header/url rewrites', () => {
    const resolver = new ClientIpResolver({ onFly: true, edgePublicKey: () => null, now: () => NOW_MS });
    const r = req({ peer: '172.16.0.9', headers: [['Fly-Client-IP', '198.51.100.7']] });
    expect(networkContextOf(r)).toEqual(UNKNOWN_NETWORK);
    resolver.resolve(r);
    r.headers['fly-client-ip'] = '10.0.0.1';
    r.url = '/rewritten';
    expect(resolver.resolve(r)).toEqual({ kind: 'client', ip: '198.51.100.7', via: 'fly-proxy' });
    expect(networkContextOf(r)).toEqual({ clientIp: '198.51.100.7', internal: false });
  });

  it('reports in-machine callers as internal', () => {
    const resolver = new ClientIpResolver({ onFly: true, edgePublicKey: () => null });
    const r = req({ peer: '127.0.0.1' });
    resolver.resolve(r);
    expect(networkContextOf(r)).toEqual({ clientIp: null, internal: true });
  });

  it('a request the ingress never saw is UNKNOWN', () => {
    expect(networkContextOf(undefined)).toEqual({ clientIp: null, internal: false });
    expect(networkContextOf(req({ peer: '127.0.0.1' }))).toEqual({ clientIp: null, internal: false });
  });
});

it('parseEdgePublicKey output verifies what the matching private key signed', () => {
  const pem = edgeKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const key = parseEdgePublicKey(pem);
  const host = 'h.example';
  const r = req({ peer: '172.16.0.9', url: '/', headers: [['Host', host], [EDGE_CLIENT_HEADER, edgeHeader({ ip: '198.51.100.7', host, path: '/' })]] });
  expect(verifyEdgeClientHeader(r, key, NOW_MS)).toBe('198.51.100.7');
});

