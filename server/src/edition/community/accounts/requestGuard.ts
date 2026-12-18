/**
 * What a browser may ask of a Community server (`AUTH_MODE=local`) before any
 * credential is read. Threat model: a malicious website (CSRF, cross-origin
 * WS, DNS rebinding).
 *
 * The session is a SameSite=Strict cookie, and this server serves its own web
 * app, so the browser is both the way in and the attack surface. Every HTTP
 * request and WebSocket upgrade must:
 *
 *   1. be addressed (`Host`) to a name this server answers to: loopback, the
 *      configured public hostname, or a preview host under the preview domain
 *      (PREVIEW_DOMAIN; served on loopback, `localhost` by default:
 *      `<port>-local.localhost`). A DNS-rebinding page's Host is its own name,
 *      so it is refused before it can become same-origin with the server;
 *   2. when a browser says where it comes from (`Origin`), come from this very
 *      origin. Pages on other ports of the same computer are other origins
 *      (and the same site, so SameSite would let their requests carry the
 *      cookie): refused. `null` (sandboxed frames, file://) is refused;
 *   3. without an `Origin`, not be a request the browser marks as coming from
 *      another origin (`Sec-Fetch-Site`), except a top-level page load of the
 *      app itself, so a link from elsewhere (an invitation in a chat) opens it,
 *      and a page load of a preview, top-level or in a frame: the app opens
 *      previews in its preview pane, an <iframe> of another site. Which pages
 *      may frame a preview is then the preview's CSP `frame-ancestors` (the
 *      app's own origins, previewSignIn.ts), which the browser enforces: a
 *      navigation carries no `Origin`, so this server cannot tell who frames
 *      it. The app itself is never loaded in another site's frame. No-cors
 *      loads (<img>, <script>) of the API from other pages are refused.
 *
 * A request with neither header (curl, the `runhq` CLI) is admitted here: it
 * is not a browser, and still needs a session or a job token to do anything.
 *
 * Also refused: the path-based preview proxy (`/preview-proxy/<port>`). It
 * serves a project's own pages on the app's origin, where the project's
 * JavaScript could read the app's CSRF token and act as whoever is signed in.
 * Previews get their own origins: `<port>-local.localhost:<port of this
 * server>` by default, another site than the app's `localhost` /
 * `127.0.0.1` (each `*.localhost` name is its own registrable domain), which
 * the host-only session cookie never reaches; PREVIEW_DOMAIN otherwise.
 *
 * Runs in `NetworkGatedServer` (auth/gatedServer.ts), the one choke point for
 * `request` and `upgrade`, so no route, preview path or socket is outside it.
 */
import type http from 'node:http';
import { headerValue, hostnameOfHostHeader, isLoopbackHostname } from '../../../auth/localOnlyGuard.js';
import type { LocalAuthConfig } from '../../../config.js';
import { parsePreviewSubdomain } from '../../../http/preview-proxy.js';

/** Paths a page on another origin may load as a top-level document: the app, never its API. */
const NON_DOCUMENT_PREFIXES = ['/api/', '/auth/', '/ws', '/preview-proxy/', '/uploads/'];

/**
 * Whether `hostname` is a preview host: exactly what the preview proxy serves
 * as one (`<port>-<label>.<previewDomain>`, http/preview-proxy.ts), never just
 * any name under the preview domain. Under the loopback default (`localhost`)
 * every `*.localhost` is also a loopback name the app answers to, so a looser
 * test would make an app host such as `runhq.localhost` a "preview" and open
 * the path-based proxy on the app's own origin.
 */
function isPreviewHost(hostname: string, previewDomain: string | null): boolean {
  if (!previewDomain) return false;
  const parsed = parsePreviewSubdomain(hostname, previewDomain.toLowerCase().replace(/^\.+|\.+$/g, ''));
  return !!parsed && !parsed.legacy;
}

function pathOf(req: http.IncomingMessage): string {
  const raw = req.url ?? '/';
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

/** Whether `req` is a browser's top-level page load of the app (a link followed, an address typed). */
function isAppDocumentNavigation(req: http.IncomingMessage, path: string): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (req.headers.upgrade) return false;
  if (headerValue(req, 'sec-fetch-mode') !== 'navigate' || headerValue(req, 'sec-fetch-dest') !== 'document') return false;
  const lower = path.toLowerCase();
  return !NON_DOCUMENT_PREFIXES.some((prefix) => lower === prefix.replace(/\/$/, '') || lower.startsWith(prefix));
}

/**
 * Whether `req` is a browser's page load of a preview: top-level, or in a frame
 * (the app's preview pane). Every path on a preview host is the project's.
 */
function isPreviewNavigation(req: http.IncomingMessage): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (req.headers.upgrade) return false;
  if (headerValue(req, 'sec-fetch-mode') !== 'navigate') return false;
  const dest = headerValue(req, 'sec-fetch-dest');
  return dest === 'document' || dest === 'iframe';
}

export interface LocalRequestGuardOptions {
  local: Pick<LocalAuthConfig, 'publicHostname'>;
  /** PREVIEW_DOMAIN: preview hosts under it are their own origins, served by the preview proxy. */
  previewDomain: string | null;
}

/**
 * The guard for `NetworkGatedServer`: why `req` must be refused, or null to
 * admit it. The reason is for the 403 body and the log; it names no data.
 */
export function localModeRequestGuard(options: LocalRequestGuardOptions): (req: http.IncomingMessage) => string | null {
  const publicHostname = options.local.publicHostname?.toLowerCase() ?? null;
  return (req) => {
    const host = headerValue(req, 'host');
    const hostname = typeof host === 'string' ? hostnameOfHostHeader(host) : null;
    if (!hostname || !host) return 'This RunHQ server only answers requests addressed to its own name.';
    const preview = isPreviewHost(hostname, options.previewDomain);
    if (!isLoopbackHostname(hostname) && hostname !== publicHostname && !preview) {
      return 'This RunHQ server only answers requests addressed to its own name (set RUNHQ_PUBLIC_HOSTNAME to serve another).';
    }

    const path = pathOf(req);
    if (!preview && (path === '/preview-proxy' || path.startsWith('/preview-proxy/'))) {
      return 'Previews are not served on the app’s own address with sign-in on: each preview has its own (PREVIEW_DOMAIN; on this computer, <port>-local.localhost).';
    }

    const origin = headerValue(req, 'origin');
    if (origin !== undefined) {
      if (typeof origin !== 'string' || origin === 'null') return 'This RunHQ server refuses requests from pages without an origin.';
      let originUrl: URL;
      try {
        originUrl = new URL(origin);
      } catch {
        return 'This RunHQ server refuses requests with a malformed origin.';
      }
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return 'This RunHQ server refuses requests from non-web pages.';
      // The origin the request was addressed to, with the scheme's default port dropped the way Origin drops it.
      let addressed: string;
      try {
        addressed = new URL(`${originUrl.protocol}//${host}`).host;
      } catch {
        return 'This RunHQ server only answers requests addressed to its own name.';
      }
      if (originUrl.host !== addressed) return 'This RunHQ server refuses requests from other websites and other apps on this computer.';
      return null;
    }

    const site = headerValue(req, 'sec-fetch-site');
    if (site === null) return 'This RunHQ server refuses ambiguous requests.';
    if (site === undefined || site === 'same-origin' || site === 'none') return null;
    if (preview ? isPreviewNavigation(req) : isAppDocumentNavigation(req, path)) return null;
    return 'This RunHQ server refuses requests from other websites and other apps on this computer.';
  };
}
