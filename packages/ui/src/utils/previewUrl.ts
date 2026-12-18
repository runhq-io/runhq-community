import { loopbackPreviewOriginFor, type LoopbackPreviewOrigin } from '@runhq/server-protocol';

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }

  const [a, b] = parts;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function extractHost(authority: string): string {
  let value = authority;

  const atIndex = value.lastIndexOf('@');
  if (atIndex >= 0) value = value.slice(atIndex + 1);

  if (value.startsWith('[')) {
    const closing = value.indexOf(']');
    if (closing > 1) return value.slice(1, closing);
  }

  return value.split(':', 1)[0] || '';
}

function shouldUseHttpForHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (!lower) return false;
  if (lower === 'localhost' || lower === '::1' || lower === '0.0.0.0' || lower === '127.0.0.1') return true;
  if (lower.endsWith('.localhost') || lower.endsWith('.local')) return true;
  if (isPrivateIpv4(lower)) return true;
  return false;
}

/**
 * Parse a localhost URL into port + path components.
 * Returns null for non-localhost URLs.
 * Accepts bare port numbers (e.g., "3000").
 */
export function parsePreviewPort(input: string): { port: number; path: string } | null {
  const trimmed = input.trim();

  // Bare port number
  if (/^\d+$/.test(trimmed)) {
    const port = parseInt(trimmed, 10);
    if (port >= 1 && port <= 65535) return { port, path: '/' };
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return null;
    const port = url.port ? parseInt(url.port, 10) : 80;
    const path = url.pathname + url.search + url.hash;
    return { port, path: path || '/' };
  } catch {
    return null;
  }
}

/**
 * Normalize user-entered preview input into a fully-qualified URL.
 * Defaults to HTTPS for public hosts, HTTP for local/private hosts.
 */
export function normalizePreviewUrlInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';

  // Bare number means local port.
  if (/^\d+$/.test(trimmed)) return `http://localhost:${trimmed}`;

  // Keep explicit scheme as-is.
  if (/^[a-z][a-z\d+\-.]*:\/\//i.test(trimmed)) return trimmed;

  const authority = trimmed.split(/[/?#]/, 1)[0] || '';
  const host = extractHost(authority);
  const protocol = shouldUseHttpForHost(host) ? 'http' : 'https';
  return `${protocol}://${trimmed}`;
}

/**
 * How this browser reaches a workspace's previews, as its server announced it
 * (the initial state, `/info`).
 */
export interface PreviewAddressing {
  /**
   * Set under a loopback preview domain (RunHQ Community's default): no edge
   * stands in front, each port's preview is an origin of this server's own,
   * `http://5173-local.localhost:3001`.
   */
  loopbackOrigin: LoopbackPreviewOrigin | null;
  /** The edge's preview zone (the cloud), with the routing machine's id and the per-tenant suffix. */
  previewDomain: string | null;
  machineId: string | null;
  hostExtraSuffix: string;
  /** The workspace server's own address (`ws(s)://` or `http(s)://`): the path-based fallback's base. */
  serverUrl: string | null;
}

/** The origin `port`'s preview is served at, or null when there is none and only the path-based proxy is left. */
export function previewOriginFor(port: number, addressing: PreviewAddressing): string | null {
  if (addressing.loopbackOrigin) return loopbackPreviewOriginFor(addressing.loopbackOrigin, port);
  if (addressing.machineId && addressing.previewDomain) {
    return `https://${port}-${addressing.machineId}${addressing.hostExtraSuffix}.${addressing.previewDomain}`;
  }
  return null;
}

/**
 * A workspace-local URL (`http://localhost:5173/x`, or a bare port) as this
 * browser reaches it: on the port's preview origin, else through the
 * workspace's `/preview-proxy/<port>` route. `token`, when given, is appended
 * as `?token=` (the cloud's way of signing a preview in). Anything that is not
 * workspace-local comes back normalized and otherwise untouched.
 */
export function buildPreviewUrl(url: string, addressing: PreviewAddressing, token: string | null): string {
  const normalized = normalizePreviewUrlInput(url) || url;
  const parsed = parsePreviewPort(normalized);
  if (!parsed) return normalized;
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  const query = params.toString();
  const separator = parsed.path.includes('?') ? '&' : '?';
  const origin = previewOriginFor(parsed.port, addressing);
  if (origin) {
    const base = `${origin}${parsed.path}`;
    return query ? `${base}${separator}${query}` : base;
  }
  if (!addressing.serverUrl) return normalized;
  const httpUrl = addressing.serverUrl.replace(/^ws/, 'http');
  const base = `${httpUrl}/preview-proxy/${parsed.port}${parsed.path}`;
  return query ? `${base}${separator}${query}` : base;
}

/**
 * `url` with `name=value` added to its query, before any `#fragment`, leaving
 * every other byte of it as it was (no re-encoding of the query it keeps).
 */
export function withQueryParam(url: string, name: string, value: string): string {
  const hashAt = url.indexOf('#');
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : url.slice(hashAt);
  const separator = !beforeHash.includes('?') ? '?' : beforeHash.endsWith('?') || beforeHash.endsWith('&') ? '' : '&';
  return `${beforeHash}${separator}${encodeURIComponent(name)}=${encodeURIComponent(value)}${hash}`;
}
