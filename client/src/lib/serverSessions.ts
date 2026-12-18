/**
 * On-demand workspace-server sessions for the Home hub.
 *
 * The Home hub has no connected-server bridge, but workspace servers verify
 * BE-minted per-user session JWTs locally (scope `server:connect`). This
 * module exchanges the cloud auth token for a per-server session via the SAME
 * endpoint the server switcher uses (`POST /api/servers/:id/session`) and
 * exposes the request primitives (`buildUrl`/`getHeaders`) with the fly
 * machine-routing pin — mirroring the connected client's transport
 * (packages/ui serverApi) so every call lands on the same machine.
 *
 * Sessions are cached per server (honoring `expiresIn` minus a safety margin)
 * and concurrent mints for the same server are deduped. Only the session
 * response's machineId is used for pinning — never the server-list one — a
 * null there is intentional (local Docker / preview dev) and forcing a pin
 * would mis-route (see useTestsServerConnection for the same rule).
 *
 * Where the workspace session is the browser's cookie (Community: one server,
 * this page's origin, configureCookieSession), there is nothing to mint: the
 * connection is that server, signed by the cookie and its CSRF header.
 */
import { API_URL } from '@/lib/env';
import { authedFetch, cookieSessionHeaders, NetworkBlockedError, parseIpNotAllowed } from '@runhq/ui';
import { loadSingleServer } from '@runhq/ui/edition/singleServer';

export interface WorkspaceConn {
  serverUrl: string;
  buildUrl(path: string): string;
  getHeaders(contentType?: string): Record<string, string>;
}

/** Re-mint this many ms before the BE-reported expiry. */
const EXPIRY_SAFETY_MS = 60_000;

interface CacheEntry {
  conn: WorkspaceConn;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<WorkspaceConn>>();

export function resetWorkspaceConnCache(): void {
  cache.clear();
  inFlight.clear();
}

/** What signs a request: a minted session token, or the cookie session's headers. */
type Credentials = { token: string } | { cookie: () => Record<string, string> };

function makeConn(serverUrl: string, credentials: Credentials, machineId: string | null): WorkspaceConn {
  return {
    serverUrl,
    buildUrl(path: string): string {
      let url = `${serverUrl}${path}`;
      if (machineId) {
        const separator = url.includes('?') ? '&' : '?';
        url += `${separator}fly_instance_id=${encodeURIComponent(machineId)}`;
      }
      return url;
    },
    getHeaders(contentType?: string): Record<string, string> {
      const headers: Record<string, string> = 'token' in credentials
        ? { Authorization: `Bearer ${credentials.token}` }
        : credentials.cookie();
      if (contentType) headers['Content-Type'] = contentType;
      if (machineId) headers['fly-force-instance-id'] = machineId;
      return headers;
    },
  };
}

async function mint(serverId: string): Promise<WorkspaceConn> {
  if (cookieSessionHeaders()) return cookieConn(serverId);
  // authedFetch carries the cloud access token and refreshes it on 401; the
  // session token this mints is the WORKSPACE credential (see makeConn).
  const res = await authedFetch(`${API_URL}/api/servers/${serverId}/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // Refused for this device's IP address: typed (authedFetch already put up
    // the blocked screen), so no caller shows "IP_NOT_ALLOWED" as an error.
    const refusal = res.status === 403 ? parseIpNotAllowed(body) : null;
    if (refusal) throw new NetworkBlockedError(refusal);
    throw new Error(body?.error || `Session request failed (${res.status})`);
  }
  const session = (await res.json()) as {
    serverSessionToken: string;
    machineId?: string | null;
    serverUrl?: string | null;
    expiresIn?: number;
  };
  if (!session.serverUrl) throw new Error('Server has no URL');
  const conn = makeConn(session.serverUrl, { token: session.serverSessionToken }, session.machineId ?? null);
  const ttlMs = Math.max(0, (session.expiresIn ?? 3600) * 1000 - EXPIRY_SAFETY_MS);
  cache.set(serverId, { conn, expiresAt: Date.now() + ttlMs });
  return conn;
}

/** The cookie-session server (this page's origin) — the only one there is — signed by the cookie. */
async function cookieConn(serverId: string): Promise<WorkspaceConn> {
  const server = await loadSingleServer();
  if (server.id !== serverId) throw new Error(`Unknown server ${serverId}`);
  // Never cached against an expiry: the cookie session is the server's to keep or end.
  return makeConn(server.url, { cookie: () => cookieSessionHeaders() ?? {} }, null);
}

/**
 * The workspace connection for `serverId`, minting a session if the cached one
 * is missing or near expiry. Failures are NOT cached — the next call retries.
 */
export function getWorkspaceConn(serverId: string): Promise<WorkspaceConn> {
  const hit = cache.get(serverId);
  if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.conn);

  const pending = inFlight.get(serverId);
  if (pending) return pending;

  const p = mint(serverId).finally(() => inFlight.delete(serverId));
  inFlight.set(serverId, p);
  return p;
}
