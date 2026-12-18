/**
 * The workspace server's one CORS policy.
 *
 * The web client lives on another origin (the client app → the workspace's
 * own host) and authenticates with a Bearer header — never ambient
 * cookies — so any origin may call, and the token is what gates access.
 *
 * Hono routes get this via `cors()` in ./server.ts. Handlers that answer
 * ahead of Hono on the raw Node request (e.g. `/__preview/*`) never pass
 * through that middleware and must apply it themselves with
 * {@link handleCorsPreflight} / {@link setCorsHeaders}.
 */

import type * as http from 'node:http';

export const CORS_ALLOW_ORIGIN = '*';
export const CORS_ALLOW_HEADERS = ['Content-Type', 'Authorization', 'X-RunHQ-Job-Token', 'fly-force-instance-id'];
export const CORS_ALLOW_METHODS = ['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS'];

/**
 * How long a browser may reuse a preflight answer. Every client call carries
 * `Authorization` (and usually `fly-force-instance-id`), so EVERY call is
 * preflighted — without this header Chrome caches the answer for only 5 s,
 * and each page load pays one extra round trip per request before the real
 * one may start (~270 ms per hop from a far region, serialized along the
 * load's dependency chain). Browsers clamp it (Chrome: 2 h, Firefox: 24 h).
 * The policy above is static, and a request needing a header or method the
 * cached answer doesn't cover is re-preflighted anyway, so a long cache can
 * never stale a request into failing.
 */
export const CORS_MAX_AGE_SECONDS = 86400;

/** Mark a raw Node response readable cross-origin. Call before `writeHead`. */
export function setCorsHeaders(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', CORS_ALLOW_ORIGIN);
}

/**
 * Answer a CORS preflight on a raw Node request. Returns `true` when the
 * request was a preflight and has been answered. Preflights carry no
 * credentials, so this must run before any auth check.
 */
export function handleCorsPreflight(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (req.method !== 'OPTIONS') return false;
  setCorsHeaders(res);
  res.writeHead(204, {
    'Access-Control-Allow-Methods': CORS_ALLOW_METHODS.join(','),
    'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS.join(','),
    'Access-Control-Max-Age': String(CORS_MAX_AGE_SECONDS),
    'Content-Length': '0',
  });
  res.end();
  return true;
}
