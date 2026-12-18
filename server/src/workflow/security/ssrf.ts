import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';

/**
 * The narrow shape `resolveAndAssertExternal` actually uses (vs. the full
 * 5-overload `dns.lookup` signature). Defining this as a single-call signature
 * lets tests inject a simple async function without satisfying all overloads.
 */
export type SsrfLookupFn = (
  host: string,
  options: { all: true; verbatim?: boolean },
) => Promise<LookupAddress[]>;

export interface SsrfOptions {
  allowlist?: string[];
  /**
   * Injection point for tests: override the DNS lookup implementation.
   * Production code uses the real `node:dns/promises` lookup, narrowed
   * to the single overload we actually call.
   */
  lookupFn?: SsrfLookupFn;
}

export function isPrivateOrLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.endsWith('.internal')) return true;        // Fly + AWS
  if (h.endsWith('.local')) return true;           // mDNS

  const v = isIP(h);
  if (v === 4) return isPrivateV4(h);
  if (v === 6) return isPrivateV6(h);
  return false;
}

function isPrivateV4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => Number.isNaN(p))) return false;
  const [a, b] = parts;
  if (a === 10) return true;                                   // 10.0.0.0/8
  if (a === 127) return true;                                  // loopback
  if (a === 169 && b === 254) return true;                     // link-local + metadata
  if (a === 172 && b >= 16 && b <= 31) return true;            // 172.16.0.0/12
  if (a === 192 && b === 168) return true;                     // 192.168.0.0/16
  if (a === 0) return true;                                    // 0.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true;           // CGNAT 100.64.0.0/10
  return false;
}

function isPrivateV6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  // fc00::/7 ULA — first byte 0xfc or 0xfd
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  // fe80::/10 link-local — first 10 bits are 1111111010, so second hex digit is 8, 9, a, or b
  if (/^fe[89ab]/.test(lower)) return true;

  // IPv4-mapped IPv6 ::ffff:a.b.c.d — extract embedded IPv4 and re-check.
  // Form 1: dotted-quad — "::ffff:192.0.2.4"
  const v4MappedDotted = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4MappedDotted) return isPrivateV4(v4MappedDotted[1]);

  // Form 2: hex — "::ffff:0102:0304" — deny outright; decoding hex groups to
  // reconstruct an IPv4 is error-prone and this prefix has no legitimate public use.
  if (lower.startsWith('::ffff:')) return true;

  // IPv4-compatible IPv6 ::a.b.c.d (deprecated RFC 4291 §2.5.5.1). Same treatment.
  const v4CompatDotted = lower.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
  if (v4CompatDotted) return isPrivateV4(v4CompatDotted[1]);

  return false;
}

export function assertExternalHost(rawUrl: string, opts: SsrfOptions = {}): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`ssrf: invalid URL "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`ssrf: scheme "${parsed.protocol}" not allowed`);
  }
  // URL.hostname keeps brackets for IPv6 literals (e.g. "[::1]"); strip them
  // so isPrivateOrLocalHost receives a bare IP/hostname for isIP() to classify.
  const rawHost = parsed.hostname;
  const host = rawHost.startsWith('[') && rawHost.endsWith(']')
    ? rawHost.slice(1, -1)
    : rawHost;
  if (opts.allowlist?.includes(host)) return parsed;
  if (isPrivateOrLocalHost(host)) {
    throw new Error(`ssrf: host "${host}" is private/internal`);
  }
  return parsed;
}

/**
 * Resolves the hostname via DNS and validates that NO resolved IP is private,
 * in addition to the synchronous literal-IP and suffix checks in assertExternalHost.
 *
 * This catches attacks where `evil.example` is DNS-mapped to a private IP (e.g. 10.0.0.5)
 * that would pass the literal-hostname check but then connect internally via fetch.
 *
 * Caveats:
 * - Small TOCTOU window between `lookup()` here and the actual `fetch()` connect.
 *   Fully closing this requires a custom `lookup` callback in an http.Agent (Node
 *   internals) — left as future hardening. For V1.5, the literal-IP + DNS check
 *   covers the vast majority of real attacks.
 * - Uses a `lookupFn` injection point so tests can provide a fake resolver without
 *   brittle module-level mocking.
 */
export async function resolveAndAssertExternal(rawUrl: string, opts: SsrfOptions = {}): Promise<URL> {
  // Synchronous check first: catches literal private IPs, banned suffixes, bad schemes.
  const parsed = assertExternalHost(rawUrl, opts);
  const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;

  // If the host is allowlisted, trust it without DNS.
  if (opts.allowlist?.includes(host)) return parsed;

  // If already a literal IP address, assertExternalHost already validated it — no DNS needed.
  if (isIP(host) !== 0) return parsed;

  // Resolve hostname → IP(s) and validate each one.
  // Narrow the production `lookup` to the single overload we use.
  const lookupImpl: SsrfLookupFn =
    opts.lookupFn ?? ((h, o) => lookup(h, o));
  let resolved: LookupAddress[];
  try {
    resolved = await lookupImpl(host, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`ssrf: DNS lookup failed for "${host}": ${(err as Error).message}`);
  }

  for (const r of resolved) {
    if (isPrivateOrLocalHost(r.address)) {
      throw new Error(`ssrf: hostname "${host}" resolves to private IP ${r.address}`);
    }
  }

  return parsed;
}
