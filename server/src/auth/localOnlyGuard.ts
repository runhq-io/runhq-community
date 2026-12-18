/**
 * The guard for a server running WITHOUT authentication (`AUTH_MODE=none`):
 * only the person at this computer, through a loopback address, may use it.
 *
 * `none` gives every request owner rights: terminals, files, coder agents.
 * Binding to loopback (config.ts refuses anything else) keeps the network out,
 * but not the browser on the same computer. Any website the person visits can:
 *   - call http://localhost:<port> with fetch: the server answers CORS `*`
 *     (http/cors.ts), so the page can read the responses too;
 *   - open ws://localhost:<port>/ws: browsers apply no CORS to WebSockets;
 *   - point its own DNS name at 127.0.0.1 (DNS rebinding) and become
 *     same-origin with the server.
 * Each is a full takeover of the person's machine from a web page. So under
 * `none`, every HTTP request and WebSocket upgrade must:
 *   1. be addressed to a loopback name (`Host`): a rebinding attack's Host is
 *      the attacker's own name;
 *   2. come from a loopback page, if a browser says where it comes from
 *      (`Origin`). `null` (sandboxed frames, file://) is refused: any site can
 *      produce it;
 *   3. without an `Origin`, not be a request the browser itself labels
 *      cross-site (`Sec-Fetch-Site`): no-cors loads such as <img>/<script>
 *      and cross-site navigations.
 * A request with neither header (curl, a script on this computer) is admitted:
 * it isn't a browser, and anything already running on the computer has no need
 * to go through the server. Other OS users on a shared computer CAN reach
 * loopback, which is why `none` is for development only; the self-hosted edition
 * gets real local sign-in.
 *
 * Enforced in `NetworkGatedServer` (auth/gatedServer.ts), the one choke point
 * for `request` and `upgrade`, so no route, preview path or socket is outside it.
 */
import type http from 'node:http';
import { isIP } from 'node:net';

/** Whether `host` (a hostname or IP literal, IPv6 with or without brackets) names this computer's loopback. */
export function isLoopbackHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true; // RFC 6761: browsers resolve these to loopback themselves
  if (isIP(h) === 4) return h.split('.')[0] === '127';
  if (isIP(h) === 6) return h === '::1' || h === '0:0:0:0:0:0:0:1' || /^::ffff:127\./.test(h);
  return false;
}

/** The hostname of a `Host` header value (`name:port`, `[v6]:port`), or null when malformed. */
export function hostnameOfHostHeader(value: string): string | null {
  try {
    const url = new URL(`http://${value}`);
    // A Host header is a name and an optional port, nothing else.
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.hostname;
  } catch {
    return null;
  }
}

/** A request header's one value; null when it was sent more than once. */
export function headerValue(req: http.IncomingMessage, name: string): string | undefined | null {
  const v = req.headers[name];
  if (Array.isArray(v)) return null; // repeated header: never guess which one a browser meant
  return v;
}

/**
 * Why `req` must be refused on an unauthenticated server, or null to admit it.
 * The reason is for the server log and the 403 body; it names no data.
 */
export function unauthenticatedLocalRefusal(req: http.IncomingMessage): string | null {
  const host = headerValue(req, 'host');
  const hostname = typeof host === 'string' ? hostnameOfHostHeader(host) : null;
  if (!hostname || !isLoopbackHostname(hostname)) {
    return 'This RunHQ server runs without sign-in (AUTH_MODE=none), so it only answers requests addressed to localhost.';
  }

  const origin = headerValue(req, 'origin');
  if (origin !== undefined) {
    let originHost: string | null = null;
    if (typeof origin === 'string' && origin !== 'null') {
      try {
        const url = new URL(origin);
        if (url.protocol === 'http:' || url.protocol === 'https:') originHost = url.hostname;
      } catch {
        originHost = null;
      }
    }
    if (!originHost || !isLoopbackHostname(originHost)) {
      return 'This RunHQ server runs without sign-in (AUTH_MODE=none), so it only answers pages served from localhost.';
    }
    return null;
  }

  const site = headerValue(req, 'sec-fetch-site');
  if (site === null || site === 'cross-site') {
    return 'This RunHQ server runs without sign-in (AUTH_MODE=none), so it refuses requests other websites make.';
  }
  return null;
}
