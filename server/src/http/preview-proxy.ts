/**
 * Transparent reverse proxy for per-port subdomain preview URLs.
 *
 * Subdomain:  {port}-{machineId}.{previewDomain}  (e.g. 3000-abc123.preview.example.com)
 * Path-based: /preview-proxy/{port}/...           (local dev fallback)
 *
 * Streams bytes directly with no HTML/CSS origin-rewriting. An optional
 * `setupScript` can be injected into HTML `<head>` for iframe communication
 * (service-worker bootstrap, navigation reporting, etc.).
 */

import * as http from 'http';
import * as net from 'net';
import type { Duplex } from 'stream';
import { SERVER_SESSION_SCOPE, type AuthResult, type AuthService } from '../auth/index.js';
import { networkContextOf, UNKNOWN_NETWORK } from '../auth/clientIp.js';
import type { NetworkCredential } from '../auth/accessPolicy.js';
import type { NetworkSessionRegistry } from '../auth/networkSessions.js';
import { refuseUpgrade, respondNetworkRefusal } from '../auth/gatedServer.js';
import { PREVIEW_TICKET_QUERY_PARAM, type IpNotAllowedBody } from '@runhq/server-protocol';
import type { ServerSettingsService } from '../services/ServerSettingsService.js';
import {
  PREVIEW_SESSION_TOKEN_PREFIX,
  previewClaimsOpenPort,
  previewCredential,
  type PreviewSessionClaims,
} from '../services/preview/previewSessionToken.js';
import { getPreviewCookieScope, isLoopbackPreviewDomain, previewCookieDomain } from './preview-host.js';
import { signPayload } from '../workflow/security/hmac.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PATH_PREFIX = '/preview-proxy';

const ERROR_STYLE =
  'font-family:sans-serif;background:#1e293b;color:#e2e8f0;display:flex;' +
  'align-items:center;justify-content:center;height:100vh;margin:0';

// ---------------------------------------------------------------------------
// Set-Cookie sanitization
// ---------------------------------------------------------------------------

/**
 * Strip a `Domain=<parentZone>` attribute from a Set-Cookie header.
 *
 * Without this, a tenant's app could set `Domain=<preview zone>` (e.g.
 * `Domain=preview.example.com`) on a cookie and have it sent to every other
 * tenant's preview URL — a cross-tenant cookie-tossing vector. Removing
 * the Domain attribute makes the cookie host-only, which is the safe
 * default. Cookies with a more specific Domain (or no Domain at all) are
 * left alone — only the exact parent-zone case is rewritten.
 *
 * Conservative on purpose: never drops the cookie outright; just narrows
 * its scope. The user's app keeps whatever cookie it set, just without
 * the leak vector.
 */
export function dropParentZoneDomain(cookie: string, parentZone: string): string {
  if (!cookie || !parentZone) return cookie;
  const escaped = parentZone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match `; Domain=<zone>` or `; Domain=.<zone>`, case-insensitive,
  // bounded by the next `;` or end of string. Trailing whitespace tolerated.
  const re = new RegExp(`;\\s*domain\\s*=\\s*\\.?${escaped}\\s*(?=;|$)`, 'i');
  return cookie.replace(re, '');
}

/**
 * Rewrite an upstream `Set-Cookie` header so the cookie survives inside the
 * RunHQ preview iframe.
 *
 * The preview is served on a separate registrable site (`PREVIEW_DOMAIN`,
 * e.g. `preview.example.com`) from the RunHQ app that frames it (`CLIENT_URL`,
 * e.g. `app.example.com`). That
 * makes the iframe a *cross-site* (third-party) context. A normal app cookie
 * — default `SameSite=Lax`, no `Partitioned` — is simply not sent on requests
 * originating from such a frame, so the app sees every post-login request as
 * unauthenticated and bounces the user straight back out. The same cookie
 * works when the preview is popped out to its own tab because there it's a
 * first-party, top-level context.
 *
 * To make embedded apps maintain a session without their authors knowing
 * they're framed, we normalise every upstream cookie to the only attribute
 * combination browsers accept for a cross-site frame, exactly as we already
 * do for our own preview-auth cookie (see `buildPreviewTokenSetCookie`):
 *
 *   - `SameSite=None`   — required to be sent cross-site at all
 *   - `Secure`          — mandatory whenever `SameSite=None`
 *   - `Partitioned`     — CHIPS: opts into the partitioned cookie jar so the
 *                          cookie isn't culled by third-party-cookie blocking
 *
 * Rebuilds from the parsed segments rather than regex-patching in place, so it
 * is idempotent (never duplicates an attribute) and order-independent. Only
 * the three attributes above are touched; the `name=value` head and every
 * other attribute (`Path`, `Max-Age`, `Expires`, `HttpOnly`, a more-specific
 * `Domain`, …) are preserved verbatim.
 *
 * Trade-off, accepted for a preview/embedding product: forcing `SameSite=None`
 * drops the cookie's same-site CSRF protection, and `Partitioned` means the
 * in-frame session is a separate jar from a popped-out tab's. Both are
 * contained — each app lives on its own isolated origin and the partition is
 * keyed to the framing top-level site.
 *
 * Applied to HTTPS previews only. Over plain HTTP (local-dev path-based
 * route) `Secure` is invalid and `SameSite=None` without `Secure` is rejected
 * by browsers, and that context is same-origin anyway — so callers leave
 * cookies untouched there.
 */
export function makeCookieIframeCompatible(cookie: string): string {
  if (!cookie) return cookie;
  const [head, ...rawAttrs] = cookie.split(';');
  const attrs = rawAttrs
    .map((a) => a.trim())
    .filter(Boolean)
    .filter((a) => {
      const lower = a.toLowerCase();
      return (
        lower !== 'secure' &&
        lower !== 'partitioned' &&
        lower !== 'samesite' &&
        !lower.startsWith('samesite=')
      );
    });
  attrs.push('SameSite=None', 'Secure', 'Partitioned');
  return [head.trim(), ...attrs].join('; ');
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PreviewSubdomain =
  | { port: number; machineId: string; legacy?: false }
  | { port: null; machineId: string; legacy: true };

export interface PreviewProxyDeps {
  auth: AuthService;
  serverSettingsService?: ServerSettingsService;
  serverId?: string;
  previewDomain?: string | null;
  clientUrl?: string | null;
  /**
   * Per-tenant Fly-app suffix appended to preview hostnames
   * (e.g. `-ws-example6-ffffff`). Empty / unset for non-Fly deployments.
   * Used by `buildGatewayRedirect` to reconstruct the user-facing host —
   * `req.headers.host` has been worker-stripped to the classic shape via
   * the `X-RunHQ-Preview-Host` mirror, so the redirect target needs the
   * suffix re-attached or the user lands on the wrong URL after auth.
   * See `getPreviewHostExtraSuffix()` in `preview-host.ts`.
   */
  hostExtraSuffix?: string;
  /**
   * Returns true if the given port is claimed by a `public: true` browser tab,
   * authorizing unauthenticated access to ONLY that port. Absent ⇒ no public
   * access (current behavior). See PreviewProjectResolver.isPortPublic.
   */
  isPortPublic?: (port: number) => boolean | Promise<boolean>;
  /**
   * Called with the upstream port on every proxied preview request. Used by
   * PreviewSlotService to reset its 30-min idle timer.
   */
  onPortActivity?: (port: number) => void;
  /**
   * Validate a staff preview token for a specific port (signed {port,exp} token).
   * Lets an external staff user (widget JWT, no workspace session) reach a
   * specific preview port without a workspace session token.
   * When absent, the staff-token auth path is disabled (existing behavior preserved).
   */
  validateStaffPreviewToken?: (token: string, port: number) => boolean;
  /**
   * Re-judges proxied preview sockets against the network policy for their
   * lifetime. Absent ⇒ sockets are judged at the upgrade only.
   */
  networkSessions?: NetworkSessionRegistry;
  /**
   * Verify a preview session token (see services/preview/previewSessionToken).
   * Absent ⇒ the workspace has no SERVER_TOKEN and preview tokens are disabled;
   * behaviour is exactly as before this feature.
   */
  verifyPreviewSessionToken?: (token: string) => PreviewSessionClaims | null;
  /** Mint a preview session token for an authenticated user. Absent ⇒ no
   *  SERVER_TOKEN; the session token is stored as before. */
  mintPreviewSessionToken?: (claims: PreviewSessionClaims) => string;
  /**
   * Extra `<head>` script injected ONLY for a caller who cleared workspace
   * session auth — never for a staff-preview-token holder and never for an
   * anonymous visitor on a public port. Both of those authorize through paths
   * that end up indistinguishable by cookie (a staff token is persisted into
   * the same app-scoped `preview_token-<cookieScope>` cookie a session auth
   * would use — see the staff-preview branch below; public ports carry none),
   * so the decision is made on `sessionAuthenticated` at the point of proxying.
   *
   * CAVEAT — `AUTH_MODE=none`: `authenticateRequest` marks every caller
   * session-authenticated when auth is disabled, so this script then reaches
   * anyone who can reach the port. That is consistent rather than a hole: with
   * auth off the server has no notion of a member, and the same anonymous
   * caller is already being served the entire previewed application, next to
   * which a branch name is not the sensitive part. Production is always
   * `AUTH_MODE=cloud` (server/Dockerfile, fly.server.toml, FlyService), so
   * this is a local/self-hosted shape only.
   *
   * Return null when the port warrants no member-only script. Wired in
   * server.ts to the PR-preview branch badge.
   */
  memberOnlySetupScript?: (port: number) => string | null;
  /**
   * Extra `<head>` script resolved ONLY once the upstream has answered with
   * `text/html` — for anything whose cost is only worth paying on a page.
   * Wired in server.ts to the widget bootstrap, whose inject decision is a
   * port→project resolution over the projects and jobs tables plus, on a
   * miss, a cloud-API fetch: done eagerly it ran on every one of the ~600
   * module requests a vite dev page makes and capped the proxy at ~35 req/s.
   * Return null when there is nothing to add.
   */
  htmlOnlySetupScript?: (req: http.IncomingMessage, port: number) => Promise<string | null>;
  /**
   * Same-origin occupancy API (/__runhq-preview/state, /__runhq-preview/
   * takeover) served on the preview origin itself, member-gated. Called after
   * auth + port resolution, before upstream forwarding; `true` = handled.
   */
  occupancyApi?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    port: number,
    ctx: {
      sessionAuthenticated: boolean;
      user: { userId: string; userName: string | null; isOwner: boolean } | null;
    },
    strippedPath?: string,
  ) => Promise<boolean>;
  /**
   * Rich "this preview isn't running" page for a member when the port has no
   * listener (ECONNREFUSED). Null → the generic 502 error page.
   */
  previewGonePage?: (port: number, memberView: boolean) => string | null;
  /**
   * Whether this caller may reach this port at all (services/preview/PreviewPortPrivacy.ts): a private browser job's
   * ports are its member's alone. `userId` is the session's member, or null for a staff token or a public visitor.
   * Asked on every HTTP request and WebSocket upgrade AFTER authentication, whatever authorized it. Absent: every
   * authorized caller reaches every port (nothing is private).
   */
  mayReachPort?: (port: number, userId: string | null) => boolean;
  /**
   * Keep a long-lived connection to `port` (a WebSocket, a streamed response) judged for its lifetime: `close` is
   * called the moment `userId` may no longer reach the port (a job became private, its member stopped sharing it, a
   * private job started listening there). Returns the unwatch. Absent: judged once, as before.
   */
  watchPortAccess?: (port: number, userId: string | null, close: () => void) => () => void;
  /**
   * Keep a connection that was let in ONLY because its port is public judged for its lifetime
   * (services/preview/PublicPortAccess.ts): `close` is called once the port stops being public (the switch turned
   * off, a job's preview took the port, another project claimed it). Returns the unwatch. Absent: judged once.
   */
  watchPublicAccess?: (port: number, close: () => void) => () => void;
  /**
   * The port THIS server listens on. It is the workspace, not a preview: a request for it is refused for everyone,
   * on every route. Forwarded, it would come straight back in — still carrying the edge's `X-RunHQ-Preview-Host`
   * for the same preview host — and be forwarded again without end; and a web page tab aimed at it and made public
   * would put the workspace's own routes behind a preview address.
   */
  ownPort?: number;
  /**
   * Trade a preview sign-in ticket (`?__runhq_preview_ticket=`, PREVIEW_TICKET_QUERY_PARAM) presented on preview
   * host `host` for port `port`: the claims of the preview credential it signs this browser in with, or null. A
   * ticket is spent by being presented, whatever the answer. Absent: no tickets (the cloud, whose app hands previews
   * its session token itself); the parameter is still RunHQ's and never reaches the project.
   */
  redeemPreviewTicket?: (ticket: string, target: { port: number; host: string }) => PreviewSessionClaims | null;
  /**
   * Who may frame a preview: the CSP `frame-ancestors` source list sent with every preview response (the app's own
   * origins), or null for no restriction. Absent: none is sent (the cloud).
   */
  frameAncestors?: () => string | null;
}

/** The answer to a request for a private job's port by anyone but its member. */
function respondPrivatePort(res: http.ServerResponse): void {
  res.writeHead(403, { 'Content-Type': 'text/html', 'X-RunHQ-Proxy': 'job-private' });
  res.end(errorPage('403 Forbidden', 'This preview belongs to a teammate’s private browser job, so only they can open it.'));
}

/** Whether `port` is this server's own (deps.ownPort): never proxied to, whoever asks. */
function isOwnPort(deps: PreviewProxyDeps, port: number | null): boolean {
  return port != null && deps.ownPort != null && port === deps.ownPort;
}

/** The answer to a request for the server's own port through a preview address. */
function respondOwnPort(res: http.ServerResponse): void {
  res.writeHead(403, { 'Content-Type': 'text/html', 'X-RunHQ-Proxy': 'own-port' });
  res.end(errorPage('403 Forbidden', 'This port is the workspace itself, not a preview.'));
}

/**
 * `verify`, for a request to preview port `port`: a preview session token bound to another port (a preview sign-in
 * ticket's credential is bound to the port it was minted for) verifies as nothing here.
 */
function verifierForPort(
  verify: ((token: string) => PreviewSessionClaims | null) | undefined,
  port: number,
): ((token: string) => PreviewSessionClaims | null) | undefined {
  if (!verify) return undefined;
  return (token) => {
    const claims = verify(token);
    return claims && previewClaimsOpenPort(claims, port) ? claims : null;
  };
}

/** Whether the caller this request authorized as may reach `port` (deps.mayReachPort). */
function mayReach(deps: PreviewProxyDeps, port: number, userId: string | null): boolean {
  return !deps.mayReachPort || deps.mayReachPort(port, userId);
}

/**
 * What keeps one proxied connection judged while it stays open, or undefined when nothing does: the port's privacy
 * for whoever was let in (deps.watchPortAccess) and, for a visitor let in only because the port is public, the port
 * staying public (deps.watchPublicAccess). `close` runs at most once, and both watches end with it.
 */
function lifetimeWatch(
  deps: PreviewProxyDeps,
  port: number,
  userId: string | null,
  viaPublic: boolean,
): ((close: () => void) => () => void) | undefined {
  const watchPublic = viaPublic ? deps.watchPublicAccess : undefined;
  if (!deps.watchPortAccess && !watchPublic) return undefined;
  return (close) => {
    const unwatchers: Array<() => void> = [];
    const unwatch = () => {
      for (const u of unwatchers.splice(0)) u();
    };
    const closeOnce = () => {
      unwatch();
      close();
    };
    if (deps.watchPortAccess) unwatchers.push(deps.watchPortAccess(port, userId, closeOnce));
    if (watchPublic) unwatchers.push(watchPublic(port, closeOnce));
    return unwatch;
  };
}

interface PathBasedPreview {
  port: number;
  path: string;
}

// ---------------------------------------------------------------------------
// Subdomain parsing
// ---------------------------------------------------------------------------

/**
 * Parse a preview subdomain from the Host header.
 *
 * Three new-format shapes are supported:
 *   1. `{port}-{machineId}.{previewDomain}`
 *      — current legacy / shared-app prod
 *   2. `{port}-{machineId}-{flyAppName}.{previewDomain}`
 *      — future per-tenant prod (each workspace on its own Fly app, no
 *        staging marker)
 *   3. `{port}-{machineId}-{flyAppName}-staging.{previewDomain}`
 *      — per-tenant staging
 *
 * Plus the legacy bare-machineId form `{machineId}.{previewDomain}` (port is
 * null, legacy: true).
 *
 * The CF preview-router Worker normally strips shapes (2) and (3) down to
 * (1) via Host rewrite + `X-RunHQ-Preview-Host` mirror, so the server
 * usually only sees shape (1). Recognizing the suffixed shapes here is
 * defense-in-depth: any request that lands on the server with the original
 * Host (gray-cloud, direct DNS, worker bypass, or future architectures
 * where the worker stops stripping) parses correctly instead of producing
 * a malformed `<machineId>-<rest>` value that downstream code (e.g.,
 * `handleSwRequest`'s host-mismatch rejection) would compare against the
 * real machineId.
 *
 * The appName shape `ws-[a-z0-9-]+` mirrors the worker's
 * `STAGING_LEFTMOST_RE` and the RunHQ cloud API's `workspaceAppName`
 * convention, keeping it tight so a legitimate hex machineId can't
 * masquerade as the appName segment.
 *
 * Disambiguation: if the first subdomain label matches `/^\d{1,5}-/` and
 * the parsed port is in the range 1-65535, it's treated as a new-format
 * shape. Otherwise it's legacy.
 */
export function parsePreviewSubdomain(
  host: string | undefined | null,
  previewDomain: string | undefined | null,
): PreviewSubdomain | null {
  if (!host || !previewDomain) return null;

  // Strip port from host header (e.g. "foo.preview.example.com:443" -> "foo.preview.example.com")
  const hostname = host.split(':')[0];

  const suffix = `.${previewDomain}`;
  if (!hostname.endsWith(suffix)) return null;

  const label = hostname.slice(0, -suffix.length);
  if (!label) return null;

  const newFormatMatch = label.match(
    /^(\d{1,5})-([^-]+(?:-[^-]+)*?)(?:-ws-[a-z0-9-]+(?:-staging)?)?$/,
  );
  if (newFormatMatch) {
    const port = parseInt(newFormatMatch[1], 10);
    if (port >= 1 && port <= 65535) {
      return { port, machineId: newFormatMatch[2] };
    }
  }

  // Legacy format: entire label is the machineId
  return { port: null, machineId: label, legacy: true };
}

// ---------------------------------------------------------------------------
// Path-based parsing
// ---------------------------------------------------------------------------

/**
 * Parse a path-based preview URL.
 *
 * Format: `/preview-proxy/{port}/...path` -> `{ port, path }`
 * Returns null for non-matching or invalid paths.
 */
export function parsePathBasedPreview(url: string): PathBasedPreview | null {
  if (!url.startsWith(PATH_PREFIX + '/')) return null;

  const rest = url.slice(PATH_PREFIX.length + 1); // after "/preview-proxy/"
  const slashIdx = rest.indexOf('/');

  let portStr: string;
  let path: string;

  if (slashIdx === -1) {
    // /preview-proxy/3000 (no trailing slash)
    portStr = rest;
    path = '/';
  } else {
    portStr = rest.slice(0, slashIdx);
    path = rest.slice(slashIdx); // includes leading /
  }

  // Extract port (strip query string if attached to portStr somehow)
  const port = parseInt(portStr, 10);
  if (isNaN(port) || port < 1 || port > 65535) return null;
  if (portStr !== String(port)) return null; // reject "0080", "abc", etc.

  return { port, path };
}

// ---------------------------------------------------------------------------
// Widget auto-injection config cache
//
// Populated on first HTML response after machine boot (one RunHQ API call) and
// invalidated via POST /__preview/config-invalidate when the dashboard toggle
// flips. No TTL — state is push-maintained; if push fails (machine stopped)
// the next boot reads fresh config on its own.
// ---------------------------------------------------------------------------

export interface PreviewWidgetConfig {
  shouldInject: boolean;
  projectSlug?: string;
}

const widgetConfigCache = new Map<string, PreviewWidgetConfig>();

function cacheKey(serverId: string, workspaceProjectId: string | null): string {
  return `${serverId}::${workspaceProjectId ?? ''}`;
}

/**
 * Clear widget config cache entries.
 *
 * - No args: clear everything (e.g. on machine boot).
 * - `{ serverId }` only: clear every entry for that server (any project).
 * - `{ serverId, workspaceProjectId }`: clear just the single targeted entry.
 */
export function clearWidgetConfigCache(opts?: { serverId?: string; workspaceProjectId?: string | null }): void {
  if (!opts || !opts.serverId) {
    widgetConfigCache.clear();
    return;
  }
  if (opts.workspaceProjectId !== undefined) {
    widgetConfigCache.delete(cacheKey(opts.serverId, opts.workspaceProjectId));
    return;
  }
  // Server-wide clear: drop every entry whose key starts with `${serverId}::`.
  for (const key of [...widgetConfigCache.keys()]) {
    if (key.startsWith(`${opts.serverId}::`)) widgetConfigCache.delete(key);
  }
}

/**
 * The exact string signed for a widget-config request.
 *
 * The call is a GET, so there is no body to sign: both sides build the same
 * canonical string from the request line. Key order is part of the contract.
 * The cloud-API twin of this function is its `canonicalWidgetConfigPayload`,
 * and the two MUST stay byte-identical.
 */
export function canonicalWidgetConfigPayload(serverId: string, projectId: string): string {
  return JSON.stringify({ serverId, projectId });
}

/**
 * Ask the cloud API whether this server has widget auto-injection enabled
 * for the given project.
 *
 * Authenticated by HMAC signature, not by a user credential. The workspace
 * signs `{ serverId, projectId }` with `deriveSharedKey(SERVER_TOKEN)` — the
 * same shared secret as the cron-sync path — and the BE verifies it against
 * `servers.token_hash`. Nothing about the viewer is sent: the answer is a
 * per-project flag, and forwarding the viewer's preview cookie here (as this
 * used to) both leaked a credential and could not work at all once that
 * cookie stopped holding a workspace session JWT.
 *
 * Only `200 OK` responses are cached. Any non-200 (auth failure, transient
 * 5xx, etc.) is treated as "don't inject this request" but NOT cached, so a
 * single bad first request after boot doesn't latch injection off for every
 * later valid viewer. Exceptions (network, timeout) are likewise treated as
 * "don't inject" without caching.
 *
 * Fail-closed, without caching, when we cannot make a well-formed call:
 * a null `workspaceProjectId` (we couldn't identify which project's config to
 * ask for) or a null `sharedKey` (no SERVER_TOKEN — local dev / self-hosted,
 * where there is no cloud widget to inject anyway).
 *
 * Every non-injecting exit logs one line naming WHICH guard fired. All three
 * used to be byte-identical from the outside — no widget, nothing in any log —
 * which made "the widget doesn't appear" undiagnosable without hand-signing
 * requests against production. The happy path (and every cache hit) stays
 * silent; this runs per preview HTML response. Never log the shared key, the
 * signature, or any token.
 */
export async function fetchPreviewWidgetConfig(args: {
  serverId: string;
  workspaceProjectId: string | null;
  cloudApiUrl: string;
  /** `deriveSharedKey(SERVER_TOKEN)`, or null when this workspace has none. */
  sharedKey: string | null;
  /** Diagnostics only: the preview port `workspaceProjectId` was resolved from. */
  port?: number | null;
  timeoutMs?: number;
}): Promise<PreviewWidgetConfig> {
  // Fail closed: without a project id we'd ask the BE which row to pick,
  // but the BE only knows about (serverId, projectId). No projectId → no widget.
  if (!args.workspaceProjectId) {
    console.log(
      `[PreviewWidget] No inject: unresolved-project -- ` +
        `serverId=${args.serverId}, port=${args.port ?? 'unknown'}`,
    );
    return { shouldInject: false };
  }
  // No shared key ⇒ we cannot authenticate to the cloud API at all. Degrade to
  // "no injection", never cached, so a workspace that gains a SERVER_TOKEN
  // later starts working without a restart.
  if (!args.sharedKey) {
    console.log(
      `[PreviewWidget] No inject: no-shared-key (no SERVER_TOKEN) -- ` +
        `serverId=${args.serverId}, projectId=${args.workspaceProjectId}`,
    );
    return { shouldInject: false };
  }

  const key = cacheKey(args.serverId, args.workspaceProjectId);
  const cached = widgetConfigCache.get(key);
  if (cached) return cached;

  try {
    const url = `${args.cloudApiUrl.replace(/\/$/, '')}/api/servers/${args.serverId}/preview/widget-config?projectId=${encodeURIComponent(args.workspaceProjectId)}`;
    const timestamp = new Date().toISOString();
    const signature = signPayload(
      args.sharedKey,
      timestamp,
      canonicalWidgetConfigPayload(args.serverId, args.workspaceProjectId),
    );
    const res = await fetch(url, {
      headers: {
        'x-runhq-timestamp': timestamp,
        'x-runhq-signature': signature,
      },
      signal: AbortSignal.timeout(args.timeoutMs ?? 3000),
    });
    if (!res.ok) {
      console.log(
        `[PreviewWidget] No inject: config-request-failed -- ` +
          `serverId=${args.serverId}, projectId=${args.workspaceProjectId}, status=${res.status}`,
      );
      return { shouldInject: false };
    }
    const config = (await res.json()) as PreviewWidgetConfig;
    widgetConfigCache.set(key, config);
    return config;
  } catch (err) {
    console.log(
      `[PreviewWidget] No inject: config-request-threw -- ` +
        `serverId=${args.serverId}, projectId=${args.workspaceProjectId}, ` +
        `err=${err instanceof Error ? err.message : String(err)}`,
    );
    return { shouldInject: false };
  }
}

/**
 * Build the `<script>` tag that loads the RunHQ widget in preview URLs.
 *
 * The script is deliberately minimal — it fetches bootstrap data from the
 * local preview proxy (which reads the preview_token cookie to establish the
 * acting user, then relays a signed assertion of that identity to the cloud
 * API), then loads widget.js and calls `RunHQWidget.init`.
 *
 * `__RUNHQ_PREVIEW_WIDGET_BOOTED__` guards against double-injection; it is
 * the only coordination the script does. We intentionally do NOT arbitrate
 * with a dev-embedded widget — per product decision, two overlapping widgets
 * in the rare "both present" case is acceptable, and the extra complexity of
 * a singleton handshake is not worth the weight.
 *
 * By default the widget.js URL is `${cloudApiUrl}/widget.js?source=preview`.
 * When `widgetJsUrlOverride` is passed (from env PREVIEW_WIDGET_JS_URL) the
 * override wins — so dev server machines can point previews at a local or
 * staging widget bundle while keeping the data plane on cloudApiUrl.
 */
export function buildWidgetBootstrapScript(cloudApiUrl: string, widgetJsUrlOverride?: string | null): string {
  const apiBase = cloudApiUrl.replace(/\/$/, '');
  const widgetJsUrl = widgetJsUrlOverride
    ? widgetJsUrlOverride
    : `${apiBase}/widget.js?source=preview`;
  // We inject a classic <script> tag (not dynamic import()) because cross-
  // origin import() requires the response to carry CORS headers, which the
  // public widget.js asset does not. Classic script tags execute without
  // CORS. We still pass `server: apiBase` explicitly so widget.js doesn't
  // fall back to its hardcoded production default on non-default deploys.
  const body = [
    `(async () => {`,
    `  if (window.__RUNHQ_PREVIEW_WIDGET_BOOTED__) return;`,
    `  window.__RUNHQ_PREVIEW_WIDGET_BOOTED__ = true;`,
    `  try {`,
    `    const r = await fetch('/__preview/widget-bootstrap', { credentials: 'include' });`,
    `    if (!r.ok) return;`,
    `    const { widgetToken, config } = await r.json();`,
    `    await new Promise(function(resolve, reject) {`,
    `      var s = document.createElement('script');`,
    `      s.src = ${JSON.stringify(widgetJsUrl)};`,
    `      s.async = true;`,
    `      s.onload = function() { resolve(); };`,
    `      s.onerror = function() { reject(new Error('widget.js load failed')); };`,
    `      (document.head || document.documentElement).appendChild(s);`,
    `    });`,
    `    if (window.RunHQWidget && typeof window.RunHQWidget.init === 'function') {`,
    `      window.RunHQWidget.init({ ...config, token: widgetToken, server: ${JSON.stringify(apiBase)} });`,
    `    }`,
    `  } catch (e) { /* preview widget is best-effort */ }`,
    `})();`,
  ].join('\n');
  return `<script>${body}</script>`;
}

/**
 * The `X-Forwarded-Proto` hops, in wire order — CLIENT-NEAREST FIRST.
 *
 * A LIST, NOT A VALUE. `X-Forwarded-Proto` is not on Node's keep-the-first
 * list, so two field lines are normalized into one comma-joined value:
 * `"https, https"` when a CDN and Fly's proxy each stamp it, `"http, https"`
 * when the browser spoke plaintext to the edge and the edge->origin hop was
 * TLS. An exact `=== 'https'` comparison reads either as "not https" — the
 * same reading-THE-value-where-the-wire-carries-SEVERAL mistake the
 * `Authorization` ownership scan exists to stop, arriving here through a
 * header that is not itself a credential but decides how one is protected.
 *
 * ORDER IS MEANINGFUL. Like `X-Forwarded-For`, each proxy APPENDS the hop it
 * received, so the leftmost entry describes the ORIGINATING CLIENT and each
 * entry to its right is a hop further from the browser. The leftmost token is
 * therefore the client-nearest, client-spoofable one: a question about
 * protecting a credential must not be answered from it alone (see
 * `anyForwardedHopIsHttps`).
 *
 * Empty when the header is absent, which means no proxy in front at all
 * (local dev, a direct connection) rather than "plaintext".
 */
function forwardedProtoHops(req: http.IncomingMessage): string[] {
  const raw = req.headers['x-forwarded-proto'];
  const header = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof header !== 'string') return [];
  return header
    .split(',')
    .map((hop) => hop.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * CONFIDENTIALITY QUESTION: did ANY hop of this request speak https?
 *
 * The answer that governs the `Secure` (and `SameSite=None; Partitioned`)
 * attributes on the preview credential cookie and on every application
 * cookie the proxy rewrites for iframe use. A client can only ever ADD a token to the forwarded list; it
 * cannot remove the one a trusted proxy appended. So "did any hop speak
 * https?" cannot be argued out of protecting the cookie, while reading the
 * leftmost — client-nearest, client-spoofable — token can: prepend `http` and
 * `Secure` falls off.
 *
 * This predicate is monotone toward "secure", which is the safe direction
 * for an attribute you ADD. It does not say what scheme the BROWSER used.
 *
 * Absent header answers false: no proxy in front is what every caller here
 * already treats as plaintext.
 */
export function anyForwardedHopIsHttps(req: http.IncomingMessage): boolean {
  return forwardedProtoHops(req).includes('https');
}

// ---------------------------------------------------------------------------
// Cookie parsing
// ---------------------------------------------------------------------------

/**
 * Parse a `Cookie` header into a name -> value map.
 *
 * LAST WINS, AND A NAME CAN GENUINELY REPEAT. `Object.fromEntries` keeps the
 * last pair for a repeated name, and a `Cookie` header really can carry the
 * same name twice: cookies are keyed by (name, domain, host-only, path), so
 * two cookies named `preview_token-<scope>` coexist in the jar whenever those
 * tuples differ — a `Domain=.<zone>` cookie RunHQ set alongside a host-only
 * one tossed onto a sibling preview host, for instance. It is NOT true that a
 * same-name cookie can only ever REPLACE an identical tuple; do not write
 * that here again.
 *
 * WHY LAST-WINS IS STILL ACCEPTABLE. RFC 6265 §5.4 orders longer paths first,
 * so RunHQ's `Path=/` cookie is usually LAST and usually the one this returns.
 * "Usually" is the honest word: on an EQUAL-path collision the order is
 * unspecified, and an attacker-tossed value can be the one selected.
 *
 * THE OUTCOME IS FAIL-CLOSED, NOT A HOLE. Selecting the attacker's value can
 * only make authentication FAIL — the credential is signed, and an attacker
 * who could forge a valid one would not need to toss a cookie. So the worst
 * case is a spurious auth failure (a denial of service against the victim's
 * own session), never authorization as someone else and never disclosure.
 * That is the whole of the guarantee; claiming more would be the kind of
 * overstatement that let the original leak survive review.
 */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const entries: [string, string][] = [];
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    entries.push([part.slice(0, idx).trim(), part.slice(idx + 1).trim()]);
  }
  return Object.fromEntries(entries);
}

/**
 * Remove RunHQ's own preview auth cookies from a Cookie header, leaving the
 * application's cookies untouched. Returns undefined when nothing survives, so
 * callers can drop the header entirely rather than send an empty one.
 *
 * The previewed application is code RunHQ does not control — on a public port
 * it is not even the visitor's own code — so it must never receive the
 * credential that authorizes access to the workspace.
 */
export function stripPreviewCookies(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean)
    .filter((pair) => {
      const eq = pair.indexOf('=');
      const name = (eq === -1 ? pair : pair.slice(0, eq)).trim().toLowerCase();
      return name !== 'preview_token' && !name.startsWith('preview_token-');
    });
  return kept.length > 0 ? kept.join('; ') : undefined;
}

// ---------------------------------------------------------------------------
// Auth param stripping
// ---------------------------------------------------------------------------

/**
 * Query parameter RunHQ owns outright. The name is namespaced enough that no
 * application would use it, so it is dropped before forwarding whether or not
 * it authenticated — an expired or forged RunHQ token has no business reaching
 * the tenant app either.
 */
const RUNHQ_OWNED_QUERY_PARAM = '__preview_token';

/**
 * Every parameter RunHQ owns outright: its own token, and the preview sign-in
 * ticket (PREVIEW_TICKET_QUERY_PARAM), a credential too — spent or not, it is
 * never the project's.
 */
const RUNHQ_OWNED_QUERY_PARAMS: ReadonlySet<string> = new Set([RUNHQ_OWNED_QUERY_PARAM, PREVIEW_TICKET_QUERY_PARAM]);

/**
 * The generic parameter name RunHQ's own preview links ALSO use, and which
 * applications use just as legitimately (Vite HMR, SSE endpoints). Never owned
 * by name — only ever by the value a given pair carries.
 */
const GENERIC_TOKEN_QUERY_PARAM = 'token';

/**
 * Decode a raw query-parameter *name* for comparison purposes only.
 *
 * Matching on the decoded name means `%5F%5Fpreview_token` can't smuggle
 * RunHQ's own parameter past the strip. Malformed escapes fall back to the raw
 * bytes rather than throwing.
 */
function decodeParamName(raw: string): string {
  const plussed = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plussed);
  } catch {
    return plussed;
  }
}

/**
 * Decides, for ONE query pair, whether the proxy must drop it. Both arguments
 * are decoded — the pair's own name and the pair's own value.
 *
 * A per-PAIR predicate rather than a list of names, because `token` can legally
 * appear more than once in a single URL and the two occurrences can have
 * different owners. `toProxyUrl` appends RunHQ's `token=<session JWT>` with `&`
 * to whatever the previewed path already carried, so `/sse?token=APP` becomes
 * `?token=APP&token=<JWT>`. Deciding by NAME meant reading only the first value
 * and then acting on every pair sharing that name: either both were forwarded
 * (handing tenant code the workspace session JWT) or both were deleted
 * (destroying the application's own token). Neither is acceptable, and there is
 * no per-name answer that is right for both pairs.
 */
type QueryPairPredicate = (name: string, value: string) => boolean;

/**
 * Remove query pairs from a URL's query string, leaving every surviving
 * byte exactly as the caller sent it.
 *
 * Deliberately hand-rolled rather than `new URLSearchParams(...).toString()`:
 * that round-trip silently *rewrites* the query it keeps — `q=a%20b` becomes
 * `q=a+b`, `arr[]=1` becomes `arr%5B%5D=1`, and a valueless `?flag` gains a
 * trailing `=`. All three are technically-equivalent encodings that
 * nonetheless break real origins (signed-URL schemes that hash the raw query,
 * strict parsers, `[]`-style array params), and a proxy has no business
 * re-encoding a query string it was only asked to remove one key from.
 */
function stripQueryParams(pathAndQuery: string, shouldDrop: QueryPairPredicate): string {
  const qIdx = pathAndQuery.indexOf('?');
  if (qIdx === -1) return pathAndQuery;

  const pathname = pathAndQuery.slice(0, qIdx);
  // Everything after `?`, including any `#fragment` — fragments never reach a
  // server, so there is nothing to split off here.
  const query = pathAndQuery.slice(qIdx + 1);

  const kept = query.split('&').filter((pair) => {
    const eq = pair.indexOf('=');
    const rawName = eq === -1 ? pair : pair.slice(0, eq);
    const rawValue = eq === -1 ? '' : pair.slice(eq + 1);
    return !shouldDrop(decodeParamName(rawName), decodeParamName(rawValue));
  });

  // Nothing left ⇒ drop the `?` too. Otherwise re-join the untouched pairs.
  return kept.length > 0 ? `${pathname}?${kept.join('&')}` : pathname;
}

/** Base64url-decode a JWT segment into a JSON object, or null. */
function decodeJwtSegment(segment: string): Record<string, unknown> | null {
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The base64url alphabet (RFC 4648 §5) as a regex character-class fragment.
 * Every segment of every credential RunHQ mints — JWT header, JWT payload,
 * preview-session body, HMAC signature — is spelled entirely in it, because
 * every one of them is produced by `.digest('base64url')`, `jose`, or
 * `Buffer.toString('base64url')`.
 */
const B64URL = '[A-Za-z0-9_-]';

/**
 * One token segment, matched ATOMICALLY: the maximal base64url run starting
 * here, with no backtracking into it, and NO WIDTH BOUND.
 *
 * JavaScript has no atomic group, so this uses the lookahead-plus-backreference
 * idiom — `(?=(run))\N` — which matches the run and then makes it
 * unbacktrackable, `N` being the group's own number.
 *
 * It is not merely an optimisation, it is the exact semantics. Base64url
 * contains no `.`, so a segment IS the maximal run from its start: if that run
 * does not end at the delimiter the shape requires, no shorter prefix of it
 * can either, and every backtracking step is a step that cannot succeed. Left
 * to backtrack, a header padded with `eyJ` repetitions pays the full width of
 * the segment window in doomed retries at EVERY anchor; made atomic it fails
 * at the first character that is not a `.`.
 *
 * Atomicity is ALSO what lets the width bound go. Each evaluation costs the
 * distance from its start to the next `.`, and segment starts are separated by
 * at least the delimiter that ended the previous one — so the runs telescope
 * and the total stays linear in the line. See `MAX_JWT_HEADER_SEGMENT_CHARS`
 * for the one place a bound is still load-bearing, and why.
 */
function atomicSegment(group: number): string {
  return `(?=(${B64URL}+))\\${group}`;
}

/**
 * ---------------------------------------------------------------------------
 * THE CEILING INVARIANT
 * ---------------------------------------------------------------------------
 *
 * A WIDTH CEILING MAY BOUND COST. IT MAY NEVER BE THE REASON A REAL CREDENTIAL
 * GOES UNDETECTED. So a ceiling is admissible on a segment ONLY when the whole
 * of that segment's content is minted by us and contains no user-supplied data;
 * everywhere else the segment is matched atomically and unbounded, and the
 * header's own length is the bound on work.
 *
 * This invariant is written down because the previous shape of this code broke
 * it, and broke it on ORDINARY TRAFFIC. Every segment was capped at 1024
 * characters, justified as "several times the widest thing we mint". That was
 * simply false about our own minter: the RunHQ cloud API's
 * `generateServerSessionToken` copies `userName` and
 * `userEmail` into the workspace session JWT's payload, both `text` columns
 * with no length limit anywhere in the product. A long display name — a name
 * in a non-Latin script needs only about 180 characters — pushes the payload
 * past 1024, and past 1024 the token was not detected and the entire
 * `Authorization` line was handed to tenant code. An attacker could pad
 * deliberately; a user with a long name did not have to.
 *
 * The payload, preview-session body and jobId segments therefore carry no
 * ceiling at all. `MAX_JWT_HEADER_SEGMENT_CHARS` below is the single survivor,
 * and it is justified segment-by-segment rather than by a round number.
 */

/** The literal `rhqpv1.` prefix, escaped for embedding in a regex source. */
const PREVIEW_SESSION_TOKEN_PREFIX_PATTERN = PREVIEW_SESSION_TOKEN_PREFIX.replace(
  /[.*+?^${}()|[\]\\]/g,
  '\\$&',
);

/**
 * The base64url encoding of an HMAC-SHA256 digest: 32 bytes, unpadded, so
 * EXACTLY 43 characters of the base64url alphabet. `signPreviewToken` produces
 * the signature segment with `createHmac('sha256', …).digest('base64url')`, so
 * this is a fact about the minter, not a guess about the format.
 */
const HMAC_SHA256_BASE64URL_CHARS = 43;

/**
 * A staff preview token's shape, PINNED TO `signPreviewToken`
 * (services/prPreview/previewToken.ts), which emits
 * `${port}.${exp}.${jobId}.${base64url(hmacSha256)}`.
 *
 * The predicate used to ask only "are the first two segments digits?", which
 * was tolerable while it judged a whole credential — but ownership is decided
 * by scanning for token-shaped SUBSTRINGS anywhere in a header line, and under
 * that reading `192.0.2.4` was a RunHQ staff token. Any application
 * `Authorization` carrying an IPv4 address or a four-part version string
 * therefore lost its ENTIRE header: exactly the bug this branch opened with.
 *
 * So every segment is pinned to what the minter actually produces:
 *
 *   - PORT: one to five digits, range-checked to 1-65535 by `isTcpPort` — a
 *     range no regex expresses without becoming unreadable.
 *   - EXPIRY: an absolute epoch-ms timestamp, 13 digits with no leading zero,
 *     covering 2001-09-09 to 2286-11-20. A version or address component is one
 *     to four digits and fails.
 *   - JOB ID: non-empty base64url. Job ids are `job_<base62>`, but the VALUE is
 *     not constrained beyond that: over-constraining it would cost detection,
 *     which is the direction that leaks rather than the direction that deletes.
 *   - SIGNATURE: exactly 43 base64url characters, the digest's exact width.
 *
 * The signature width is why this must be matched WITHOUT run boundaries. A
 * maximal-run scanner tested `<token>x` as one 44-character-signature run,
 * failed the exact-43 test, and never generated a shorter candidate — one
 * trailing base64url byte hid a live staff token. An unanchored search finds
 * the 43 characters wherever they start, whatever follows them.
 */
const STAFF_PREVIEW_TOKEN_PATTERN =
  `([0-9]{1,5})\\.[1-9][0-9]{12}\\.${atomicSegment(2)}` +
  `\\.${B64URL}{${HMAC_SHA256_BASE64URL_CHARS}}`;

const STAFF_PREVIEW_TOKEN_WHOLE = new RegExp(`^${STAFF_PREVIEW_TOKEN_PATTERN}$`);
const STAFF_PREVIEW_TOKEN_IN_LINE = new RegExp(STAFF_PREVIEW_TOKEN_PATTERN, 'g');

/** A real TCP port, 1-65535 — not merely a run of digits. */
function isTcpPort(segment: string): boolean {
  const port = Number(segment);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * A preview session token: `rhqpv1.<body>.<signature>`
 * (services/preview/previewSessionToken).
 *
 * BOTH following segments are required. The namespace prefix alone is not a
 * token — `signPreviewSessionToken` never emits one without a body and a
 * signature — so `Bearer rhqpv1.application-key` is the application's, not
 * ours. Requiring the full structure removes that false positive and cannot
 * cost detection, since every minted token carries all three segments.
 */
const PREVIEW_SESSION_TOKEN_WHOLE = new RegExp(
  `^${PREVIEW_SESSION_TOKEN_PREFIX_PATTERN}${atomicSegment(1)}\\.${atomicSegment(2)}$`,
);
const PREVIEW_SESSION_TOKEN_IN_LINE = new RegExp(
  `${PREVIEW_SESSION_TOKEN_PREFIX_PATTERN}${atomicSegment(1)}\\.${B64URL}`,
);

/**
 * THE ONE SURVIVING CEILING, and the only segment that satisfies the ceiling
 * invariant above.
 *
 * A JWT PROTECTED HEADER CARRIES NO USER-SUPPLIED DATA. Ours is
 * `{"alg":"EdDSA","kid":"<RFC 7638 thumbprint>"}` — a fixed shape over a
 * 43-character SHA-256 thumbprint (of the RunHQ cloud API's signing key),
 * which `SignJWT.setProtectedHeader` emits verbatim: 90 base64url characters,
 * every time, for every user. Not an estimate about typical values, the way
 * the old payload ceiling was — a property of the minter, pinned by a test
 * (`preview-proxy.credentialForwarding.test.ts`, "the minted protected header
 * is far below the retained header ceiling") so that adding a user-influenced
 * header field fails loudly instead of quietly costing detection.
 *
 * 256 is nearly three times what we mint. Exceeding it cannot hide a token:
 * the run measured from a token's TRUE `eyJ` anchor is exactly that token's
 * own header, so only anchors at the wrong start offset ever run long, and
 * every anchor is evaluated separately.
 *
 * It stays because it is load-bearing for cost, and nothing else is. It caps
 * how many `eyJ` anchors can share one segment boundary, which is what keeps
 * the (now unbounded) payload runs behind them from being re-walked once per
 * anchor. Drop it and `eyJ` repeated four thousand times over a reachable dot
 * — a case `preview-proxy.scanCost.test.ts` drives — goes quadratic.
 */
export const MAX_JWT_HEADER_SEGMENT_CHARS = 256;

/**
 * A JWT's header segment always begins `eyJ`, because base64url of any JSON
 * object begins with the encoding of `{"`. Used as the ANCHOR the workspace
 * session JWT arm searches from.
 */
const JWT_HEADER_ANCHOR = 'eyJ';

/** `header.payload.` plus at least one signature character, from an anchor. */
const JWT_FROM_ANCHOR = new RegExp(
  `(?=(${JWT_HEADER_ANCHOR}${B64URL}{0,${MAX_JWT_HEADER_SEGMENT_CHARS - JWT_HEADER_ANCHOR.length}}))\\1` +
    `\\.${atomicSegment(2)}\\.${B64URL}`,
  'y',
);

/** The same three segments, when the whole value is the candidate. */
const JWT_WHOLE = new RegExp(
  `^${atomicSegment(1)}\\.${atomicSegment(2)}\\.${atomicSegment(3)}$`,
);

/**
 * Are these two segments the header and payload of a RunHQ workspace session
 * JWT (as the RunHQ cloud API mints them)?
 *
 * The SIGNATURE IS NEVER INSPECTED — not its width, not its contents. That is
 * deliberate and it is what makes trailing glue harmless on this arm: only the
 * two decodable segments carry the evidence.
 *
 * All three claims are required, and `scope` is required to hold its one real
 * VALUE. The claim NAMES alone are not distinctive: `userId` and `scope` are
 * generic, `serverId` is ordinary in any multi-tenant application, and an app
 * whose own EdDSA token happens to carry the triple would lose its
 * `Authorization` on every preview request — silently, and looking exactly
 * like an application bug.
 *
 * Pinning the value costs nothing in detection, which is the only reason it is
 * acceptable. `generateServerSessionToken` hardcodes `scope: 'server:connect'`,
 * it is the ONLY EdDSA JWT the product mints (every other token the API issues
 * is HS256 and fails the `alg` test first), and `CloudAuth.authenticate`
 * rejects any other scope — so a differently-scoped RunHQ EdDSA token does not
 * exist and could not authenticate here if it did. `SERVER_SESSION_SCOPE` is
 * imported from `src/auth/index.ts` rather than spelled again, so this scan
 * and what the workspace actually accepts cannot drift apart.
 *
 * THE RESIDUAL: if the API ever mints a SECOND EdDSA credential under a new
 * scope, this arm will not recognise it. Whoever adds one is adding a new
 * credential type, and adding it here is part of that.
 */
function workspaceSessionJwtPayload(
  headerSegment: string,
  payloadSegment: string,
): Record<string, unknown> | null {
  const header = decodeJwtSegment(headerSegment);
  if (header?.alg !== 'EdDSA') return null;
  const payload = decodeJwtSegment(payloadSegment);
  if (!payload) return null;
  const shaped = 'userId' in payload && 'serverId' in payload && payload.scope === SERVER_SESSION_SCOPE;
  return shaped ? payload : null;
}

/**
 * Which workspace session JWTs THIS proxy may claim as its own.
 *
 * The shape test above recognises every session JWT the product mints, for
 * every workspace. That was the whole answer while the previewed application
 * was assumed to be a tenant app: any live RunHQ credential reaching it was a
 * leak, whichever workspace it was minted for. It is the wrong answer when the
 * previewed application is RunHQ ITSELF — a workspace previewing the RunHQ
 * client, which talks to a NESTED workspace server (a Docker workspace
 * spawned by the dev BE) through this proxy. That client's only legitimate
 * credential is a session JWT minted for the nested workspace's serverId, and
 * withholding it "by shape" delivered every WebSocket upgrade tokenless and
 * every HTTP request bearer-less — `401 Token required` at the origin and a
 * client stuck on "Connecting…" forever, looking exactly like an auth bug on
 * the nested server.
 *
 * So ownership is by IDENTITY where identity is known: a session JWT whose
 * `serverId` names a DIFFERENT workspace is not this proxy's credential — it
 * cannot authenticate here (`CloudAuth` rejects the mismatch) and it is the
 * caller's own credential for the application they addressed. A JWT naming
 * THIS workspace is ours exactly as before.
 *
 * Two deliberate limits keep the old guarantee where it still matters:
 *
 *   - NO SCOPE ⇒ SHAPE ALONE. `ownServerId` is only known once the workspace
 *     has learned its serverId (`AuthService.knownServerId`); during the boot
 *     window a JWT for our own serverId would otherwise read as "foreign" and
 *     be forwarded. Callers with no scope keep withholding every RunHQ-shaped
 *     token.
 *   - MEMBERS ONLY. `ownedJwtScopeFor` produces a scope only for a caller
 *     this workspace authenticated. A member presenting another workspace's
 *     credential to a port of their own workspace is expressing intent; an
 *     anonymous visitor on a `public: true` port is expressing nothing, and a
 *     live credential in a shared link must not reach tenant code on their
 *     behalf — the case the shape-only rule was written for.
 */
export interface OwnedJwtScope {
  /** This workspace's serverId, as registered. */
  readonly ownServerId: string;
}

/**
 * The scope under which this request's credentials are judged, or null when
 * shape alone must decide — see `OwnedJwtScope` for both limits.
 */
function ownedJwtScopeFor(auth: AuthService, callerAuthenticated: boolean): OwnedJwtScope | null {
  if (!callerAuthenticated) return null;
  const ownServerId = auth.knownServerId?.() ?? null;
  return ownServerId ? { ownServerId } : null;
}

/**
 * Are these two segments a workspace session JWT that is THIS proxy's to
 * withhold? Shape first (see `workspaceSessionJwtPayload`), then identity
 * under `scope` (see `OwnedJwtScope`). A `serverId` claim that is not a string
 * names no workspace at all; such a token stays withheld rather than
 * forwarded on a technicality.
 */
function isOwnWorkspaceSessionJwt(
  headerSegment: string,
  payloadSegment: string,
  scope?: OwnedJwtScope | null,
): boolean {
  const payload = workspaceSessionJwtPayload(headerSegment, payloadSegment);
  if (!payload) return false;
  if (!scope) return true;
  const { serverId } = payload;
  return typeof serverId !== 'string' || serverId === scope.ownServerId;
}

/**
 * Does this WHOLE value look like a credential RunHQ itself issued — and,
 * under `scope`, one that is THIS workspace's to withhold?
 *
 * Decided on shape, deliberately without verifying anything. A token can fail
 * `authenticate()` and still be a live RunHQ credential — it may carry an
 * unexpected scope, or arrive during the boot window before this machine has
 * learned its own serverId. On a `public: true` preview port an
 * unauthenticated request is proxied anyway, so "it didn't authenticate here"
 * is NOT sufficient grounds to hand it to tenant application code.
 *
 * The one refinement is identity: a session JWT minted for a DIFFERENT
 * workspace is the caller's own credential, not ours, when `scope` says who we
 * are and the caller is a member — see `OwnedJwtScope` for why that is the
 * RunHQ-previewing-RunHQ case and why anonymous callers never get a scope.
 *
 * WHOLE-VALUE, anchored at both ends: this judges a single query-parameter
 * value (`isRunHQOwnedQueryPair`), where the delimiters are unambiguous and
 * the value's own boundaries are the credential's. The header-line scan below
 * asks the containment question instead, from the same three shapes.
 *
 * Neither shape collides with what applications put in `?token=`: Vite's HMR
 * token and typical SSE credentials are opaque single-segment strings. An app
 * using a non-EdDSA JWT is also unaffected.
 */
function isRunHQIssuedCredential(value: string, scope?: OwnedJwtScope | null): boolean {
  if (!value) return false;

  if (value.startsWith(PREVIEW_SESSION_TOKEN_PREFIX)) {
    return PREVIEW_SESSION_TOKEN_WHOLE.test(value);
  }

  const staff = STAFF_PREVIEW_TOKEN_WHOLE.exec(value);
  if (staff) return isTcpPort(staff[1]);

  const jwt = JWT_WHOLE.exec(value);
  if (jwt) return isOwnWorkspaceSessionJwt(jwt[1], jwt[2], scope);

  return false;
}

/**
 * ---------------------------------------------------------------------------
 * WHO OWNS AN `Authorization` LINE — WITHOUT PARSING IT
 * ---------------------------------------------------------------------------
 *
 * WE DO NOT SEGMENT THE HEADER ANY MORE. Three successive attempts to decide
 * ownership by first cutting the field line into credentials each shipped a
 * new PARSER DIFFERENTIAL, and each differential was a live credential leak or
 * a deleted tenant header:
 *
 *   1. treat the line as ONE credential — `Bearer app, Bearer <RunHQ>` matched
 *      nothing, so RunHQ's token rode into tenant code;
 *   2. split on EVERY comma — a `Digest` credential's own comma-separated
 *      auth-params read as a dozen credentials, blew a cap, and DELETED the
 *      application's working authentication;
 *   3. split on commas but re-join anything not shaped `<scheme><whitespace>` —
 *      `Bearer <RunHQ token>` (a NON-BREAKING SPACE) was absorbed into the
 *      preceding component and never judged at all, while a quote-blind
 *      splitter read `opaque="a, b, c"` as several credentials and deleted the
 *      line again.
 *
 * Correctly segmenting `Authorization` is a genuinely hard parsing problem —
 * open-ended scheme names, quoted strings, parameter lists, every Unicode
 * space — and we lost it three times. So we stopped playing.
 *
 * THE QUESTION WE ACTUALLY HAVE is not "where does each credential begin and
 * end". It is "does this line contain a RunHQ credential?" That is answerable
 * WITHOUT segmenting anything, and without any cryptography:
 *
 *   - a workspace session JWT is recognisable by SHAPE (an EdDSA header over a
 *     payload carrying `userId` + `serverId` + `scope: 'server:connect'`);
 *   - a preview session token is recognisable by its literal `rhqpv1.` prefix
 *     followed by a body and a signature segment;
 *   - a staff preview token is recognisable by SHAPE
 *     (`<port>.<expMs>.<jobId>.<43-char sig>`);
 *   - the credential that authenticated THIS request is a value we already
 *     hold, so comparing against it is free;
 *   - under `AUTH_MODE=token` the workspace credential is an opaque static
 *     secret, but `TokenAuth.authenticate` is a plain string comparison
 *     (`src/auth/index.ts`), so testing a candidate against it is free too.
 *
 * SEARCH BY ANCHOR, NEVER BY RUN BOUNDARY. The first version of this scan cut
 * the line into MAXIMAL runs of the token alphabet and tested each run, which
 * quietly reintroduced a boundary decision — and with it the same class of bug
 * the splitters had. A single adjacent alphabet character hid a live
 * credential, both cases reproduced against the proxy:
 *
 *   - `Digest opaque="eyJ<workspace JWT>"` — the decoy `eyJ` and the JWT form
 *     ONE run; the run's first segment does not decode as our header, and the
 *     genuine JWT starting at the SECOND `eyJ` was never tested;
 *   - `Digest opaque="<staff token>x"` — one trailing base64url byte makes the
 *     signature segment 44 characters, so the exact-43 test failed and no
 *     shorter candidate was ever generated.
 *
 * So detection no longer depends on where anything starts or ends. Each arm
 * searches the raw line for its own anchor and evaluates in place:
 * `rhqpv1.` and the staff-token shape are matched by unanchored regular
 * expressions, which by construction try every start offset; the JWT arm walks
 * EVERY `eyJ` occurrence, because a global regex would consume the decoy and
 * skip the real anchor inside it.
 *
 * In `AUTH_MODE=cloud` — production — every RunHQ credential is shape
 * detectable, so nothing here costs a signature verification. THAT IS WHY
 * THERE IS NO ATTEMPT CAP: a cap existed only to bound expensive
 * verifications, it could be starved, and exceeding it deleted the
 * application's own header. Work is bounded instead by the LINE'S OWN LENGTH:
 * every segment is matched atomically, so each evaluation costs only the
 * distance to the next `.` and those distances telescope. No limit here can
 * make the scan miss a credential — see THE CEILING INVARIANT above, and the
 * single narrow exception `MAX_JWT_HEADER_SEGMENT_CHARS` documents.
 *
 * THE RESIDUAL, STATED HONESTLY. Because we scan the whole line rather than
 * isolating credentials, an application header that merely CONTAINS something
 * RunHQ-shaped — anywhere, including inside a quoted `Digest` parameter — is
 * withheld. That takes an EdDSA JWT scoped `server:connect` over a
 * `userId`/`serverId` payload, our literal `rhqpv1.` prefix over two base64url
 * segments, or a `<port>.<13-digit epoch>.<id>.<43-char base64url>` run,
 * sitting inside the application's own `Authorization`. The staff-token arm
 * widens that residual very slightly: because a range-rejected match resumes
 * one character after its START rather than after its end
 * (`lineCarriesStaffPreviewToken`), a value shaped like our token with an
 * out-of-range port is claimed on the strength of the in-range token spelled
 * inside it. Vanishingly unlikely, and all of it fails in the safe direction:
 * the tenant loses a header it almost certainly never sent, instead of RunHQ
 * losing a credential.
 */

/**
 * Does the line contain a workspace session JWT?
 *
 * Every `eyJ` is tried, not just the first, and not just the ones a maximal
 * run happens to begin with. A global regex is the wrong tool here: its match
 * would swallow a decoy anchor together with the real token that follows it,
 * then resume PAST the real anchor. `indexOf` in a loop is what actually
 * evaluates from each anchor.
 *
 * Work is linear-ish in the line. The header window is capped
 * (`MAX_JWT_HEADER_SEGMENT_CHARS`), which bounds how many anchors can reach the
 * same segment boundary; the payload behind it is unbounded but atomic, so it
 * is walked to the next `.` and no further. The payload MUST stay unbounded:
 * it carries `userName` and `userEmail`, which have no length limit.
 */
function lineCarriesWorkspaceSessionJwt(line: string, scope?: OwnedJwtScope | null): boolean {
  for (
    let anchor = line.indexOf(JWT_HEADER_ANCHOR);
    anchor !== -1;
    anchor = line.indexOf(JWT_HEADER_ANCHOR, anchor + 1)
  ) {
    JWT_FROM_ANCHOR.lastIndex = anchor;
    const match = JWT_FROM_ANCHOR.exec(line);
    if (match && isOwnWorkspaceSessionJwt(match[1], match[2], scope)) return true;
  }
  return false;
}

/**
 * Does the line contain a staff preview token?
 *
 * Unanchored, so leading glue on the port and trailing glue on the signature
 * are both irrelevant.
 *
 * A REJECTED MATCH MUST NOT CONSUME WHAT IT CONTAINS. The port range is the one
 * part of the shape a regex cannot express, so a structural match is validated
 * afterwards by `isTcpPort` — and when that validation fails the scan resumes
 * ONE CHARACTER AFTER THE MATCH'S START, not after its end. Resuming after the
 * end is how the previous round leaked: `9` in front of a genuine token forms
 * `95173.<exp>.<job>.<sig>`, which matches structurally, fails the range check,
 * and carried the real `5173.…` away with it — the header then went to tenant
 * code. The wider form is worse still: an outer `99999.<exp>.x.<39 filler
 * bytes>` borrows the token's own port segment as its 43-character signature
 * and swallows the credential whole.
 *
 * THE TRADE THIS MAKES, DELIBERATELY. Overlapping restarts mean an application
 * value crafted to look exactly like a staff token with an out-of-range port
 * (`99999.<13-digit epoch>.<b64>.<43 b64 chars>`) is now CLAIMED, because
 * `9999.…` inside it is a perfectly well-formed one. The earlier round chose
 * the opposite and kept that value the application's. That was the wrong way
 * round: over-claiming costs a hand-built header that was imitating our
 * credential, while under-claiming hands a live RunHQ credential to code we do
 * not control. This is a containment scanner; when precision and containment
 * conflict, containment wins. Pinned by "a structurally-matched but invalid
 * staff token does not consume what it contains" in
 * `preview-proxy.credentialForwarding.test.ts`.
 *
 * COST. The overlap is free, not quadratic: `lastIndex` still advances by at
 * least one every iteration and matches are found at strictly increasing
 * offsets, so each start offset in the line is examined exactly once across the
 * whole loop — the same total the regex engine would pay scanning the line
 * once. `preview-proxy.scanCost.test.ts` drives the shapes that would expose
 * it otherwise.
 */
function lineCarriesStaffPreviewToken(line: string): boolean {
  STAFF_PREVIEW_TOKEN_IN_LINE.lastIndex = 0;
  for (
    let match = STAFF_PREVIEW_TOKEN_IN_LINE.exec(line);
    match !== null;
    match = STAFF_PREVIEW_TOKEN_IN_LINE.exec(line)
  ) {
    if (isTcpPort(match[1])) {
      STAFF_PREVIEW_TOKEN_IN_LINE.lastIndex = 0;
      return true;
    }
    STAFF_PREVIEW_TOKEN_IN_LINE.lastIndex = match.index + 1;
  }
  return false;
}

/**
 * Does this header line contain a token whose SHAPE is RunHQ's?
 *
 * The whole ownership test in `AUTH_MODE=cloud`, and a free one in every mode —
 * no verification, no `auth.authenticate`, no cryptography. A caller that
 * resolved no ownership gets its entire answer from this, which is why it is a
 * plain synchronous predicate.
 */
function lineCarriesRunHQToken(value: string | undefined, scope?: OwnedJwtScope | null): boolean {
  if (!value) return false;
  return (
    PREVIEW_SESSION_TOKEN_IN_LINE.test(value) ||
    lineCarriesStaffPreviewToken(value) ||
    lineCarriesWorkspaceSessionJwt(value, scope)
  );
}

/**
 * The whitespace/comma-delimited words of a header line.
 *
 * Used ONLY to probe an `AUTH_MODE=token` workspace's opaque static secret,
 * which is operator-supplied and therefore has no alphabet we may assume — so
 * the base64url shape scans are the wrong tool for it. `\s` here covers every
 * Unicode space (U+00A0 included), so `Bearer <secret>` yields the secret
 * as its own word exactly as `Bearer <secret>` does.
 *
 * A static secret hidden inside a quoted parameter, or glued to a scheme with
 * no delimiter at all, is not found this way. Both are malformed shapes RunHQ's
 * own clients never produce, and the far more common placements — the whole
 * line, after a scheme, after a comma — are all covered. The credential that
 * authenticated the request is additionally matched by exact value, which is
 * alphabet-blind and catches it wherever it sits.
 */
function opaqueCredentialWords(line: string): string[] {
  return [...new Set(line.split(/[\s,]+/).filter(Boolean))];
}

/**
 * Which `Authorization` field LINES are RunHQ's to withhold.
 *
 * LINES, not credentials: we no longer claim to know where one credential ends
 * and the next begins. A line is either ours (any part of it is) or the
 * application's, and the two forwarders — the HTTP path, which sends Node's
 * normalized `req.headers`, and the WebSocket upgrade, which replays
 * `req.rawHeaders` line by line — both ask this same set.
 */
export interface AuthorizationOwnership {
  /**
   * The exact field-line values that are RunHQ's. Every other line is the
   * application's and is forwarded byte-for-byte.
   */
  runhqLines: ReadonlySet<string>;
}

const NO_AUTHORIZATION_OWNERSHIP: AuthorizationOwnership = {
  runhqLines: new Set<string>(),
};

/**
 * May this ONE `Authorization` field line be forwarded to the previewed
 * application, or is any part of it RunHQ's?
 *
 * The single decision point both forwarders use, which is what keeps them from
 * drifting apart — the previous round's leak survived on the WS path after
 * being closed on the HTTP one.
 *
 * ALL OR NOTHING PER LINE. If any part of the line is ours the WHOLE line is
 * withheld; the application's half is not salvaged. Rebuilding a partial
 * `Authorization` would mean segmenting it, which is precisely the thing this
 * design refuses to do.
 *
 * `ownership` is optional: a caller that resolved none passes none, and the
 * shape scan alone still runs for it.
 */
function authorizationLineIsRunHQ(
  value: string | undefined,
  ownership?: AuthorizationOwnership,
  scope?: OwnedJwtScope | null,
): boolean {
  if (value == null) return false;
  if (ownership?.runhqLines.has(value)) return true;
  return lineCarriesRunHQToken(value, scope);
}

/**
 * Every `Authorization` value the caller actually sent, in wire order.
 *
 * Deliberately NOT `req.headers.authorization`, which is Node's NORMALIZED
 * view: `authorization` sits on the parser's keep-the-first list, so a repeated
 * header collapses to its first value there while `rawHeaders` retains all of
 * them. Reading the normalized one and forwarding the raw ones is precisely
 * how a RunHQ credential in a second line reached tenant code — the same
 * one-value-when-the-wire-carries-many mistake as `scanQueryCredentials`
 * documents on the query side.
 *
 * Falls back to the normalized header when `rawHeaders` carries no
 * `Authorization` entry, so synthetic requests (tests, internal callers that
 * build a bare `{ headers }` object) are still judged.
 */
function authorizationHeaderValues(req: http.IncomingMessage): string[] {
  const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  const values: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'authorization') values.push(raw[i + 1]);
  }
  if (values.length > 0) return values;
  const normalized = req.headers.authorization;
  if (typeof normalized === 'string') return [normalized];
  if (Array.isArray(normalized)) return [...normalized];
  return [];
}

/** What decides whether one `Authorization` line is RunHQ's. */
interface AuthorizationOwnershipContext {
  auth: AuthService;
  /**
   * The exact credential value that authenticated this request, whatever
   * channel carried it (query, cookie, bearer, preview token), or null.
   * Matched as a SUBSTRING of the line — subject to
   * `MIN_SUBSTRING_MATCHABLE_CREDENTIAL_CHARS` — because it is our own value,
   * so no alphabet, delimiter or quoting subtlety can hide it.
   */
  authenticatedCredential: string | null;
  /** Under which workspace session JWTs count as ours — see `OwnedJwtScope`. */
  scope: OwnedJwtScope | null;
}

/**
 * How long the authenticating credential must be before an unrestricted
 * SUBSTRING hit is grounds to claim a header line.
 *
 * WHY A FLOOR AT ALL. `line.includes(<credential>)` is alphabet-blind, which is
 * exactly what makes it valuable — it finds our credential inside a quoted
 * parameter or glued to a scheme, where nothing else can. But an
 * `AUTH_MODE=token` workspace's static secret is operator-chosen and may be a
 * common word. Configured as `token`, a cookie-authenticated request had the
 * application's own `Bearer app-token-v2` DELETED, because `app-token-v2`
 * contains `token`. That is the application-credential-eaten bug again, this
 * time reached through the value arm.
 *
 * WHY 16. Below sixteen characters a value is not a credible secret in the
 * first place: at base64url density that is under 96 bits, and at
 * dictionary-word density it is a word an application is entitled to use in
 * its own credentials. Every credential RunHQ itself mints is far above it —
 * a workspace session JWT is several hundred characters, a preview session
 * token around a hundred and twenty, a staff preview token around seventy — so
 * the floor costs NOTHING in `AUTH_MODE=cloud`, which is production.
 *
 * WHAT IT COSTS ELSEWHERE, PRECISELY. Only an `AUTH_MODE=token` workspace with
 * a secret under sixteen characters, and only where that secret is hidden
 * inside a longer alphabet run — quoted, or glued to its scheme with no
 * delimiter. In its normal placements (the whole line, after a scheme, after a
 * comma) the static-secret probe still finds it as a delimited word, and a
 * genuine long opaque secret is still found anywhere by this arm. A short
 * secret buried inside an application's own credential string is the residual,
 * and it is a weaker secret than the one that leaks it.
 */
const MIN_SUBSTRING_MATCHABLE_CREDENTIAL_CHARS = 16;

/**
 * Is any part of this line RunHQ's?
 *
 * Three tests, none of them a parse and none of them cryptographic:
 *
 *   1. SHAPE — any candidate token in the line is one we mint. This settles
 *      every case in `AUTH_MODE=cloud`, which is production.
 *   2. EXACT VALUE — the line contains the credential that authenticated this
 *      request, and that credential is long enough for containment to mean
 *      something (`MIN_SUBSTRING_MATCHABLE_CREDENTIAL_CHARS`). Needed because
 *      `authenticateRequest` only inspects `Authorization` while the caller is
 *      still unauthenticated: a request that authenticates by cookie never
 *      tests its bearer at all, so "did we consume it" is not a question the
 *      line can answer for itself.
 *   3. STATIC SECRET (`AUTH_MODE=token` ONLY) — a candidate word equals the
 *      workspace's opaque secret, which matches no shape. `TokenAuth`
 *      compares strings, so each probe is free.
 *
 * WHY THE MODE GATE IS `=== 'token'` AND NOT `!== 'none'`.
 *   - `AUTH_MODE=none`: `NoAuth.authenticate` returns success for ANY string,
 *     so probing would claim every application bearer as RunHQ's and delete it.
 *     With auth disabled there is no RunHQ credential to protect, so shape is
 *     the only honest test — the same carve-out `authenticateRequest` makes
 *     when it consumes no query credential under it.
 *   - `AUTH_MODE=cloud`: `CloudAuth.authenticate` VERIFIES an Ed25519
 *     signature. It must never be called for an ownership decision, or a padded
 *     header becomes an unbounded verification amplifier — the pressure that
 *     produced the attempt cap, and through it the header deletions. It also
 *     buys nothing: everything CloudAuth accepts is an EdDSA JWT carrying
 *     `userId` + `serverId` + `scope`, which test 1 already recognises.
 */
async function lineIsRunHQCredential(
  line: string,
  ctx: AuthorizationOwnershipContext,
): Promise<boolean> {
  if (lineCarriesRunHQToken(line, ctx.scope)) return true;
  if (
    ctx.authenticatedCredential &&
    ctx.authenticatedCredential.length >= MIN_SUBSTRING_MATCHABLE_CREDENTIAL_CHARS &&
    line.includes(ctx.authenticatedCredential)
  ) {
    return true;
  }
  if (ctx.auth.mode !== 'token') return false;
  for (const word of opaqueCredentialWords(line)) {
    // "Is this RunHQ's credential", not "may it be used from here": a genuine
    // token refused only for its network is still ours to withhold.
    const result = await ctx.auth.authenticate(word, UNKNOWN_NETWORK);
    if (result.success || result.reason === 'network') return true;
  }
  return false;
}

/**
 * Decide ownership of EVERY `Authorization` line on the request.
 *
 * Over `req.rawHeaders`, because that is what the WS upgrade forwards and it
 * keeps repeated lines Node's normalized view discards. Identical lines
 * collapse — the verdict is a pure function of the line — so repetition buys
 * nothing.
 *
 * NO CAP. Nothing in `lineIsRunHQCredential` is expensive (see its doc), so
 * there is no work to bound, no starvation window to smuggle a credential
 * through, and no reason to ever delete an application's header for being long
 * or verbose. A 10-parameter `Digest` credential and a line holding a hundred
 * application bearers both come back unowned and are forwarded untouched.
 */
async function resolveAuthorizationOwnership(opts: {
  req: http.IncomingMessage;
  auth: AuthService;
  /** The credential value that authenticated this request, if any did. */
  authenticatedCredential: string | null;
  /** See `OwnedJwtScope`; null ⇒ shape alone. */
  scope: OwnedJwtScope | null;
}): Promise<AuthorizationOwnership> {
  const lines = [...new Set(authorizationHeaderValues(opts.req))];
  if (lines.length === 0) return NO_AUTHORIZATION_OWNERSHIP;

  const ctx: AuthorizationOwnershipContext = {
    auth: opts.auth,
    authenticatedCredential: opts.authenticatedCredential,
    scope: opts.scope,
  };
  const runhqLines = new Set<string>();
  for (const line of lines) {
    if (await lineIsRunHQCredential(line, ctx)) runhqLines.add(line);
  }
  return { runhqLines };
}

/**
 * A credential the caller PRESENTED, before anything has decided whether it is
 * valid. `name` is the query parameter it arrived under, or null when it came
 * from the preview cookie / `Authorization` header.
 */
export interface PresentedCredential {
  name: string | null;
  value: string;
}

/**
 * How many distinct query-credential values one request may be authenticated
 * against.
 *
 * WHY A CAP AT ALL. Every value has to get a chance — a URL routinely carries
 * two `?token=` pairs, since `toProxyUrl` appends RunHQ's own credential AFTER
 * whatever query the previewed path already had — but the count must be
 * bounded, or a padded URL turns one request into thousands of signature
 * verifications (a 16KB query string is roughly 2000 parameters).
 *
 * WHY EXCEEDING IT FAILS CLOSED. A cap that simply falls through is a smuggling
 * channel. Pad the query with junk `token=` values and RunHQ's real credential
 * is pushed past the authentication window: it is never authenticated, so it is
 * never recorded as consumed, and an opaque credential matches no shape either
 * — so it would sail straight into tenant code. Above the cap we cannot
 * determine WHICH value is ours, so none of that name's values may be
 * forwarded. Padding can then only cause the padded parameter to be dropped; it
 * can never smuggle a credential through.
 *
 * WHY 8 IS SAFE. The only real source of duplication is `toProxyUrl` appending
 * one token after an application's existing one, giving at most 2. Eight leaves
 * a wide margin before any legitimate request could ever be affected.
 */
const MAX_QUERY_CREDENTIAL_ATTEMPTS = 8;

/** The query parameter names that can carry a credential, in precedence order. */
const CREDENTIAL_QUERY_PARAMS = [RUNHQ_OWNED_QUERY_PARAM, GENERIC_TOKEN_QUERY_PARAM] as const;

/** What a query string holds by way of candidate credentials. */
interface QueryCredentialScan {
  /**
   * Distinct, non-empty credential values in precedence order — all
   * `__preview_token` values before any `token` value — capped at
   * `MAX_QUERY_CREDENTIAL_ATTEMPTS`.
   */
  candidates: PresentedCredential[];
  /**
   * Names with MORE values than the cap could accommodate. Ownership of those
   * values is undecidable — we never got to try them — so every one of them is
   * withheld from the forwarded request. See `MAX_QUERY_CREDENTIAL_ATTEMPTS`.
   */
  unresolvable: ReadonlySet<string>;
}

const NO_QUERY_CREDENTIALS: QueryCredentialScan = {
  candidates: [],
  unresolvable: new Set<string>(),
};

/**
 * Scan a path+query for the values that could be credentials.
 *
 * Deliberately NOT `searchParams.get()`, which returns only the FIRST value —
 * the same first-value-only flaw that let a duplicate `?token=` slip past the
 * strip. Reading only the first value here meant RunHQ's own credential, when
 * it sat second, was never even offered to `authenticate()`: some other channel
 * (the cookie) authenticated instead, nothing was recorded as consumed, and an
 * OPAQUE credential — invisible to the shape rules — was forwarded to tenant
 * code.
 *
 * This ONE scanner is what both authentication and stripping use, on the same
 * raw bytes with the same decoder. That is deliberate: the strip matches a
 * consumed credential by VALUE, so if the two sides ever decoded a pair
 * differently, the credential would fail to match its own pair and leak.
 *
 * Duplicate values collapse, so an attacker cannot buy extra verifications by
 * repeating one string. A name whose values do not all fit inside the cap is
 * reported as unresolvable rather than silently truncated — see
 * `MAX_QUERY_CREDENTIAL_ATTEMPTS` for why that must fail closed.
 */
function scanQueryCredentials(pathAndQuery: string): QueryCredentialScan {
  const qIdx = pathAndQuery.indexOf('?');
  if (qIdx === -1) return NO_QUERY_CREDENTIALS;

  const byName = new Map<string, string[]>(CREDENTIAL_QUERY_PARAMS.map((n) => [n, []]));
  const seen = new Set<string>();
  let found = false;
  for (const pair of pathAndQuery.slice(qIdx + 1).split('&')) {
    const eq = pair.indexOf('=');
    const bucket = byName.get(decodeParamName(eq === -1 ? pair : pair.slice(0, eq)));
    if (!bucket) continue;
    const value = eq === -1 ? '' : decodeParamName(pair.slice(eq + 1));
    if (!value || seen.has(value)) continue;
    seen.add(value);
    bucket.push(value);
    found = true;
  }
  if (!found) return NO_QUERY_CREDENTIALS;

  // Fill the attempt window in precedence order. A value that does not fit
  // marks its whole name unresolvable — every value of that name is then
  // withheld, so a value is either TRIED or STRIPPED, never neither. That
  // invariant is what makes padding unable to starve the real credential.
  const candidates: PresentedCredential[] = [];
  const unresolvable = new Set<string>();
  for (const name of CREDENTIAL_QUERY_PARAMS) {
    for (const value of byName.get(name) ?? []) {
      if (candidates.length >= MAX_QUERY_CREDENTIAL_ATTEMPTS) {
        unresolvable.add(name);
        continue;
      }
      candidates.push({ name, value });
    }
  }
  return { candidates, unresolvable };
}

/**
 * The credential RunHQ actually consumed to authorize THIS request, when it
 * arrived in the query string: the parameter name it came under, and the exact
 * value. Both are needed — the name alone cannot distinguish RunHQ's `token`
 * pair from the application's when a URL carries two of them, and the value
 * alone cannot be recognised when it is an opaque deployment secret
 * (`AUTH_MODE=token`'s static token matches no known credential shape).
 */
export interface ConsumedQueryCredential {
  /**
   * `token` or `__preview_token` — whichever the credential arrived under.
   * Carried for diagnostics and for callers that need to know the channel; the
   * strip itself matches on `value` alone (see `isRunHQOwnedQueryPair`).
   */
  name: string;
  /** The exact (decoded) credential value RunHQ consumed. */
  value: string;
}

/**
 * Is this ONE query pair RunHQ's to withhold from the previewed application?
 *
 * Three independent grounds, evaluated against the pair's OWN value:
 *   1. the name is RunHQ's namespaced parameter — ours outright, whatever it
 *      holds, so an expired or forged value never reaches tenant code either;
 *   2. the value IS the credential RunHQ consumed on this request, under ANY
 *      parameter name — true even when it is opaque and matches no shape;
 *   3. it is a `token` whose value is recognisably RunHQ-issued, whether or not
 *      it authorized anything here (see `isRunHQIssuedCredential`).
 *
 * Everything else is the application's and is forwarded untouched.
 *
 * Rule 2 is deliberately name-INDEPENDENT. The consumed credential is by
 * definition a live RunHQ credential that just authorized this request, and
 * tenant code does not care which key it arrived under — forwarding it as
 * `?foo=` leaks exactly as much as forwarding it as `?token=`. Requiring the
 * name to match too left a reachable hole under `AUTH_MODE=token`, whose
 * static token is opaque and so invisible to rule 3:
 * `?__preview_token=<STATIC>&token=<STATIC>` forwarded the second pair. The
 * only false positive this can produce is an application parameter that is
 * byte-identical to RunHQ's credential — which means the application already
 * possesses that credential, so dropping it costs nothing not already lost.
 *
 * Rule 3, by contrast, IS confined to the name `token`: broadening a SHAPE
 * match would let the 4-segment staff-token pattern swallow innocent values
 * like a four-part version in `?v=`.
 */
function isRunHQOwnedQueryPair(
  name: string,
  value: string,
  consumed?: ConsumedQueryCredential | null,
  unresolvable?: ReadonlySet<string>,
  scope?: OwnedJwtScope | null,
): boolean {
  if (RUNHQ_OWNED_QUERY_PARAMS.has(name)) return true;
  if (consumed && value === consumed.value) return true;
  // This name had more values than the authentication window could try, so we
  // never learned which one was ours — withhold them all rather than guess.
  if (unresolvable?.has(name)) return true;
  return name === GENERIC_TOKEN_QUERY_PARAM && isRunHQIssuedCredential(value, scope);
}

/**
 * The predicate for stripping RunHQ's credentials out of `pathAndQuery`.
 *
 * The unresolvable-name set is derived from the URL BEING SANITIZED, not from
 * the request URL, so a `Referer` carrying its own over-cap parameter is judged
 * on its own contents — which is the only self-consistent reading.
 */
function runhqCredentialFilter(
  pathAndQuery: string,
  consumed?: ConsumedQueryCredential | null,
  scope?: OwnedJwtScope | null,
): QueryPairPredicate {
  const { unresolvable } = scanQueryCredentials(pathAndQuery);
  return (name, value) => isRunHQOwnedQueryPair(name, value, consumed, unresolvable, scope);
}

/**
 * Strip the credentials RunHQ consumed from a URL before forwarding it upstream.
 *
 * `consumed` names AND holds the query credential RunHQ actually used to
 * authorize this request (see `authenticateRequest`'s `queryTokenParam` /
 * `presentedToken` / `authenticatedVia`), or is null when RunHQ authorized the
 * caller some other way — cookie, `Authorization` header, public port. It is
 * matched pair-by-pair BY VALUE, so a second `?token=` sharing the name but
 * not the value is left alone, while the credential itself is removed wherever
 * it appears.
 *
 * This distinction is the whole point. `token` is far too generic a name for a
 * proxy to claim unconditionally: Vite authenticates its HMR WebSocket with
 * `?token=`, and any `EventSource`/SSE endpoint must carry its credential in
 * the URL because `EventSource` cannot set headers. Eating those produced
 * three separate, unrelated-looking failures in a tenant app (dead event
 * stream, hot reload never firing) that all looked like application bugs.
 *
 * So a `?token=` that neither authenticated anything NOR looks RunHQ-issued
 * belongs to the application and is forwarded untouched; anything that is (or
 * merely resembles) our own credential is removed — see
 * `isRunHQIssuedCredential` for why resemblance has to be enough.
 */
export function stripAuthParams(
  pathAndQuery: string,
  consumed?: ConsumedQueryCredential | null,
  scope?: OwnedJwtScope | null,
): string {
  return stripQueryParams(pathAndQuery, runhqCredentialFilter(pathAndQuery, consumed, scope));
}

/**
 * Remove RunHQ credentials from an outbound `Referer` header.
 *
 * The clean-URL 302 that gets a credential out of the address bar only fires
 * when a cookie is being set. On every other request a credential that arrived
 * in the query string stays in the URL — and the proxy sets
 * `Referrer-Policy: same-origin`, under which the previewed application IS the
 * same origin. So the browser attaches the full URL, credential included, as
 * `Referer` on every subresource, XHR and WebSocket the page makes, and the
 * header spread in `proxyRequest` forwarded it verbatim into tenant code.
 *
 * Applies the identical per-pair rule as `stripAuthParams`, so the rest of the
 * Referer — scheme, host, path, the application's own parameters — survives
 * byte-for-byte. A Referer that is not a parseable absolute URL is forwarded
 * unchanged: mangling a header we don't understand is worse than passing it on.
 */
export function sanitizeReferer(
  referer: string | undefined,
  consumed?: ConsumedQueryCredential | null,
  scope?: OwnedJwtScope | null,
): string | undefined {
  if (!referer || !referer.includes('?')) return referer;
  try {
    // Parse only to validate — the strip itself works on the raw bytes, since
    // `URL`'s own serializer would re-encode the parts we must not touch.
    new URL(referer);
  } catch {
    return referer;
  }
  // A browser never sends a fragment in Referer, but a non-browser client can;
  // split it off so it can't be absorbed into the last surviving pair.
  const hashIdx = referer.indexOf('#');
  const base = hashIdx === -1 ? referer : referer.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? '' : referer.slice(hashIdx);
  return stripQueryParams(base, runhqCredentialFilter(base, consumed, scope)) + fragment;
}

/**
 * Build the `Location` for the post-auth token-strip redirect: the caller's own
 * URL minus RunHQ's parameter, the credential RunHQ just consumed, and the
 * gateway's loop counter. Returns the input unchanged when there is nothing to
 * remove, which callers use as the signal to skip the redirect entirely.
 *
 * The application's parameters survive — including a `?token=` that authorized
 * nothing, which belongs to the app. Previously this deleted `token`
 * unconditionally, so opening a preview link that carried BOTH RunHQ's token
 * and the app's own `?token=` silently dropped the app's from the address bar.
 */
export function stripConsumedTokensFromLocation(
  pathAndQuery: string,
  consumed?: ConsumedQueryCredential | null,
  scope?: OwnedJwtScope | null,
): string {
  const isRunHQOwned = runhqCredentialFilter(pathAndQuery, consumed, scope);
  return stripQueryParams(
    pathAndQuery,
    (name, value) => name === '__pg_attempts' || isRunHQOwned(name, value),
  );
}

/**
 * Force a request target to a same-origin relative reference.
 *
 * Guards against a request line in absolute form, or one starting `//host` /
 * `\\host`, being echoed into a `Location` header where a browser would read it
 * as another origin.
 */
function sameOriginLocation(pathAndQuery: string): string {
  return '/' + pathAndQuery.replace(/^[/\\]+/, '');
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

/**
 * Look up the preview auth token in the cookie jar.
 *
 * Cookies are named `preview_token-<scope>`, where `scope` is
 * `getPreviewCookieScope(machineId)` — the workspace's own Fly app name on
 * Fly, or the raw machineId off Fly (see preview-host.ts). Naming the
 * cookie by scope rather than the raw, request-derived machineId means an
 * upstream proxy (e.g. the Cloudflare Worker on `*.<previewDomain>/*`) can
 * filter cross-tenant cookie escape using the SAME value it used to route
 * to the upstream, so a crafted Host can't pair one workspace's cookie with
 * another's server.
 *
 * `cookieScope` is checked first. Two fallbacks are also honored so a
 * caller mid-migration isn't logged out: the raw `machineId`-suffixed name
 * (cookies set before app-scoping existed, or set by a request that had no
 * scope to compute), and the legacy unsuffixed `preview_token` name
 * (cookies set by older deployments). New auths always set the
 * scope-suffixed name.
 *
 * Pass an empty string for `machineId` (or omit it) to skip that fallback
 * lookup — useful in path-based local-dev where there's no machineId in
 * the request URL.
 */
export function getPreviewTokenCookie(
  cookies: Record<string, string>,
  machineId?: string | null,
  cookieScope?: string | null,
): string | undefined {
  // Current: scoped to the Fly app name. Legacy: scoped to the machineId —
  // still read so an in-flight session is not logged out during migration.
  if (cookieScope) {
    const scoped = cookies[`preview_token-${cookieScope}`];
    if (scoped) return scoped;
  }
  if (machineId) {
    const suffixed = cookies[`preview_token-${machineId}`];
    if (suffixed) return suffixed;
  }
  return cookies['preview_token'];
}

/**
 * Build the Set-Cookie value for a successful preview auth.
 *
 * Exported so test suites can pin the format. See `authenticateRequest`
 * for the design rationale on Domain= scope and the cookie-name suffix.
 */
export function buildPreviewTokenSetCookie(args: {
  token: string;
  maxAgeSeconds: number;
  insecure: boolean;
  cookieDomain: string | null | undefined;
  scope: string | null | undefined;
}): string {
  const { token, maxAgeSeconds, insecure, cookieDomain, scope } = args;
  const name = scope ? `preview_token-${scope}` : 'preview_token';
  const cookieSuffix = insecure ? '' : '; SameSite=None; Secure; Partitioned';
  const domainSuffix = cookieDomain ? `; Domain=.${cookieDomain}` : '';
  return `${name}=${token}; HttpOnly; Max-Age=${maxAgeSeconds}${cookieSuffix}; Path=/${domainSuffix}`;
}

/**
 * Set-Cookie for a validated staff preview token, so the token rides subsequent
 * asset + WebSocket requests instead of only the first navigation's query string
 * (relative assets and the HMR upgrade don't inherit `?__preview_token`).
 *
 * Strictly safer than leaving the token in the URL: the cookie is HttpOnly,
 * machine-scoped by name, and the token stays port + job + expiry bound —
 * `validateStaffPreviewToken` re-checks the exact port and current job on every
 * request, so the broad `Domain=.<previewDomain>` cannot authorize another port
 * or ticket. Max-Age is capped to the token's own expiry so the cookie never
 * outlives the token it carries.
 */
function buildStaffPreviewCookie(
  token: string,
  opts: { insecure: boolean; cookieDomain: string | null | undefined; scope: string | null | undefined },
): string {
  // Token shape is `port.exp.jobId.sig`; segment 1 is the absolute epoch-ms expiry.
  const expMs = Number(token.split('.')[1]);
  const maxAgeSeconds = Number.isFinite(expMs)
    ? Math.max(Math.floor((expMs - Date.now()) / 1000), 1)
    : 60;
  return buildPreviewTokenSetCookie({ token, maxAgeSeconds, ...opts });
}

/** Preview-credential hooks. All optional: absent ⇒ no SERVER_TOKEN on this
 *  workspace, and behaviour is exactly as before this feature. */
export interface PreviewAuthOptions {
  /** Verify a preview session token (services/preview/previewSessionToken). */
  verifyPreviewToken?: (token: string) => PreviewSessionClaims | null;
  /** Mint one for a freshly authenticated user. */
  mintPreviewToken?: (claims: PreviewSessionClaims) => string;
  /** Cookie name suffix, `getPreviewCookieScope(machineId)`. */
  cookieScope?: string | null;
}

/**
 * Best-effort JWT expiry, as an absolute epoch-ms value taken from the
 * token's own `exp` claim — or null when `token` isn't a parseable JWT or
 * carries no `exp`. This is the EXACT value (no flooring), so a minted
 * preview token's `expMs` can be pinned to it and never outlive the
 * session that produced it. Use `maxAgeFromToken` for the cookie's Max-Age
 * instead, which floors for practicality — the two are deliberately not
 * the same number.
 */
function jwtExpMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length === 3) {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (typeof payload.exp === 'number') return payload.exp * 1000;
    }
  } catch { /* fall through to null */ }
  return null;
}

/**
 * Cookie Max-Age, in seconds from now (minimum 60s; default 24h when
 * `token` isn't a parseable JWT or carries no `exp` claim). Shared by every
 * place that sizes a preview cookie's lifetime off the credential that just
 * authenticated it.
 *
 * Floored to 60s so a token that happens to expire in the next few seconds
 * still gets a cookie a browser can actually use for this one request —
 * that floor must NOT leak into the minted token's own `expMs` (see
 * `jwtExpMs`), or the preview token would outlive the session it was
 * minted from.
 */
function maxAgeFromToken(token: string): number {
  const expMs = jwtExpMs(token);
  if (expMs === null) return 86400;
  return Math.max(Math.floor((expMs - Date.now()) / 1000), 60);
}

/**
 * Set-Cookie value that immediately expires a legacy-named preview cookie.
 * `scope` is the name to clear — pass the raw `machineId` to expire
 * `preview_token-<machineId>`, or `''` to expire the fully unsuffixed
 * `preview_token` (see `buildPreviewTokenSetCookie`, which drops the suffix
 * entirely when its `scope` arg is falsy). Emitted alongside a freshly
 * minted `preview_token-<scope>` cookie whenever the newly minted scope
 * differs from the raw `machineId` (i.e. on Fly, once a workspace has an
 * app-scoped cookie), so the browser stops holding — and sending — a
 * credential under an old, broader name. Unconditional within that case:
 * it's cheap and safe to ask the browser to clear a cookie it never had.
 */
function buildLegacyCookieExpiry(
  scope: string,
  cookieDomain: string | null | undefined,
  insecure: boolean,
): string {
  return buildPreviewTokenSetCookie({
    token: '',
    maxAgeSeconds: 0,
    insecure,
    cookieDomain,
    scope,
  });
}

/**
 * Authenticate a preview request via cookie, query token, Bearer header, or auth mode fallback.
 * Returns `{ authenticated, setCookieHeader }`.
 *
 * `machineId` (when set) is the destination machineId from the parsed
 * preview URL. `previewAuth.cookieScope` — normally
 * `getPreviewCookieScope(machineId)`, computed by the caller from THIS
 * machine's own env, never from the request — is what actually names the
 * auth cookie; `machineId` itself is used only as a fallback lookup and as
 * the name of a legacy cookie this function may need to expire. An upstream
 * proxy (Cloudflare Worker) uses the same scope value to strip cookies
 * bound to OTHER workspaces from cross-tenant requests.
 * Pass `''` / `undefined` for path-based local-dev where machineId
 * isn't part of the URL.
 *
 * `setCookieHeader` may carry more than one cookie: minting a preview token
 * under the scoped name also expires any legacy `preview_token-<machineId>`
 * cookie still holding a broader credential (see `buildLegacyCookieExpiry`).
 */
export async function authenticateRequest(
  req: http.IncomingMessage,
  cookies: Record<string, string>,
  auth: AuthService,
  insecure?: boolean,
  cookieDomain?: string | null,
  machineId?: string | null,
  previewAuth?: PreviewAuthOptions,
): Promise<{
  authenticated: boolean;
  setCookieHeader: string[] | null;
  presentedToken: string | null;
  /**
   * Every credential the caller presented through the FIRST channel that
   * presented anything (all query values, else the cookie, else the bearer
   * header). Surfaced so a caller's secondary validator — the staff preview
   * token — gets a chance at each one: reading a single value meant a valid
   * staff token appended after an application's own `?token=` was never
   * validated and that user was denied.
   */
  presentedCredentials: PresentedCredential[];
  /**
   * Name of the query parameter that supplied `presentedToken`
   * (`__preview_token` or `token`), or null when the token came from the
   * cookie / `Authorization` header instead. Combined with `authenticatedVia`
   * — or with a caller's own secondary validation, e.g. the staff-preview
   * token — this tells the proxy whether a `?token=` in the URL was RunHQ's
   * credential (strip it) or the application's own (forward it).
   */
  queryTokenParam: string | null;
  /** Which credential channel actually authorized the caller. */
  authenticatedVia: 'query' | 'cookie' | 'bearer' | 'preview-token' | 'auth-disabled' | null;
  /**
   * True when the `Authorization` field line Node NORMALIZED onto
   * `req.headers` carries anything of RunHQ's — a token we recognise by shape
   * ANYWHERE in the line, or the exact credential that authenticated this
   * request — and must therefore be withheld from the previewed application.
   * DERIVED from `authorization` below via `authorizationLineIsRunHQ`, so the
   * HTTP and WebSocket paths cannot disagree, and decided independently of
   * which channel actually authenticated this request. False for a line that
   * is entirely the application's own, which is forwarded untouched.
   *
   * This governs the HTTP path, which forwards `req.headers` and so can carry
   * only that one line. Anything forwarding RAW headers (the WS upgrade) must
   * use `authorization` below instead — a single boolean cannot describe
   * repeated lines that do not share an owner.
   */
  authorizationIsRunHQ: boolean;
  /**
   * Which of the request's `Authorization` LINES are RunHQ's, decided over
   * `req.rawHeaders` so repeated lines Node's normalized view discards are
   * judged too. No cap and no fail-closed path: nothing in the decision is
   * expensive. See `resolveAuthorizationOwnership`.
   */
  authorization: AuthorizationOwnership;
  /**
   * Under which workspace session JWTs on this request count as RunHQ's own
   * (see `OwnedJwtScope`). Non-null only for a caller this workspace
   * authenticated, on a workspace that knows its own serverId; null means
   * shape alone decides, exactly as for the anonymous paths. Every strip the
   * forwarders perform for this request must be judged under this same scope.
   */
  ownedJwtScope: OwnedJwtScope | null;
  /** Identity behind a successful SESSION auth — null for staff-token/public/anonymous callers. */
  user: { userId: string; userName: string | null; isOwner: boolean } | null;
  /**
   * What the network policy needs to re-judge the session credential that
   * authenticated (a long-lived preview socket keeps it). Null when no session
   * credential did.
   */
  credential: NetworkCredential | null;
  /**
   * Set when a genuine RunHQ credential was presented but the network policy
   * refused it from this address (its `net` claim, or a bypass that is not
   * this person's) and nothing else authenticated. The caller answers with the
   * refusal rather than the sign-in redirect, which would only loop.
   */
  networkRefusal: IpNotAllowedBody | null;
}> {
  // The address the ingress gate resolved for this request — what every
  // credential below is judged against.
  const network = networkContextOf(req);
  let networkRefusal: IpNotAllowedBody | null = null;
  let credential: NetworkCredential | null = null;
  // A session credential's verdict: success records what to re-judge it by; a
  // network refusal is remembered (the first one wins) for the caller.
  const noteResult = (r: AuthResult): boolean => {
    if (r.success) {
      credential = r.credential ?? { userId: r.userId ?? null };
      return true;
    }
    if (r.reason === 'network' && r.network) networkRefusal ??= r.network;
    return false;
  };
  let authenticated = false;
  let setCookieHeader: string[] | null = null;
  let queryTokenParam: string | null = null;
  let authenticatedVia: 'query' | 'cookie' | 'bearer' | 'preview-token' | 'auth-disabled' | null =
    null;
  // The raw token string the caller presented (query → cookie → bearer),
  // upgraded to the value that actually authenticated once one does.
  let presentedToken: string | null = null;
  let user: { userId: string; userName: string | null; isOwner: boolean } | null = null;
  // Returns the captured user (in addition to assigning the outer `user`) so
  // callers that need to mint a preview token right after calling this can
  // use the return value directly — `user` itself is a `let` mutated only
  // through this closure, so TS's control-flow narrowing can't see through a
  // `captureUser(result)` call to prove `user` is non-null afterward.
  const captureUser = (
    r: { userId?: string; userName?: string; isOwner?: boolean },
  ): { userId: string; userName: string | null; isOwner: boolean } | null => {
    if (!r.userId) return null;
    const captured = { userId: r.userId, userName: r.userName ?? null, isOwner: r.isOwner ?? false };
    user = captured;
    return captured;
  };

  const url = new URL(req.url || '/', `http://${req.headers.host}`);

  // AUTH_MODE=none (self-hosted / local dev): `NoAuth.authenticate` ignores its
  // argument and returns success for ANY string. Attempting credential
  // consumption under it therefore "succeeds" against whatever the caller
  // happened to send — so an application's opaque `?token=` (Vite HMR, an SSE
  // endpoint) was recorded as RunHQ's consumed credential, stripped from the
  // forwarded URL, minted into a preview cookie, and the browser bounced to a
  // clean URL. `/sse?token=vite-hmr-opaque` arrived upstream as `/`.
  //
  // With auth disabled there is nothing to consume: fall straight through to
  // the auth-disabled branch below, which authorizes the caller and captures
  // NoAuth's synthesized local identity. Nothing is marked consumed, so
  // `stripAuthParams` still removes RunHQ's own `__preview_token` (owned by
  // name) and anything RunHQ-shaped, and leaves the application's alone.
  const authDisabled = auth.mode === 'none';

  // The credential value that actually authenticated this request, set by
  // whichever channel succeeded and read by the ownership decision at the end
  // of this function. Tracked separately from `presentedToken`, which keeps
  // the FIRST value the caller presented even when a later channel is the one
  // that authenticated — a bearer that succeeds behind a cookie that failed,
  // for instance. Ownership needs the value that WON, exactly.
  let authenticatedCredential: string | null = null;

  const queryCandidates = authDisabled ? [] : scanQueryCredentials(req.url || '/').candidates;
  // The values a secondary validator (the staff preview token) may be offered:
  // those of the FIRST channel that presented anything, exactly as the old
  // single `presentedToken` was sourced query → cookie → bearer.
  let presentedCredentials: PresentedCredential[] = queryCandidates;

  for (const candidate of queryCandidates) {
    // Name and value always describe the SAME candidate: the first presented
    // while none has authenticated, and the successful one once one does.
    if (!presentedToken) {
      presentedToken = candidate.value;
      queryTokenParam = candidate.name;
    }
    const result = await auth.authenticate(candidate.value, network);
    if (!noteResult(result)) continue;
    {
      const queryToken = candidate.value;
      authenticated = true;
      authenticatedVia = 'query';
      authenticatedCredential = queryToken;
      // The credential that ACTUALLY authenticated — not the first candidate.
      // The strip matches on value, so recording the wrong one would either
      // leak RunHQ's credential or delete the application's.
      presentedToken = queryToken;
      queryTokenParam = candidate.name;
      const authedUser = captureUser(result);
      const maxAge = maxAgeFromToken(queryToken);
      // Cookie design — two layers of cross-tenant defense:
      //
      // 1. Cookie name carries the scope suffix (`preview_token-<scope>`,
      //    `scope` = `getPreviewCookieScope(machineId)` — the workspace's
      //    own Fly app name on Fly, else the machineId). An upstream proxy
      //    (e.g. cloudflare-workers/preview-router/) parses that same app
      //    name from the URL on every forwarded request and strips any
      //    `preview_token-<other>` cookies before the upstream fetch.
      //    Cookies bound to one workspace never reach another workspace's
      //    upstream when traffic flows through the Worker.
      //
      // 2. Domain=.<previewDomain> is intentional. The auth cookie is
      //    shared across all `<port>-<mid>.<previewDomain>` hostnames so
      //    a frontend on one preview port can auth a cross-port `fetch()`
      //    to a backend on another port within the same workspace
      //    (preserving developer UX for decoupled SPA + backend setups).
      //
      // Residual exposure not covered by the above:
      //   • JS-side cookie tossing (`document.cookie = "...; domain=<zone>"`)
      //     is only blocked by getting <zone> on the Public Suffix List.
      //   • Direct hits to the workspace's own host bypass any upstream proxy; in
      //     gray-cloud the wildcard CNAME serves browsers directly so the
      //     firewall doesn't apply, but Domain=<zone> cookies still don't
      //     travel cross-tenant because the destination is a different
      //     hostname, outside the preview zone, not matching `Domain=<zone>`.
      //
      // When we migrate to the dot URL shape (`<port>.<mid>.<previewDomain>`),
      // narrow Domain= to `.<mid>.<previewDomain>` for true per-workspace
      // isolation that doesn't depend on the proxy layer.
      //
      // Store a PREVIEW-scoped credential, never the workspace session JWT.
      // The session token is used once, here, to authenticate, and then
      // discarded — absent a mint hook (no SERVER_TOKEN) the session token
      // itself is stored, exactly as before this feature. `expMs` comes from
      // the session token's own `exp` when parseable, so a minted preview
      // token can never outlive the session that produced it — the cookie's
      // Max-Age is allowed to floor to a livable minimum, but the token's
      // own claimed expiry must not.
      const scope = previewAuth?.cookieScope ?? machineId;
      const expMs = jwtExpMs(queryToken) ?? maxAge * 1000 + Date.now();
      // The preview token inherits the session's network clause, so the
      // derived credential is held to the same allowlist and bypass expiry.
      const net = result.credential?.net;
      const issuedAtMs = result.credential?.issuedAtMs;
      // A local session's id (Community): the preview credential ends when that session does.
      const sessionId = result.credential?.sessionId;
      const cookieValue =
        previewAuth?.mintPreviewToken && authedUser
          ? previewAuth.mintPreviewToken({
            ...authedUser,
            expMs,
            ...(net && { net }),
            ...(issuedAtMs !== undefined && { issuedAtMs }),
            ...(sessionId !== undefined && { sessionId }),
          })
          : queryToken;
      const cookiesToSet = [
        buildPreviewTokenSetCookie({
          token: cookieValue,
          maxAgeSeconds: maxAge,
          insecure: !!insecure,
          cookieDomain,
          scope,
        }),
      ];
      // The scope just minted under differs from the raw machineId (i.e.
      // we're on Fly, app-scoped) — expire any legacy `preview_token-<mid>`
      // cookie, AND the older fully-unsuffixed `preview_token` cookie (from
      // before machineId-scoping existed at all), so the browser stops
      // holding a broader credential under either old name. Without the
      // unsuffixed expiry, a browser still holding it would keep a workspace
      // session JWT alive in it until that cookie's own (up to 24h) Max-Age.
      if (machineId && scope !== machineId) {
        cookiesToSet.push(buildLegacyCookieExpiry(machineId, cookieDomain, !!insecure));
        cookiesToSet.push(buildLegacyCookieExpiry('', cookieDomain, !!insecure));
      }
      setCookieHeader = cookiesToSet;
    }
    break;
  }

  // Preview session token (cookie or query). Checked before the workspace-session
  // cookie path because the same cookie name carries either credential during
  // the migration window.
  if (!authenticated && !authDisabled && previewAuth?.verifyPreviewToken) {
    const candidate =
      getPreviewTokenCookie(cookies, machineId, previewAuth.cookieScope) ??
      // Same every-value rule as above: a preview session token appended after
      // the application's own `?token=` must still be found.
      queryCandidates.find((c: PresentedCredential) =>
        c.value.startsWith(PREVIEW_SESSION_TOKEN_PREFIX),
      )?.value;
    if (candidate?.startsWith(PREVIEW_SESSION_TOKEN_PREFIX)) {
      const c = previewAuth.verifyPreviewToken(candidate);
      // A derived credential: judged by the same network rule as the session
      // it was minted from (its inherited `net` clause + the live policy).
      const refusal = c ? auth.networkRefusal(previewCredential(c), network) : null;
      if (refusal) networkRefusal ??= refusal;
      if (c && !refusal) {
        credential = previewCredential(c);
        authenticated = true;
        authenticatedVia = 'preview-token';
        authenticatedCredential = candidate;
        user = { userId: c.userId, userName: c.userName, isOwner: c.isOwner };
      }
    }
  }

  if (!authenticated && !authDisabled) {
    const cookieToken = getPreviewTokenCookie(cookies, machineId, previewAuth?.cookieScope);
    if (cookieToken) {
      if (presentedCredentials.length === 0) {
        presentedCredentials = [{ name: null, value: cookieToken }];
      }
      if (!presentedToken) presentedToken = cookieToken;
      const result = await auth.authenticate(cookieToken, network);
      if (noteResult(result)) {
        authenticated = true;
        authenticatedVia = 'cookie';
        authenticatedCredential = cookieToken;
        const authedUser = captureUser(result);
        // Self-healing upgrade: this cookie held the workspace SESSION JWT.
        // The preview-token branch above sets `authenticated = true` and
        // this whole block is guarded by `!authenticated` (top of the
        // function), so a cookie that already holds a valid preview token
        // never reaches here — only a legacy session-JWT cookie does. Mint
        // a preview token and swap it in so the browser stops carrying the
        // session JWT going forward — no logout, no re-auth required.
        if (previewAuth?.mintPreviewToken && authedUser) {
          const scope = previewAuth.cookieScope ?? machineId;
          const maxAge = maxAgeFromToken(cookieToken);
          // Pin to the session's own exp when parseable — see the
          // query-token branch above for why this must not be the
          // (possibly floored) `maxAge`.
          const expMs = jwtExpMs(cookieToken) ?? maxAge * 1000 + Date.now();
          const net = result.credential?.net;
          const issuedAtMs = result.credential?.issuedAtMs;
          const sessionId = result.credential?.sessionId;
          const cookiesToSet = [
            buildPreviewTokenSetCookie({
              token: previewAuth.mintPreviewToken({
                ...authedUser,
                expMs,
                ...(net && { net }),
                ...(issuedAtMs !== undefined && { issuedAtMs }),
                ...(sessionId !== undefined && { sessionId }),
              }),
              maxAgeSeconds: maxAge,
              insecure: !!insecure,
              cookieDomain,
              scope,
            }),
          ];
          if (machineId && scope !== machineId) {
            cookiesToSet.push(buildLegacyCookieExpiry(machineId, cookieDomain, !!insecure));
            cookiesToSet.push(buildLegacyCookieExpiry('', cookieDomain, !!insecure));
          }
          setCookieHeader = cookiesToSet;
        }
      }
    }
  }

  if (!authenticated && !authDisabled) {
    const bearerToken = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : undefined;
    if (bearerToken) {
      if (presentedCredentials.length === 0) {
        presentedCredentials = [{ name: null, value: bearerToken }];
      }
      if (!presentedToken) presentedToken = bearerToken;
      const result = await auth.authenticate(bearerToken, network);
      if (noteResult(result)) {
        authenticated = true;
        authenticatedVia = 'bearer';
        authenticatedCredential = bearerToken;
        captureUser(result);
      }
    }
  }

  // Note: previously a Referer-based token fallback existed here. It was
  // removed because tokens-in-Referer leak via outbound asset requests, third-
  // party embeds, analytics, and access logs. Tokens must come from the cookie,
  // bearer header, or query string — never inferred from the Referer.

  if (!authenticated && authDisabled) {
    authenticated = true;
    authenticatedVia = 'auth-disabled';
    // NoAuth synthesizes a local identity; capture it so member-only preview
    // APIs still know who is acting in self-hosted setups.
    const r = await auth.authenticate(undefined, network);
    if (r.success) captureUser(r);
  }

  if (!authenticated) {
    console.log(
      `[Preview] Auth failed for ${req.method} ${url.pathname} -- ` +
        `cookie=${getPreviewTokenCookie(cookies, machineId, previewAuth?.cookieScope) ? 'present' : 'missing'}, ` +
        `queryToken=${url.searchParams.has('token') || url.searchParams.has('__preview_token') ? 'present' : 'missing'}, ` +
        `bearer=${req.headers.authorization ? 'present' : 'missing'}, ` +
        `authMode=${auth.mode}`,
    );
  }

  // Ownership is decided over the RAW headers, once, for every line present.
  // The normalized header is only ONE of them (Node keeps the first), so the
  // HTTP path's boolean is derived from this rather than computed separately —
  // two independent decisions would be two things to keep in agreement.
  const ownedJwtScope = ownedJwtScopeFor(auth, authenticated);
  const authorization = await resolveAuthorizationOwnership({
    req,
    auth,
    authenticatedCredential,
    scope: ownedJwtScope,
  });

  return {
    authenticated,
    setCookieHeader,
    presentedToken,
    presentedCredentials,
    queryTokenParam,
    authenticatedVia,
    // DERIVED from the same scan the WS path uses, through the same predicate,
    // so the two forwarders cannot drift.
    authorizationIsRunHQ: authorizationLineIsRunHQ(req.headers.authorization, authorization, ownedJwtScope),
    authorization,
    ownedJwtScope,
    user,
    credential: authenticated ? credential : null,
    networkRefusal: authenticated ? null : networkRefusal,
  };
}

/**
 * The query credential RunHQ consumed on this request, or null when it
 * authorized the caller some other way (cookie, `Authorization`, public port,
 * auth disabled). Feeds `stripAuthParams` / `stripConsumedTokensFromLocation`,
 * which match it pair-by-pair so an application `?token=` sharing the name
 * survives.
 *
 * On a successful query auth, `authenticateRequest` sets `presentedToken` to
 * the value that ACTUALLY authenticated (not merely the first candidate) and
 * `queryTokenParam` to the name it arrived under, so the pair is exact.
 *
 * The staff-preview-token path does not come through here: that token never
 * authenticates via `auth.authenticate`, so its handler builds the pair from
 * the specific candidate its validator accepted (see `staffQueryCredential`).
 */
function consumedQueryCredential(
  result: Pick<
    Awaited<ReturnType<typeof authenticateRequest>>,
    'queryTokenParam' | 'presentedToken' | 'authenticatedVia'
  >,
): ConsumedQueryCredential | null {
  if (result.authenticatedVia !== 'query') return null;
  if (!result.queryTokenParam || result.presentedToken == null) return null;
  return { name: result.queryTokenParam, value: result.presentedToken };
}

/**
 * The first presented credential a staff-preview-token validator accepts for
 * this port, or null when none does.
 *
 * Offering EVERY presented value — rather than only the first — is what lets a
 * staff token that arrived after an application's own `?token=` authorize at
 * all. The candidate list is already capped and de-duplicated by
 * `scanQueryCredentials`, so this cannot become an unbounded verification
 * loop either.
 */
function staffQueryCredential(
  presented: PresentedCredential[],
  port: number | null | undefined,
  validate: ((token: string, port: number) => boolean) | undefined,
): PresentedCredential | null {
  if (!validate || port == null) return null;
  return presented.find((c) => validate(c.value, port)) ?? null;
}

/**
 * Authorization decision shared by the HTTP and WebSocket preview paths: a
 * caller may reach preview `port` iff it presents a valid workspace session
 * (cookie / bearer / query token), OR a valid staff preview token scoped to
 * this exact port + its current job, OR the port is claimed by a `public: true`
 * browser tab. Mirrors the gate in `handlePreviewRequest` so the WS upgrade can
 * never be weaker than HTTP. Read-only: never sets a cookie (the upgrade has no
 * response to attach one to — the cookie handoff already happened on the HTTP
 * page load that opened the socket).
 */
export async function isPreviewPortAuthorized(
  req: http.IncomingMessage,
  port: number,
  deps: PreviewProxyDeps,
  machineId?: string | null,
): Promise<{
  authorized: boolean;
  /**
   * True when the `Authorization` header carries RunHQ's credential rather
   * than the application's, so the upgrade must not take it upstream. Same
   * rule the HTTP path uses (`lineIsRunHQCredential`): a token of ours
   * detected by shape anywhere in the line, or the exact value that
   * authenticated this request — the bearer that authorized this upgrade being
   * only the most obvious case. An app using bearer auth for its own API must
   * still have it forwarded untouched.
   */
  authorizationIsRunHQ: boolean;
  /**
   * Ownership of EVERY `Authorization` LINE the upgrade carried, decided over
   * `req.rawHeaders` (which is what the WS proxy forwards). The boolean above
   * describes only the line Node normalized onto `req.headers` — a repeated
   * header can pair the application's bearer with RunHQ's, and one verdict for
   * both either leaks ours or deletes theirs.
   */
  authorization: AuthorizationOwnership;
  /**
   * The query credential RunHQ consumed to authorize this upgrade, or null
   * when it authorized the caller some other way (cookie, `Authorization`,
   * public port). The upgrade has no `cleanPath` of its own, so without this
   * the WS proxy could only strip what it recognises by SHAPE — and under
   * `AUTH_MODE=token` the workspace's static token is opaque, so the very
   * credential that authorized the socket was handed to tenant code.
   */
  consumedQueryCredential: ConsumedQueryCredential | null;
  /** See `OwnedJwtScope`. Null on every path but a session-authenticated member's. */
  ownedJwtScope: OwnedJwtScope | null;
  /**
   * What the network policy re-judges the open socket by: the session
   * credential, or `{ userId: null }` for a staff-token / public-port caller
   * (judged on its address alone). Null when not authorized.
   */
  credential: NetworkCredential | null;
  /** See `authenticateRequest` — set when only the network policy refused. */
  networkRefusal: IpNotAllowedBody | null;
  /**
   * True when the ONLY thing that authorized the caller is the port being public: the open socket then lasts no
   * longer than that does (`PreviewProxyDeps.watchPublicAccess`).
   */
  viaPublic: boolean;
}> {
  // The server's own port is nobody's preview (deps.ownPort): refused before anything is read of the request.
  if (isOwnPort(deps, port)) {
    return {
      authorized: false, authorizationIsRunHQ: false, authorization: NO_AUTHORIZATION_OWNERSHIP,
      consumedQueryCredential: null, ownedJwtScope: null, credential: null, networkRefusal: null, viaPublic: false,
    };
  }
  const cookies = parseCookies(req.headers.cookie);
  const insecure = !anyForwardedHopIsHttps(req);
  // `setCookieHeader` on the result is deliberately DISCARDED below — this
  // path is read-only (see the function doc above: the WS upgrade has no
  // response to attach a Set-Cookie to; the cookie handoff already happened
  // on the HTTP page load that opened the socket). `mintPreviewToken` is
  // still passed so a session-JWT cookie is at least ACCEPTED here the same
  // way `handlePreviewRequest` accepts it, not so a mint gets plumbed out —
  // don't "fix" this by wiring the header through; there is nowhere for it
  // to go on an upgrade.
  const authResult = await authenticateRequest(
    req,
    cookies,
    deps.auth,
    insecure,
    previewCookieDomain(deps.previewDomain),
    machineId ?? null,
    {
      verifyPreviewToken: verifierForPort(deps.verifyPreviewSessionToken, port),
      mintPreviewToken: deps.mintPreviewSessionToken,
      cookieScope: getPreviewCookieScope(machineId),
    },
  );
  const { authenticated: sessionAuthenticated, authorizationIsRunHQ, authorization, ownedJwtScope } = authResult;
  // Authorization semantics below are UNCHANGED in kind — a caller is still
  // authorized by session, staff token, or public port, and by nothing else.
  // What grew is the set of PRESENTED values each check sees: every value of a
  // repeated query parameter rather than only the first.
  const notReachable = {
    authorized: false, authorizationIsRunHQ, authorization, consumedQueryCredential: null, ownedJwtScope: null,
    credential: null, networkRefusal: null, viaPublic: false,
  } as const;
  if (sessionAuthenticated) {
    // A private browser job's port: its member's session alone (deps.mayReachPort).
    if (!mayReach(deps, port, authResult.user?.userId ?? null)) return notReachable;
    return {
      authorized: true,
      authorizationIsRunHQ,
      authorization,
      consumedQueryCredential: consumedQueryCredential(authResult),
      ownedJwtScope,
      credential: authResult.credential,
      networkRefusal: null,
      viaPublic: false,
    };
  }
  const staff = staffQueryCredential(
    authResult.presentedCredentials,
    port,
    deps.validateStaffPreviewToken,
  );
  if (staff) {
    if (!mayReach(deps, port, null)) return notReachable;
    return {
      authorized: true,
      authorizationIsRunHQ,
      authorization,
      // Null when the staff token rode in on the cookie — nothing in the URL
      // to strip then.
      consumedQueryCredential: staff.name ? { name: staff.name, value: staff.value } : null,
      // Staff and anonymous callers are not members: shape alone decides.
      ownedJwtScope: null,
      credential: { userId: null },
      networkRefusal: null,
      viaPublic: false,
    };
  }
  if (deps.isPortPublic && (await deps.isPortPublic(port))) {
    if (!mayReach(deps, port, null)) return notReachable;
    // A public port authorizes an anonymous visitor: nothing was consumed, so
    // any `?token=` present is the application's unless its shape says ours.
    return {
      authorized: true, authorizationIsRunHQ, authorization, consumedQueryCredential: null, ownedJwtScope: null,
      credential: { userId: null }, networkRefusal: null, viaPublic: true,
    };
  }
  return {
    authorized: false, authorizationIsRunHQ, authorization, consumedQueryCredential: null, ownedJwtScope: null,
    credential: null, networkRefusal: authResult.networkRefusal, viaPublic: false,
  };
}


// ---------------------------------------------------------------------------
// CORS for sibling subdomains
// ---------------------------------------------------------------------------

/**
 * Check if an Origin header is a sibling preview subdomain for the same machine.
 *
 * A sibling is `https://{port}-{sameMachineId}.{previewDomain}`.
 * Returns the origin string if it matches, null otherwise.
 */
export function getSiblingOrigin(
  originHeader: string | undefined | null,
  machineId: string | undefined | null,
  previewDomain: string | undefined | null,
): string | null {
  if (!originHeader || !machineId || !previewDomain) return null;

  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return null;
  }

  const parsed = parsePreviewSubdomain(originUrl.host, previewDomain);
  if (!parsed || parsed.legacy) return null;
  if (parsed.machineId !== machineId) return null;

  return originHeader;
}

/**
 * Add CORS headers for a sibling origin.
 */
export function addCorsHeaders(
  res: http.ServerResponse,
  siblingOrigin: string,
  req: http.IncomingMessage,
): void {
  res.setHeader('Access-Control-Allow-Origin', siblingOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD');
  res.setHeader(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] || '*',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ---------------------------------------------------------------------------
// Error page
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function errorPage(title: string, detail: string): string {
  const errorSignal =
    '<script>if(window.parent!==window){window.parent.postMessage(' +
    `{type:"runhq:proxy-error",status:502,title:${JSON.stringify(title)},` +
    `detail:${JSON.stringify(detail)}},"*")}</script>`;
  return (
    `<html><head></head><body style="${ERROR_STYLE}">` +
    `<div style="text-align:center"><h1>${escapeHtml(title)}</h1>` +
    `<p style="color:#94a3b8">${escapeHtml(detail)}</p></div>${errorSignal}</body></html>`
  );
}


// ---------------------------------------------------------------------------
// Gateway redirect helper
// ---------------------------------------------------------------------------

/**
 * Re-attach the per-tenant staging suffix (`-<flyAppName>-staging`) to the
 * leftmost label of a preview Host. The CF preview-router Worker rewrites
 * Host to the legacy `<port>-<machineId>` shape so the existing parser
 * keeps working, and forwards the original via `X-RunHQ-Preview-Host`. By
 * the time `req.headers.host` reaches the gateway-redirect builder it's
 * the stripped value — we need to restore the user-facing form so the
 * post-auth redirect lands on the staging URL the worker can route to
 * the correct per-tenant Fly app, not the legacy URL it would route to
 * the shared prod app.
 *
 * Idempotent: a host that already carries the suffix is returned as-is.
 */
export function applyPreviewHostExtraSuffix(
  host: string | undefined,
  suffix: string | undefined | null,
): string | undefined {
  if (!host || !suffix) return host;
  // Split off any `:port` so we re-attach it untouched.
  const colonIdx = host.indexOf(':');
  const hostname = colonIdx === -1 ? host : host.slice(0, colonIdx);
  const portPart = colonIdx === -1 ? '' : host.slice(colonIdx);
  const dotIdx = hostname.indexOf('.');
  // Bare hostnames (no `.`) aren't preview URLs — leave alone.
  if (dotIdx <= 0) return host;
  const label = hostname.slice(0, dotIdx);
  const zone = hostname.slice(dotIdx);
  // Defense against double-append if the host already has the suffix
  // (gray-cloud direct-to-Fly path, or a future worker that doesn't strip).
  if (label.endsWith(suffix)) return host;
  return `${label}${suffix}${zone}${portPart}`;
}

/**
 * Build a redirect URL to the preview gateway on the cloud console.
 *
 * Appends a `__pg_attempts` counter and returns `null` once it has already
 * reached 2 (bail out). This only bounds CONSECUTIVE gateway redirects
 * carried on one URL — it is NOT a general infinite-loop guarantee. The
 * token-strip redirect (`stripConsumedTokensFromLocation`) strips
 * `__pg_attempts` along with the consumed credential, so a URL that
 * alternates between a token-strip redirect and a gateway redirect (as
 * happens in the mis-ordered-deploy case, where the server's cookie/token
 * shape has changed but the Worker hasn't been updated to match) resets the
 * counter to 0 on every strip and can loop indefinitely.
 *

 * @param req              - Incoming HTTP request (used to reconstruct the original URL)
 * @param reason           - Why the redirect is happening: 'auth' or 'readiness'
 * @param clientUrl        - Base URL of the user-facing RunHQ app where the preview-gateway
 *                           page lives (`CLIENT_URL`, e.g. "https://app.example.com"). NOT the backend.
 * @param hostExtraSuffix  - Per-tenant staging suffix to re-attach to the host
 *                           (see `applyPreviewHostExtraSuffix` and the
 *                           `hostExtraSuffix` field on `PreviewProxyDeps`).
 */
export function buildGatewayRedirect(
  req: http.IncomingMessage,
  reason: 'auth' | 'readiness',
  clientUrl: string,
  hostExtraSuffix?: string,
): string | null {
  // HTTPS UNLESS THE REQUEST IS PLAINTEXT EVERYWHERE.
  //
  // This is NOT the client-scheme question, even though the target is a URL
  // the browser will be sent to — a distinction worth stating because it was
  // got wrong in exactly that direction. The gateway target is where the
  // browser goes to RECOVER (authenticate, or wait for a cold preview to
  // wake), and the gateway client REFUSES a non-https target outright
  // (`client/src/pages/preview-gateway/buildDeps.ts` — `parsePreviewTarget`
  // rejects any protocol but `https:`, so a crafted plaintext target can never
  // mint a real JWT). Handing it `http://…` therefore does not "respect the
  // client's scheme"; it lands the user on `invalid-target` and breaks the
  // recovery flow entirely. Reading the client's own (leftmost) scheme here
  // turned every `X-Forwarded-Proto: http, https` request — plaintext browser
  // leg, TLS edge->origin leg — into exactly that dead end.
  //
  // So `anyForwardedHopIsHttps` is the right question: if ANY hop spoke TLS,
  // an https target is reachable and is the one to send. Only when every hop
  // reported plaintext does the target stay `http`, which is the deployment
  // that has no TLS to offer at all. An absent header keeps the historical
  // https default.
  const proto = anyForwardedHopIsHttps(req) || forwardedProtoHops(req).length === 0 ? 'https' : 'http';
  const host = applyPreviewHostExtraSuffix(req.headers.host, hostExtraSuffix);
  const target = `${proto}://${host}${req.url || '/'}`;
  let attempts = 0;
  try {
    const u = new URL(target);
    attempts = Number(u.searchParams.get('__pg_attempts') ?? '0') || 0;
  } catch { /* ignore malformed */ }
  if (attempts >= 2) return null;
  const gw = new URL('/preview-gateway', clientUrl);
  gw.searchParams.set('target', target);
  gw.searchParams.set('reason', reason);
  return gw.toString();
}

// ---------------------------------------------------------------------------
// Transparent proxy
// ---------------------------------------------------------------------------

/**
 * Forward the incoming request to `localhost:{port}` and stream the response back.
 *
 * - Sets `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Forwarded-For`
 * - Masks iframe context for HTML navigations (sec-fetch-dest: document)
 * - Strips `X-Frame-Options` and `Content-Security-Policy` from the response
 * - If `setupScript` is provided and the response is HTML, buffers, injects into `<head>`, sends
 * - Otherwise streams through directly with `pipe()`
 * - Returns 502 on ECONNREFUSED / upstream errors (or 302 to gateway if `gatewayRedirect` is set)
 */
export function proxyRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  port: number,
  opts: {
    /** Keeps the response judged while it streams (PreviewProxyDeps.watchPortAccess); closes it when access is lost. */
    watch?: (close: () => void) => () => void;
    setCookieHeader: string[] | null;
    setupScript?: string;
    /**
     * Appended to `setupScript` for an HTML response, resolved only then —
     * never for the JS/CSS/asset requests that make up most of a page load.
     * See `PreviewProxyDeps.htmlOnlySetupScript`.
     */
    lateSetupScript?: () => Promise<string | null>;
    insecure?: boolean;
    cleanPath?: string;
    siblingOrigin?: string | null;
    gatewayRedirect?: string;
    /** Preview zone (e.g. "preview.example.com") — when set, any upstream Set-Cookie
     * header with `Domain=<parentZone>` has that attribute stripped before
     * the cookie is forwarded to the browser. Cross-tenant leak guard. */
    parentZone?: string | null;
    /**
     * Full HTML served on ECONNREFUSED instead of the generic 502 — the
     * "this preview isn't running (and here's what ended)" page. Gateway
     * redirect still wins when configured.
     */
    unavailablePage?: string | null;
    /**
     * True when the `Authorization` header carries RunHQ's credential rather
     * than the application's — see `lineIsRunHQCredential`, which decides this
     * independently of which channel authenticated the request. Only then is
     * the header withheld from the upstream; an app using bearer auth for its
     * own API keeps working.
     */
    authorizationIsRunHQ?: boolean;
    /**
     * The query credential RunHQ consumed on this request, when it arrived in
     * the URL. Used to scrub the `Referer` header, which can still carry it
     * even after `cleanPath` has removed it from the request line.
     */
    consumedQueryCredential?: ConsumedQueryCredential | null;
    /**
     * Under which workspace session JWTs count as RunHQ's own for this
     * request (see `OwnedJwtScope`). Omitted/null ⇒ shape alone, which is
     * what the paths that authorize nobody must pass.
     */
    ownedJwtScope?: OwnedJwtScope | null;
  },
): void {
  const targetHost = `localhost:${port}`;
  const reqDest =
    typeof req.headers['sec-fetch-dest'] === 'string'
      ? req.headers['sec-fetch-dest'].toLowerCase()
      : '';

  // Build forwarded headers
  const forwardedHeaders: Record<string, string | string[] | undefined> = {
    ...req.headers,
    host: targetHost,
    'x-forwarded-host': req.headers.host || '',
    'x-forwarded-proto': req.headers['x-forwarded-proto'] || (opts.insecure ? 'http' : 'https'),
    'x-forwarded-for':
      req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
    cookie: stripPreviewCookies(req.headers.cookie),
    // The URL in Referer is not covered by `cleanPath` — see `sanitizeReferer`.
    referer: sanitizeReferer(req.headers.referer, opts.consumedQueryCredential, opts.ownedJwtScope),
  };
  // Withhold `Authorization` whenever any part of it is RunHQ's. The caller
  // decides that with `authorizationLineIsRunHQ` over resolved ownership; the
  // free shape scan is repeated here so a caller that passes no flag at all
  // still strips a recognisably RunHQ-issued token, wherever in the line it
  // sits.
  if (opts.authorizationIsRunHQ || lineCarriesRunHQToken(req.headers.authorization, opts.ownedJwtScope)) {
    delete forwardedHeaders.authorization;
  }

  // Mask iframe context for document loads so upstream apps don't serve anti-iframe flows
  if (reqDest === 'document' || reqDest === 'iframe') {
    forwardedHeaders['sec-fetch-dest'] = 'document';
    forwardedHeaders['sec-fetch-mode'] = 'navigate';
    forwardedHeaders['sec-fetch-site'] = 'none';
    forwardedHeaders['sec-fetch-user'] = '?1';
  }

  // Remove accept-encoding to get uncompressed responses (we may need to inject scripts)
  const mayInject = !!opts.setupScript || !!opts.lateSetupScript;
  if (mayInject) {
    forwardedHeaders['accept-encoding'] = 'identity';
  }

  // Judged for as long as it lasts (a streamed response can stay open for hours): closed when access is lost.
  const unwatch = opts.watch?.(() => {
    fwdReq.destroy();
    res.destroy();
  });
  if (unwatch) res.once('close', unwatch);
  const fwdReq = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: opts.cleanPath ?? req.url,
      method: req.method,
      headers: Object.fromEntries(
        Object.entries(forwardedHeaders).filter(([, v]) => v !== undefined),
      ),
    },
    (fwdRes) => {
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(fwdRes.headers)) {
        const lower = key.toLowerCase();
        // Strip headers that block iframe embedding
        if (lower === 'x-frame-options' || lower === 'content-security-policy') continue;
        // Strip upstream CORS headers when we're injecting our own for sibling origins —
        // duplicate Access-Control-Allow-Origin values violate the spec and cause CORS errors
        if (opts.siblingOrigin && lower.startsWith('access-control-')) continue;
        if (lower === 'x-robots-tag') continue;
        if (value !== undefined) headers[key] = value as string | string[];
      }

      const statusCode = fwdRes.statusCode || 200;

      // A preview is a live dev server on a shared public zone. It must never
      // be indexed, so ours replaces whatever the app said.
      headers['X-Robots-Tag'] = 'noindex, nofollow';
      // Keep a URL that still carries a token out of third-party Referer
      // logs, without overriding an app that has its own policy.
      const hasReferrerPolicy = Object.keys(headers).some(
        (k) => k.toLowerCase() === 'referrer-policy',
      );
      if (!hasReferrerPolicy) headers['Referrer-Policy'] = 'same-origin';

      // Merge Set-Cookie headers, sanitizing upstream cookies. Two rewrites:
      //   1. strip a `Domain=<parentZone>` attribute (cross-tenant leak guard)
      //   2. on HTTPS, force `SameSite=None; Secure; Partitioned` so the
      //      cookie survives inside the cross-site RunHQ preview iframe — a
      //      default `SameSite=Lax` app cookie is dropped in a third-party
      //      frame, logging the user straight back out after sign-in.
      // Our own preview-auth cookie (`opts.setCookieHeader`) is already built
      // iframe-ready by `buildPreviewTokenSetCookie`, so only upstream cookies
      // are normalised here.
      const cookieArr: string[] = [];
      if (opts.setCookieHeader) cookieArr.push(...opts.setCookieHeader);
      const existing = headers['set-cookie'] || headers['Set-Cookie'];
      if (existing) {
        const upstream = Array.isArray(existing) ? existing : [existing];
        for (const cookie of upstream) {
          let rewritten = opts.parentZone ? dropParentZoneDomain(cookie, opts.parentZone) : cookie;
          if (!opts.insecure) rewritten = makeCookieIframeCompatible(rewritten);
          cookieArr.push(rewritten);
        }
      }
      // Remove any pre-existing key under either casing before re-setting,
      // so we don't end up with both old (unfiltered) and new (filtered)
      // Set-Cookie arrays on the response.
      delete headers['set-cookie'];
      delete headers['Set-Cookie'];
      if (cookieArr.length > 0) headers['Set-Cookie'] = cookieArr;

      // Inject CORS headers for sibling origins (must be added here so
      // writeHead() includes them — setting on `res` beforehand gets
      // overwritten by writeHead's header replacement behaviour).
      if (opts.siblingOrigin) {
        headers['Access-Control-Allow-Origin'] = opts.siblingOrigin;
        headers['Access-Control-Allow-Credentials'] = 'true';
        headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD';
        headers['Access-Control-Allow-Headers'] =
          (req.headers['access-control-request-headers'] as string) || '*';
        headers['Access-Control-Max-Age'] = '86400';
      }

      const contentType = (fwdRes.headers['content-type'] || '').toLowerCase();

      // For HTML responses when a script may be injected: buffer, inject, send
      if (mayInject && contentType.includes('text/html')) {
        const chunks: Buffer[] = [];
        fwdRes.on('data', (chunk: Buffer) => chunks.push(chunk));
        fwdRes.on('error', () => {
          if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/html' });
          if (!res.writableEnded) res.end(errorPage('502 Bad Gateway', 'Upstream connection dropped'));
        });
        fwdRes.on('end', async () => {
          let html = Buffer.concat(chunks).toString('utf8');

          // Only now — with an HTML body in hand — is the late script worth
          // resolving. A provider that throws costs the page its extra
          // script, not the page itself.
          let late: string | null = null;
          if (opts.lateSetupScript) {
            try {
              late = await opts.lateSetupScript();
            } catch (err) {
              console.warn(`[PreviewProxy] late setup script failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          const script = (opts.setupScript ?? '') + (late ?? '');

          // Inject the script into <head>
          if (script) {
            const headMatch = html.match(/<head[^>]*>/i);
            if (headMatch) {
              html = html.replace(headMatch[0], headMatch[0] + script);
            } else {
              html = script + html;
            }
          }

          delete headers['content-length'];
          delete headers['Content-Length'];
          res.writeHead(statusCode, headers);
          res.end(html);
        });
      } else {
        // Stream non-HTML (or HTML without setupScript) directly
        res.writeHead(statusCode, headers);
        fwdRes.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        res.on('error', () => {
          fwdRes.destroy();
        });
        fwdRes.pipe(res);
      }
    },
  );

  fwdReq.on('error', (err: NodeJS.ErrnoException) => {
    if (res.writableEnded) return;
    if (err.code === 'ECONNREFUSED' && opts.gatewayRedirect) {
      res.writeHead(302, { location: opts.gatewayRedirect, 'X-RunHQ-Proxy': 'gateway-redirect' });
      res.end();
      return;
    }
    if (err.code === 'ECONNREFUSED' && opts.unavailablePage) {
      // Nothing is listening — tell the visitor what WAS here and how it
      // ended, instead of a bare gateway error.
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/html', 'X-RunHQ-Proxy': 'preview-gone' });
      }
      res.end(opts.unavailablePage);
      return;
    }
    const detail =
      err.code === 'ECONNREFUSED'
        ? `localhost:${port} is not reachable. Make sure your dev server is running on port ${port}.`
        : `Could not reach localhost:${port}: ${err.message}`;
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/html' });
    }
    res.end(errorPage('502 Bad Gateway', detail));
  });

  req.pipe(fwdReq);
}

// ---------------------------------------------------------------------------
// WebSocket proxy
// ---------------------------------------------------------------------------

/**
 * Proxy a WebSocket upgrade to `localhost:{port}`.
 * Establishes a raw TCP connection and pipes bidirectionally.
 */
export function proxyWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  opts: {
    /**
     * Which of the request's `Authorization` LINES are RunHQ's, so none of them
     * is written to the upstream request. Decided by
     * `resolveAuthorizationOwnership` — a token of ours detected by shape, or
     * the exact credential that authenticated the request — never merely by
     * "it authorized this upgrade", since a cookie-authorized upgrade never
     * tests its bearer at all.
     *
     * A SET and not a single flag because this loop forwards `req.rawHeaders`,
     * which preserves every repeated `Authorization` line while `req.headers`
     * keeps only the first. One verdict applied to all of them leaks the RunHQ
     * value that arrived second, or deletes the application's because RunHQ's
     * arrived first.
     *
     * Omitted by a caller that resolved no ownership; the shape scan in
     * `authorizationLineIsRunHQ` still runs for it.
     */
    authorization?: AuthorizationOwnership;
    /**
     * The query credential RunHQ consumed to authorize this upgrade, when it
     * arrived in the URL. Scrubs both the request line and the `Referer`
     * header — the page that opened the socket may still carry the credential
     * in its address bar, and a same-origin `Referer` hands it straight over.
     */
    consumedQueryCredential?: ConsumedQueryCredential | null;
    /**
     * Under which workspace session JWTs count as RunHQ's own for this
     * request (see `OwnedJwtScope`). Omitted/null ⇒ shape alone, which is
     * what the paths that authorize nobody must pass.
     */
    ownedJwtScope?: OwnedJwtScope | null;
  } = {},
): void {
  const upstream = net.connect(port, '127.0.0.1', () => {
    // Strip whatever RunHQ credential authorized this upgrade the same way
    // the HTTP path strips it via `cleanPath` (see `isPreviewPortAuthorized`,
    // which explicitly accepts `?token=` / `?__preview_token=` on an
    // upgrade). Without this the credential that authorized the socket rides
    // straight into tenant code. `stripAuthParams` only removes RunHQ's own
    // namespaced param, a `token` that is recognisably RunHQ-issued (see
    // `isRunHQIssuedCredential`), and the exact credential this upgrade was
    // authorized with — so an application's own opaque `?token=` (e.g. Vite
    // HMR) still reaches upstream untouched, while an OPAQUE RunHQ credential
    // (the static `AUTH_MODE=token` token, which matches no shape) does not.
    const reqLine = `GET ${stripAuthParams(req.url ?? '/', opts.consumedQueryCredential, opts.ownedJwtScope)} HTTP/1.1\r\n`;
    const headerLines: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1];
      const lower = key.toLowerCase();
      // Rewrite Host to point at localhost
      if (lower === 'host') {
        headerLines.push(`Host: localhost:${port}`);
        continue;
      }
      // Never hand RunHQ's preview credential to the previewed application.
      // The HMR upgrade carries the same cookie jar as every other request.
      if (lower === 'cookie') {
        const kept = stripPreviewCookies(value);
        if (kept) headerLines.push(`${key}: ${kept}`);
        continue;
      }
      // Same as the Cookie strip above: withhold Authorization when any part
      // of it is RunHQ's, never when the line is entirely the app's own —
      // decided per LINE, so a repeated header keeps the application's line and
      // loses only the ones carrying ours. Identical predicate to the HTTP
      // path's, by construction.
      if (lower === 'authorization' && authorizationLineIsRunHQ(value, opts.authorization, opts.ownedJwtScope)) {
        continue;
      }
      // The opening page's URL may still hold a credential; same-origin
      // Referer would carry it upstream (see `sanitizeReferer`).
      if (lower === 'referer') {
        headerLines.push(`${key}: ${sanitizeReferer(value, opts.consumedQueryCredential, opts.ownedJwtScope)}`);
        continue;
      }
      headerLines.push(`${key}: ${value}`);
    }
    upstream.write(reqLine + headerLines.join('\r\n') + '\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on('error', () => {
    try {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    } catch {}
    socket.destroy();
  });
  socket.on('error', () => {
    upstream.destroy();
  });
}

// ---------------------------------------------------------------------------
// Public handlers
// ---------------------------------------------------------------------------

/**
 * Handle an HTTP request on a preview subdomain.
 *
 * Returns `false` for:
 * - Hosts that are not preview subdomains
 * - Legacy-format subdomains (caller should fall through to the old proxy)
 *
 * Returns `true` when the request was handled (response sent).
 */
export async function handlePreviewRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: PreviewProxyDeps,
  setupScript?: string,
): Promise<boolean> {


  const parsed = parsePreviewSubdomain(req.headers.host, deps.previewDomain);
  if (!parsed) return false;

  // Legacy format — caller should fall through to old proxy
  if (parsed.legacy) return false;

  const { port, machineId } = parsed;

  // Who may frame a preview (deps.frameAncestors): set before anything answers, so every response carries it. The
  // project's own CSP and X-Frame-Options never reach the browser (proxyRequest), so this is the one that holds.
  const frameAncestors = deps.frameAncestors?.() ?? null;
  if (frameAncestors) res.setHeader('Content-Security-Policy', `frame-ancestors ${frameAncestors}`);

  if (isOwnPort(deps, port)) {
    respondOwnPort(res);
    return true;
  }

  // Touch the idle timer for any active PR preview on this port.
  deps.onPortActivity?.(port);

  // Fly-replay for wrong-machine requests is handled at the top of the HTTP
  // server in server.ts (via `maybeReplayHttp`), so by the time we get here
  // we're guaranteed to be on the target machine.

  // CORS: check for sibling origin
  const siblingOrigin = getSiblingOrigin(
    req.headers.origin,
    machineId,
    deps.previewDomain,
  );

  // Preflight — respond with CORS headers directly (no upstream involved)
  if (req.method === 'OPTIONS' && siblingOrigin) {
    addCorsHeaders(res, siblingOrigin, req);
    res.writeHead(204);
    res.end();
    return true;
  }

  // A preview sign-in ticket: traded for this origin's own preview cookie, and never forwarded.
  if (answerPreviewTicket(req, res, deps, port, machineId)) return true;

  // Authenticate
  const cookies = parseCookies(req.headers.cookie);
  const isHttps = anyForwardedHopIsHttps(req);
  const insecure = !isHttps;
  const cookieScope = getPreviewCookieScope(machineId);
  const authResult = await authenticateRequest(
    req,
    cookies,
    deps.auth,
    insecure,
    previewCookieDomain(deps.previewDomain),
    machineId,
    {
      verifyPreviewToken: verifierForPort(deps.verifyPreviewSessionToken, port),
      mintPreviewToken: deps.mintPreviewSessionToken,
      cookieScope,
    },
  );
  const { authenticated: sessionAuthenticated } = authResult;
  // `let` because the staff-token branch below may set the cookie itself.
  let setCookieHeader = authResult.setCookieHeader;

  // Staff-preview token: a request carrying a valid signed staff-preview token
  // for this exact port is authorized without a workspace session. This lets an
  // external staff user (identified by widget JWT in the outer layer) reach one
  // preview port. The validator is wired by server.ts; when absent the branch
  // is inert and existing session auth is the only path.
  let authenticated = sessionAuthenticated;
  // Which query credential (if any) RunHQ consumed as its OWN, and must
  // therefore keep from the tenant app — matched by name AND value, so a
  // second `?token=` sharing the name survives. A `?token=` that authorized
  // nothing is the application's own — see `stripAuthParams`.
  let consumedQuery = consumedQueryCredential(authResult);
  // Every presented value gets a chance at the validator, not just the first —
  // a staff token appended after an application's own `?token=` used to be
  // invisible here, denying that user outright.
  const staffCredential = authenticated
    ? null
    : staffQueryCredential(authResult.presentedCredentials, port, deps.validateStaffPreviewToken);
  if (staffCredential) {
    authenticated = true;
    // A `name` means this staff token rode in on the URL and is ours to strip;
    // null means it came from the cookie, where there is nothing to strip.
    consumedQuery = staffCredential.name
      ? { name: staffCredential.name, value: staffCredential.value }
      : null;
    // Persist the staff token as the preview cookie so relative assets + the
    // HMR WebSocket carry it (neither inherits the `?__preview_token` query).
    // Only when no session cookie was set and the token did not already come
    // from this cookie (avoids re-emitting it on every proxied request).
    //
    // Deliberately checked against the SCOPED cookie name only (not the
    // `getPreviewTokenCookie` machineId/unsuffixed fallback chain): a staff
    // user mid-migration who still holds `preview_token-<machineId>` reads
    // as "already carrying the staff credential" under the fallback chain, so
    // the app-scoped cookie would never get written and they'd never
    // migrate off the legacy name — which they can't self-recover from,
    // having no workspace session to mint a fresh cookie with. Comparing
    // the scoped name directly re-issues under the new name exactly once;
    // after that the scoped cookie itself holds the token and this guard
    // goes false again, so it isn't re-emitted every request. Off-Fly /
    // path-based callers have no scope (`cookieScope === ''`) and keep the
    // original fallback-chain check so their behavior is unchanged.
    if (
      !setCookieHeader &&
      (cookieScope
        ? cookies[`preview_token-${cookieScope}`]
        : getPreviewTokenCookie(cookies, machineId, cookieScope)) !== staffCredential.value
    ) {
      setCookieHeader = [
        buildStaffPreviewCookie(staffCredential.value, {
          insecure,
          cookieDomain: previewCookieDomain(deps.previewDomain),
          scope: cookieScope,
        }),
      ];
      // Re-issuing under the app-scoped name is only half the migration: the
      // browser must also be told to DROP the machine-scoped (and older,
      // unsuffixed) cookie, or it keeps sending a harvestable staff credential
      // under the broader name for the whole deliberate migration window. Same
      // rule — and the same helper — as the session-JWT self-heal path.
      if (machineId && cookieScope !== machineId) {
        setCookieHeader.push(buildLegacyCookieExpiry(machineId, previewCookieDomain(deps.previewDomain), insecure));
        setCookieHeader.push(buildLegacyCookieExpiry('', previewCookieDomain(deps.previewDomain), insecure));
      }
    }
  }

  // Public preview: if token auth failed but this port is claimed by a
  // `public: true` browser tab, authorize unauthenticated access to THIS port
  // only. No cookie is set (the visitor holds no token), so the strip-token
  // and cookie-handoff paths below are naturally skipped.
  let isPublic = false;
  if (!authenticated && port != null && deps.isPortPublic) {
    isPublic = await deps.isPortPublic(port);
  }

  if (!authenticated && !isPublic) {
    // A genuine session refused for its network: say so. Sending the browser
    // to sign in again would only mint another token the policy refuses.
    if (authResult.networkRefusal) {
      respondNetworkRefusal(req, res, authResult.networkRefusal, { preview: true });
      return true;
    }
    if (deps.clientUrl) {
      const redirect = buildGatewayRedirect(req, 'auth', deps.clientUrl, deps.hostExtraSuffix);
      if (redirect) {
        res.writeHead(302, { location: redirect, 'X-RunHQ-Proxy': 'gateway-redirect' });
        res.end();
        return true;
      }
    }
    res.writeHead(401, { 'Content-Type': 'text/html', 'X-RunHQ-Proxy': 'auth-failed' });
    res.end(
      errorPage(
        '401 Unauthorized',
        'A valid authentication token is required to view this preview.',
      ),
    );
    return true;
  }

  // A private browser job's port: its member's session alone, whatever else authorized the request.
  if (port != null && !mayReach(deps, port, sessionAuthenticated ? authResult.user?.userId ?? null : null)) {
    respondPrivatePort(res);
    return true;
  }

  // Strip-token redirect: after cookie handoff, redirect to clean URL so the token
  // doesn't live in browser history or bookmarks.
  if (setCookieHeader) {
    const requrl = req.url || '/';
    const stripped = stripConsumedTokensFromLocation(requrl, consumedQuery, authResult.ownedJwtScope);
    // Unchanged ⇒ the URL held no RunHQ credential to get out of history
    // (e.g. the token arrived by `Authorization` header), so don't bounce.
    if (stripped !== requrl) {
      res.writeHead(302, {
        location: sameOriginLocation(stripped),
        'set-cookie': setCookieHeader,
        'X-RunHQ-Proxy': 'token-strip',
      });
      res.end();
      return true;
    }
  }

  // Strip auth tokens from the URL before forwarding to upstream
  const cleanPath = stripAuthParams(req.url || '/', consumedQuery, authResult.ownedJwtScope);

  const gatewayRedirect = deps.clientUrl
    ? buildGatewayRedirect(req, 'readiness', deps.clientUrl, deps.hostExtraSuffix) ?? undefined
    : undefined;

  // Occupancy API: same-origin state/takeover endpoints for the injected
  // popup. Runs for ANY authorized caller so a probe gets a clean 401 from
  // the handler rather than being forwarded into the tenant app.
  if (deps.occupancyApi && port != null) {
    const handled = await deps.occupancyApi(req, res, port, {
      sessionAuthenticated,
      user: authResult.user,
    });
    if (handled) return true;
  }

  // Member-only extras (PR-preview branch badge). Gated on the SESSION auth
  // result specifically — `authenticated` also covers the staff-token and
  // public-port paths, which must never receive it.
  const memberScript =
    sessionAuthenticated && port != null ? deps.memberOnlySetupScript?.(port) ?? null : null;
  const effectiveSetupScript = memberScript ? (setupScript ?? '') + memberScript : setupScript;

  proxyRequest(req, res, port, {
    watch: lifetimeWatch(deps, port, sessionAuthenticated ? authResult.user?.userId ?? null : null, !authenticated && isPublic),
    setCookieHeader,
    setupScript: effectiveSetupScript,
    lateSetupScript: deps.htmlOnlySetupScript ? () => deps.htmlOnlySetupScript!(req, port) : undefined,
    insecure,
    cleanPath,
    siblingOrigin,
    gatewayRedirect,
    parentZone: deps.previewDomain,
    unavailablePage:
      sessionAuthenticated && port != null ? deps.previewGonePage?.(port, true) ?? null : deps.previewGonePage?.(port ?? -1, false) ?? null,
    authorizationIsRunHQ: authResult.authorizationIsRunHQ,
    consumedQueryCredential: consumedQuery,
    ownedJwtScope: authResult.ownedJwtScope,
  });
  return true;
}

/** Every (decoded, non-empty) value of query parameter `name` in `pathAndQuery`, decoded the way the strip decodes. */
function queryValuesOf(pathAndQuery: string, name: string): string[] {
  const qIdx = pathAndQuery.indexOf('?');
  if (qIdx === -1) return [];
  const values: string[] = [];
  for (const pair of pathAndQuery.slice(qIdx + 1).split('&')) {
    const eq = pair.indexOf('=');
    if (decodeParamName(eq === -1 ? pair : pair.slice(0, eq)) !== name) continue;
    const value = eq === -1 ? '' : decodeParamName(pair.slice(eq + 1));
    if (value) values.push(value);
  }
  return values;
}

/**
 * The preview sign-in handoff (deps.redeemPreviewTicket): how a browser whose
 * app session is a cookie no page can read gets signed in to a preview. The
 * app asks its own server for a single-use ticket and opens the preview with
 * it (`?__runhq_preview_ticket=`); this trades it here. A request carrying a
 * ticket is answered here and never reaches the project:
 *
 *   - one ticket, valid for this host and port, on a GET/HEAD: a redirect to
 *     the same address without it, setting this origin's preview cookie. The
 *     cookie holds a preview session token (the ticket's user and session,
 *     this port only), never the app's session;
 *   - anything else: a page saying the link no longer works. Every ticket
 *     presented is spent either way.
 *
 * The cookie is host-only and HttpOnly, like every preview cookie. Its
 * SameSite attributes follow where the ticket was opened. Opened as a page,
 * the preview is first-party and the cookie keeps the defaults. In a frame (the
 * app's preview pane, `Sec-Fetch-Dest: iframe`) the preview is a third party,
 * where only a `SameSite=None; Secure` cookie is sent; `Partitioned` keeps it
 * in the framing app's partition. A loopback preview origin (`*.localhost`) is
 * a secure context, so browsers keep a Secure cookie from it over plain http.
 *
 * Returns false when the request carries no ticket or the server takes none.
 */
function answerPreviewTicket(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: PreviewProxyDeps,
  port: number,
  machineId: string,
): boolean {
  const redeem = deps.redeemPreviewTicket;
  if (!redeem) return false;
  const requestUrl = req.url || '/';
  const tickets = queryValuesOf(requestUrl, PREVIEW_TICKET_QUERY_PARAM);
  if (tickets.length === 0) return false;

  const host = typeof req.headers.host === 'string' ? req.headers.host.toLowerCase() : '';
  const redeemed = tickets.map((ticket) => redeem(ticket, { port, host }));
  const navigation = req.method === 'GET' || req.method === 'HEAD';
  const claims = tickets.length === 1 && navigation ? redeemed[0] : null;
  const mint = deps.mintPreviewSessionToken;
  if (!claims || !mint) {
    res.writeHead(401, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store', 'X-RunHQ-Proxy': 'preview-ticket-refused' });
    res.end(errorPage('401 Unauthorized', 'This preview link has expired or was already used. Open the preview from RunHQ again.'));
    return true;
  }

  const framed = req.headers['sec-fetch-dest'] === 'iframe';
  const secureContext = anyForwardedHopIsHttps(req) || (framed && isLoopbackPreviewDomain(deps.previewDomain));
  const cookie = buildPreviewTokenSetCookie({
    token: mint(claims),
    maxAgeSeconds: Math.max(Math.floor((claims.expMs - Date.now()) / 1000), 0),
    insecure: !secureContext,
    cookieDomain: previewCookieDomain(deps.previewDomain),
    scope: getPreviewCookieScope(machineId),
  });
  res.writeHead(302, {
    location: sameOriginLocation(stripQueryParams(requestUrl, (name) => name === PREVIEW_TICKET_QUERY_PARAM)),
    'set-cookie': [cookie],
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-RunHQ-Proxy': 'preview-ticket',
  });
  res.end();
  return true;
}

/**
 * Handle an HTTP request on the path-based preview route (`/preview-proxy/{port}/...`).
 *
 * Returns `false` if the URL does not match the path prefix.
 * Returns `true` when the request was handled.
 */
export async function handlePathBasedPreview(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: PreviewProxyDeps,
  setupScript?: string,
): Promise<boolean> {
  // Capture the original URL before rewriting so token-strip redirect can
  // preserve the /preview-proxy/{port}/... prefix.
  const originalUrl = req.url || '/';
  const parsed = parsePathBasedPreview(originalUrl);
  if (!parsed) return false;

  const { port, path } = parsed;

  if (isOwnPort(deps, port)) {
    respondOwnPort(res);
    return true;
  }

  // Touch the idle timer for any active PR preview on this port.
  deps.onPortActivity?.(port);

  // Rewrite request URL to the sub-path (strip /preview-proxy/{port})
  // so the upstream server sees the correct path
  req.url = path;

  // Authenticate. machineId is empty here — path-based is local-dev only,
  // there's no preview subdomain to extract from, and any upstream proxy
  // isn't in the path. Auth cookies fall back to unsuffixed `preview_token`.
  const cookies = parseCookies(req.headers.cookie);
  const isHttps = anyForwardedHopIsHttps(req);
  const insecure = !isHttps;
  const pathMachineId = process.env.FLY_MACHINE_ID || '';
  const cookieScope = getPreviewCookieScope(pathMachineId);
  const authResult = await authenticateRequest(
    req,
    cookies,
    deps.auth,
    insecure,
    previewCookieDomain(deps.previewDomain),
    pathMachineId,
    {
      verifyPreviewToken: verifierForPort(deps.verifyPreviewSessionToken, port),
      mintPreviewToken: deps.mintPreviewSessionToken,
      cookieScope,
    },
  );
  const { authenticated: sessionAuthenticated } = authResult;
  // `let` because the staff-token branch below may set the cookie itself.
  let setCookieHeader = authResult.setCookieHeader;

  // Staff-preview token: same secondary check as handlePreviewRequest, and the
  // same cookie handoff so relative assets + the HMR WebSocket carry the token.
  let authenticated = sessionAuthenticated;
  // Same consumed-vs-application distinction as handlePreviewRequest.
  let consumedQuery = consumedQueryCredential(authResult);
  // Same every-value rule as handlePreviewRequest — see there.
  const staffCredential = authenticated
    ? null
    : staffQueryCredential(authResult.presentedCredentials, port, deps.validateStaffPreviewToken);
  if (staffCredential) {
    authenticated = true;
    consumedQuery = staffCredential.name
      ? { name: staffCredential.name, value: staffCredential.value }
      : null;
    // See the equivalent guard in handlePreviewRequest for why this is
    // scoped-name-only with an empty-scope fallback to the original
    // fallback-chain check (path-based preview always has `cookieScope === ''`).
    if (
      !setCookieHeader &&
      (cookieScope
        ? cookies[`preview_token-${cookieScope}`]
        : getPreviewTokenCookie(cookies, pathMachineId, cookieScope)) !== staffCredential.value
    ) {
      setCookieHeader = [
        buildStaffPreviewCookie(staffCredential.value, {
          insecure,
          cookieDomain: previewCookieDomain(deps.previewDomain),
          scope: cookieScope,
        }),
      ];
      // Same legacy-cookie expiry as handlePreviewRequest — see there.
      if (pathMachineId && cookieScope !== pathMachineId) {
        setCookieHeader.push(buildLegacyCookieExpiry(pathMachineId, previewCookieDomain(deps.previewDomain), insecure));
        setCookieHeader.push(buildLegacyCookieExpiry('', previewCookieDomain(deps.previewDomain), insecure));
      }
    }
  }

  let isPublic = false;
  if (!authenticated && deps.isPortPublic) {
    isPublic = await deps.isPortPublic(port);
  }

  if (!authenticated && !isPublic) {
    if (authResult.networkRefusal) {
      respondNetworkRefusal(req, res, authResult.networkRefusal, { preview: true });
      return true;
    }
    // Path-based is a local-dev fallback only. The cloud gateway lives on
    // the client app (CLIENT_URL), which local dev doesn't have — do NOT redirect to it.
    res.writeHead(401, { 'Content-Type': 'text/html', 'X-RunHQ-Proxy': 'auth-failed' });
    res.end(
      errorPage(
        '401 Unauthorized',
        'A valid authentication token is required to view this preview.',
      ),
    );
    return true;
  }

  // A private browser job's port: its member's session alone, whatever else authorized the request.
  if (!mayReach(deps, port, sessionAuthenticated ? authResult.user?.userId ?? null : null)) {
    respondPrivatePort(res);
    return true;
  }

  // Strip-token redirect: after cookie handoff, redirect to clean URL so the token
  // doesn't live in browser history or bookmarks.
  // Use originalUrl so the /preview-proxy/{port}/... prefix is preserved in the redirect.
  if (setCookieHeader) {
    const stripped = stripConsumedTokensFromLocation(originalUrl, consumedQuery, authResult.ownedJwtScope);
    if (stripped !== originalUrl) {
      res.writeHead(302, {
        location: sameOriginLocation(stripped),
        'set-cookie': setCookieHeader,
        'X-RunHQ-Proxy': 'token-strip',
      });
      res.end();
      return true;
    }
  }

  // Strip auth tokens from the rewritten path before forwarding to upstream
  const cleanPath = stripAuthParams(req.url || '/', consumedQuery, authResult.ownedJwtScope);

  // Occupancy API — req.url has already had the /preview-proxy/{port} prefix
  // stripped above, so it doubles as the strippedPath.
  if (deps.occupancyApi && port != null) {
    const handled = await deps.occupancyApi(req, res, port, {
      sessionAuthenticated,
      user: authResult.user,
    }, req.url || '/');
    if (handled) return true;
  }

  // Member-only extras — same gate as handlePreviewRequest: `sessionAuthenticated`,
  // not the broader `authenticated` that also covers staff tokens and public ports.
  const memberScript =
    sessionAuthenticated && port != null ? deps.memberOnlySetupScript?.(port) ?? null : null;
  const effectiveSetupScript = memberScript ? (setupScript ?? '') + memberScript : setupScript;

  // Path-based handler never redirects to the gateway on ECONNREFUSED —
  // it is a local-dev fallback and the gateway only runs on the client app (CLIENT_URL).
  // Omitting gatewayRedirect means ECONNREFUSED returns a 502 error page.
  proxyRequest(req, res, port, {
    watch: lifetimeWatch(deps, port, sessionAuthenticated ? authResult.user?.userId ?? null : null, !authenticated && isPublic),
    setCookieHeader,
    setupScript: effectiveSetupScript,
    lateSetupScript: deps.htmlOnlySetupScript ? () => deps.htmlOnlySetupScript!(req, port) : undefined,
    insecure,
    cleanPath,
    parentZone: deps.previewDomain,
    unavailablePage:
      sessionAuthenticated && port != null ? deps.previewGonePage?.(port, true) ?? null : deps.previewGonePage?.(port ?? -1, false) ?? null,
    authorizationIsRunHQ: authResult.authorizationIsRunHQ,
    consumedQueryCredential: consumedQuery,
    ownedJwtScope: authResult.ownedJwtScope,
  });
  return true;
}

/**
 * Reject an unauthorized WebSocket upgrade: write a 401 handshake response and
 * destroy the socket. Used when a preview-bound upgrade fails authorization.
 */
function rejectUnauthorizedUpgrade(socket: Duplex): void {
  try {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  } catch {
    /* socket may already be torn down */
  }
  socket.destroy();
}

/**
 * Authorize a claimed preview upgrade, then either proxy it or reject it.
 *
 * The caller has already decided this is a preview upgrade and synchronously
 * claimed the socket (returned `true`), so the app-WS listener will not touch
 * it. Authorization is async (session lookup + public-port check), so it runs
 * here off the synchronous claim. A failure destroys the socket — it is NEVER
 * piped to the upstream port without clearing the same bar as the HTTP path.
 */
async function authorizeThenProxyUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  deps: PreviewProxyDeps,
  machineId?: string | null,
): Promise<void> {
  try {
    const { authorized, authorization, consumedQueryCredential: consumedQuery, ownedJwtScope, credential, networkRefusal, viaPublic } =
      await isPreviewPortAuthorized(req, port, deps, machineId);
    if (authorized) {
      deps.onPortActivity?.(port);
      // The socket outlives this decision: keep it re-judged against the
      // network policy for its lifetime (closed when the policy no longer
      // admits it). Registered before the pipe opens, so no window escapes.
      if (deps.networkSessions && credential) {
        const unregister = deps.networkSessions.register({
          network: networkContextOf(req),
          credential: () => credential,
          refuse: () => socket.destroy(),
          signedOut: () => socket.destroy(),
        });
        socket.once('close', unregister);
      }
      // Re-judged for its lifetime, not once: a socket whose caller loses the port (a private job started listening
      // there, its member stopped sharing it; for a public visitor, the port stopped being public) is closed then.
      const watch = lifetimeWatch(deps, port, credential?.userId ?? null, viaPublic);
      if (watch) socket.once('close', watch(() => socket.destroy()));
      proxyWebSocketUpgrade(req, socket, head, port, {
        authorization,
        consumedQueryCredential: consumedQuery,
        ownedJwtScope,
      });
    } else if (networkRefusal) {
      refuseUpgrade(socket, networkRefusal);
    } else {
      rejectUnauthorizedUpgrade(socket);
    }
  } catch {
    rejectUnauthorizedUpgrade(socket);
  }
}

/**
 * Handle a WebSocket upgrade on a preview subdomain.
 *
 * Returns `false` for non-preview hosts or legacy subdomains. When it IS a
 * preview upgrade, claims the socket synchronously (returns `true`) and
 * authorizes asynchronously before proxying — a tokenless / unauthenticated
 * upgrade is rejected, never piped to `localhost:{port}`.
 *
 * Fly-replay for wrong-machine upgrades is handled at the top of the 'upgrade'
 * listener in server.ts, so by the time we get here we're on the target machine.
 */
export function handlePreviewUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: PreviewProxyDeps,
): boolean {
  const parsed = parsePreviewSubdomain(req.headers.host, deps.previewDomain);
  if (!parsed || parsed.legacy) return false;

  void authorizeThenProxyUpgrade(req, socket, head, parsed.port, deps, parsed.machineId);
  return true;
}

/**
 * Handle a WebSocket upgrade on the path-based preview route.
 *
 * Returns `false` if the URL does not match. Same authorize-then-proxy contract
 * as `handlePreviewUpgrade`.
 */
export function handlePathBasedPreviewUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: PreviewProxyDeps,
): boolean {
  const url = req.url || '/';
  const parsed = parsePathBasedPreview(url);
  if (!parsed) return false;

  const { port, path } = parsed;

  // Rewrite URL for the upstream
  req.url = path;

  // Path-based is local-dev only; the suffixed preview cookie falls back to the
  // unsuffixed `preview_token` (machineId empty), matching handlePathBasedPreview.
  void authorizeThenProxyUpgrade(req, socket, head, port, deps, process.env.FLY_MACHINE_ID || '');
  return true;
}
