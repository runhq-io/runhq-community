/**
 * Network policy: the IP-allowlist language shared by the BE (which stores and
 * evaluates it), the workspace server (which enforces the snapshot carried in
 * its session tokens) and the clients (which validate what an admin types and
 * render the "your IP is blocked" screen).
 *
 * The RunHQ cloud API keeps a byte-identical copy of this file, and a test
 * there fails if the two drift.
 *
 * Deliberately dependency-free and BigInt-free (the BE compiles to ES2017):
 * addresses are byte arrays, and matching is a prefix comparison over bytes.
 *
 * ## Strictness is the point
 *
 * Every parser here REJECTS rather than guesses. An allowlist that silently
 * widens what an admin typed is a hole:
 *   - `10.0.0.5/24` is refused (host bits set) instead of being masked to
 *     `10.0.0.0/24` — the admin may have meant the single host.
 *   - Octets with leading zeros (`010.1.1.1`) are refused: some stacks read
 *     them as octal, so the same text names two different hosts.
 *   - `/0` is refused: it is "allow everyone", which is "allowlist off" while
 *     claiming to be on.
 *   - IPv6 zone ids (`fe80::1%eth0`) are refused: they are link-local and
 *     never a public client address.
 * IPv4-mapped IPv6 (`::ffff:203.0.113.7`) is normalised to plain IPv4 so a
 * dual-stack listener cannot present one host under two spellings.
 */

export type IpFamily = 4 | 6;

export interface ParsedIp {
  family: IpFamily;
  /** 4 bytes for IPv4, 16 for IPv6. */
  bytes: number[];
}

export interface ParsedCidr {
  family: IpFamily;
  bytes: number[];
  prefix: number;
}

/** Most entries one workspace may carry. Bounded so evaluation stays cheap. */
export const MAX_IP_ALLOWLIST_ENTRIES = 200;
/** Longest label an admin may attach to an entry ("Office VPN"). */
export const MAX_IP_ALLOWLIST_LABEL_LENGTH = 80;

/** The error code every RunHQ surface uses when a request's IP is refused. */
export const IP_NOT_ALLOWED = 'IP_NOT_ALLOWED' as const;

function parseIpv4Bytes(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

function parseIpv6Bytes(text: string): number[] | null {
  if (text.length === 0 || text.length > 45) return null;
  if (text.includes('%')) return null;
  let body = text;
  // An embedded IPv4 tail (`::ffff:192.0.2.4`, `64:ff9b::192.0.2.4`) is the last
  // two 16-bit groups written in dotted form — rewrite it as hex and parse the
  // result as plain IPv6.
  const lastColon = text.lastIndexOf(':');
  if (text.indexOf('.', lastColon) !== -1) {
    const v4 = parseIpv4Bytes(text.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    body = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColon = body.indexOf('::');
  if (doubleColon !== -1 && body.indexOf('::', doubleColon + 1) !== -1) return null;

  const parseGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  let groups: number[];
  if (doubleColon !== -1) {
    const left = parseGroups(body.slice(0, doubleColon));
    const right = parseGroups(body.slice(doubleColon + 2));
    if (!left || !right) return null;
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    groups = [...left, ...new Array<number>(fill).fill(0), ...right];
  } else {
    const all = parseGroups(body);
    if (!all) return null;
    groups = all;
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  return bytes;
}

function isV4Mapped(bytes: number[]): boolean {
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/**
 * Parse a single IP address. Returns null for anything that is not exactly one
 * well-formed IPv4 or IPv6 address. IPv4-mapped IPv6 comes back as IPv4.
 */
export function parseIp(input: string): ParsedIp | null {
  const text = input.trim();
  if (text.includes(':')) {
    const bytes = parseIpv6Bytes(text);
    if (!bytes) return null;
    if (isV4Mapped(bytes)) return { family: 4, bytes: bytes.slice(12) };
    return { family: 6, bytes };
  }
  const bytes = parseIpv4Bytes(text);
  return bytes ? { family: 4, bytes } : null;
}

/** Canonical text form: dotted quad, or RFC 5952 IPv6 (lowercase, longest zero run compressed). */
export function formatIp(ip: ParsedIp): string {
  if (ip.family === 4) return ip.bytes.join('.');
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((ip.bytes[i] << 8) | ip.bytes[i + 1]);
  // Longest run of 2+ zero groups (first one wins on ties).
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart === -1) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

/** Canonical text for an address string, or null when it is not one address. */
export function normalizeIp(input: string): string | null {
  const ip = parseIp(input);
  return ip ? formatIp(ip) : null;
}

export type CidrParseResult =
  | { ok: true; cidr: ParsedCidr; canonical: string }
  | { ok: false; error: string };

/**
 * Parse an allowlist entry: a single address (`203.0.113.7`, `2001:db8::1`) or
 * a CIDR block (`203.0.113.0/24`, `2001:db8::/48`). Errors are written for the
 * admin who typed the value.
 */
export function parseCidr(input: string): CidrParseResult {
  const text = input.trim();
  if (text === '') return { ok: false, error: 'Enter an IP address or CIDR range.' };
  const slash = text.indexOf('/');
  const addrText = slash === -1 ? text : text.slice(0, slash);
  const ip = parseIp(addrText);
  if (!ip) return { ok: false, error: `"${addrText}" is not a valid IP address.` };
  const maxPrefix = ip.family === 4 ? 32 : 128;
  let prefix = maxPrefix;
  if (slash !== -1) {
    const prefixText = text.slice(slash + 1);
    if (!/^[0-9]{1,3}$/.test(prefixText) || (prefixText.length > 1 && prefixText.startsWith('0'))) {
      return { ok: false, error: `"/${prefixText}" is not a valid prefix length.` };
    }
    prefix = Number(prefixText);
    // A mapped address written with an IPv6 prefix (`::ffff:192.0.2.0/120`)
    // describes the IPv4 block under it.
    if (ip.family === 4 && addrText.includes(':')) {
      if (prefix < 96 || prefix > 128) {
        return { ok: false, error: `"/${prefixText}" is not a valid prefix for an IPv4-mapped address.` };
      }
      prefix -= 96;
    }
    if (prefix > maxPrefix) {
      return { ok: false, error: `IPv${ip.family} prefixes go up to /${maxPrefix}.` };
    }
  }
  if (prefix === 0) {
    return { ok: false, error: 'A /0 range allows every address — turn the allowlist off instead.' };
  }
  const cidr: ParsedCidr = { family: ip.family, bytes: ip.bytes, prefix };
  if (!hostBitsClear(cidr)) {
    const network = formatIp({ family: ip.family, bytes: maskBytes(ip.bytes, prefix) });
    return {
      ok: false,
      error: `${text} has host bits set — use ${network}/${prefix} for the range, or ${formatIp(ip)} for the single address.`,
    };
  }
  return { ok: true, cidr, canonical: formatCidr(cidr) };
}

function maskBytes(bytes: number[], prefix: number): number[] {
  return bytes.map((b, i) => {
    const bitsHere = Math.max(0, Math.min(8, prefix - i * 8));
    const mask = bitsHere === 0 ? 0 : (0xff << (8 - bitsHere)) & 0xff;
    return b & mask;
  });
}

function hostBitsClear(cidr: ParsedCidr): boolean {
  const masked = maskBytes(cidr.bytes, cidr.prefix);
  return masked.every((b, i) => b === cidr.bytes[i]);
}

/** Canonical CIDR text. Single hosts render without a prefix (`203.0.113.7`). */
export function formatCidr(cidr: ParsedCidr): string {
  const addr = formatIp({ family: cidr.family, bytes: cidr.bytes });
  const max = cidr.family === 4 ? 32 : 128;
  return cidr.prefix === max ? addr : `${addr}/${cidr.prefix}`;
}

/** Whether `ip` falls inside `cidr`. Families never cross-match. */
export function cidrContains(cidr: ParsedCidr, ip: ParsedIp): boolean {
  if (cidr.family !== ip.family) return false;
  const masked = maskBytes(ip.bytes, cidr.prefix);
  return masked.every((b, i) => b === cidr.bytes[i]);
}

/**
 * Whether the address text matches any entry. Unparseable addresses (including
 * the empty/unknown address of a request whose origin could not be
 * established) match NOTHING — the policy fails closed. Unparseable entries are
 * skipped; they cannot be stored, so one here means corruption, and skipping
 * can only narrow access.
 */
export function ipMatchesAny(ipText: string | null | undefined, entries: readonly string[]): boolean {
  if (!ipText) return false;
  const ip = parseIp(ipText);
  if (!ip) return false;
  for (const entry of entries) {
    const parsed = parseCidr(entry);
    if (parsed.ok && cidrContains(parsed.cidr, ip)) return true;
  }
  return false;
}

// ── Wire shapes ─────────────────────────────────────────────────────────────

/** A workspace named in an IP refusal, so the user knows whose policy it is. */
export interface IpBlockedWorkspace {
  id: string;
  name: string;
}

/**
 * The body of every IP refusal (HTTP 403, and the reason of WebSocket close
 * 4403). `ip` is the address RunHQ saw — the one an admin must add — or null
 * when the request's origin could not be established at all.
 */
export interface IpNotAllowedBody {
  error: typeof IP_NOT_ALLOWED;
  ip: string | null;
  workspaces: IpBlockedWorkspace[];
  /**
   * Present only on the login surfaces, only after the password was verified,
   * and only when the user administers EVERY workspace refusing them: an
   * opaque, single-use handle for the emergency-bypass ceremony.
   */
  bypass?: IpBypassOffer;
}

export type IpBypassMethod = 'totp' | 'recovery_code' | 'passkey' | 'email_enroll';

export interface IpBypassOffer {
  challengeToken: string;
  expiresAt: string;
  /**
   * What the user may verify with. A user with any second factor enrolled is
   * offered ONLY their second factor(s) — email never stands in for 2FA. A
   * user with none is offered `email_enroll`: an emailed code that unlocks
   * enrolling an authenticator, which then completes the bypass.
   */
  methods: IpBypassMethod[];
  /** How long a granted bypass lasts, in seconds. */
  grantTtlSeconds: number;
}

/** WebSocket close code for an IP refusal (4000-4999 is application space). */
export const IP_NOT_ALLOWED_CLOSE_CODE = 4403;

/**
 * The network clause a BE-minted workspace session token carries when the
 * workspace has an allowlist. The workspace enforces it on every request,
 * WebSocket and preview hit, against the client address its own ingress
 * observed. Absent ⇒ the workspace had no allowlist at mint time.
 */
export interface WorkspaceNetworkClaim {
  v: 1;
  /** Canonical entries of the workspace allowlist at mint time. */
  allow: string[];
  /**
   * An admin's emergency bypass: the one address it covers, and when it ends
   * (epoch seconds). The token's own `exp` is never later than this.
   */
  bypass?: { ip: string; exp: number };
}

/** Whether a client address satisfies a network claim at `nowSeconds`. */
export function networkClaimAllows(
  claim: WorkspaceNetworkClaim,
  ipText: string | null | undefined,
  nowSeconds: number,
): boolean {
  if (claim.v !== 1 || !Array.isArray(claim.allow)) return false;
  if (ipMatchesAny(ipText, claim.allow)) return true;
  if (claim.bypass && ipText && claim.bypass.exp > nowSeconds) {
    const seen = normalizeIp(ipText);
    return seen !== null && seen === normalizeIp(claim.bypass.ip);
  }
  return false;
}
