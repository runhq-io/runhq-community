/**
 * Preview-host construction helper.
 *
 * Preview URLs are reachable at
 * `<port>-<machineId>-<flyAppName>.<previewDomain>` for every per-tenant
 * workspace (every workspace lives in its own Fly app). The Cloudflare
 * preview-router Worker parses the leftmost label and dispatches to that
 * Fly app.
 *
 * Self-detected from env on the workspace machine, so neither the BE nor
 * the client needs to know about the URL pattern. The server announces
 * the suffix to the client via /info / initial-state so the client
 * constructs identical URLs for port-forwarding fetches.
 */

import type { LoopbackPreviewOrigin } from '@runhq/server-protocol';
import type { Config } from '../config.js';

export type { LoopbackPreviewOrigin };

/** Workspace sockets and port previews can share a DNS zone on BYOD. */
export function isPreviewSocketHost(host: string, previewDomain: string | null | undefined): boolean {
  if (!previewDomain) return false;
  const hostname = host.split(':')[0];
  const suffix = `.${previewDomain}`;
  if (!hostname.endsWith(suffix)) return false;

  // The tunnel uses the reserved srv-<14 hex> label for workspace traffic.
  const label = hostname.slice(0, -suffix.length);
  return !/^srv-[0-9a-f]{14}$/.test(label);
}

/**
 * Returns the per-tenant Fly-app suffix to append to preview hostnames,
 * or '' for non-Fly / non-per-tenant deployments (local dev, legacy
 * shared apps).
 *
 * Per-tenant detection: Fly app name starts with `ws-` (the convention
 * used by FlyService.workspaceAppName). A legacy shared app (no `ws-`
 * prefix) is excluded by this prefix check.
 */
export function getPreviewHostExtraSuffix(): string {
  const flyAppName = process.env.FLY_APP_NAME;
  if (flyAppName?.startsWith('ws-')) {
    return `-${flyAppName}`;
  }
  return '';
}

/**
 * Build the leftmost hostname label for a preview URL.
 * Example outputs:
 *   - per-tenant:    "4000-0e000000000005-ws-ws-example8-hhhhhh"
 *   - non-Fly:       "4000-0e000000000005"
 */
export function buildPreviewHostLabel(port: number | string, machineId: string): string {
  return `${port}-${machineId}${getPreviewHostExtraSuffix()}`;
}

/**
 * The value preview auth cookies are scoped to: `preview_token-<scope>`.
 *
 * On Fly this is the workspace's own Fly app name, read from THIS machine's
 * env — never from the request Host, which an attacker controls. The Cloudflare
 * Worker forwards a preview cookie only when its suffix equals the app name it
 * parsed from the URL, and that same app name is what chooses the upstream. One
 * value for both decisions means a crafted hostname cannot pair one workspace's
 * cookie with another workspace's server.
 *
 * Off Fly (local dev, self-hosted) there is no app name and no Worker in the
 * path, so the machineId is used exactly as before.
 */
export function getPreviewCookieScope(machineId: string | null | undefined): string {
  const flyAppName = process.env.FLY_APP_NAME;
  if (flyAppName?.startsWith('ws-')) return flyAppName;
  return machineId ?? '';
}

// ---------------------------------------------------------------------------
// Loopback preview domains (`localhost`, `*.localhost`)
// ---------------------------------------------------------------------------

/**
 * Whether `previewDomain` is a loopback name: `localhost` or a name under it.
 * Browsers resolve every `*.localhost` to this computer themselves (RFC 6761
 * §6.3; Chromium, Firefox and Safari), so such previews need no DNS, and no
 * edge stands in front of them: the browser addresses this server directly,
 * on the port it listens on.
 */
export function isLoopbackPreviewDomain(previewDomain: string | null | undefined): boolean {
  if (!previewDomain) return false;
  const domain = previewDomain.toLowerCase().replace(/\.$/, '');
  return domain === 'localhost' || domain.endsWith('.localhost');
}

/**
 * The `Domain` attribute preview auth cookies get: `previewDomain`, so one
 * preview cookie serves every port of the workspace (a SPA on one port
 * fetching its backend on another) — except under a loopback domain. A
 * `localhost` name has no registrable domain (the Public Suffix List's default
 * rule makes `localhost` itself the public suffix), so browsers refuse a
 * cookie that names it as its Domain: the cookie would never be stored.
 * There the cookie is host-only, held by that one preview origin.
 */
export function previewCookieDomain(previewDomain: string | null | undefined): string | null {
  if (!previewDomain || isLoopbackPreviewDomain(previewDomain)) return null;
  return previewDomain;
}

/**
 * The machine label of loopback preview hosts (`<port>-local.localhost`). The
 * label names the instance an edge routes a preview to; on a loopback domain
 * there is no edge and the instance is whichever server listens on the port
 * the browser addressed, so the label is fixed.
 */
export const LOOPBACK_PREVIEW_MACHINE_LABEL = 'local';

/**
 * How browsers address this server's previews when no edge stands in front:
 * `<protocol>//<port>-<machineLabel>.<previewDomain>:<serverPort>`.
 * Null for edge-fronted preview domains (the cloud: https on the default
 * port, labelled with the routing machine's id), whose shape is unchanged.
 * Announced to clients in /info and the initial state.
 */
export function loopbackPreviewOriginOf(config: Pick<Config, 'previewDomain' | 'port' | 'local'>): LoopbackPreviewOrigin | null {
  const { previewDomain } = config;
  if (!previewDomain || !isLoopbackPreviewDomain(previewDomain)) return null;
  return {
    // The server's own scheme: https when it serves TLS itself (local mode's TLS_CERT_FILE).
    protocol: config.local?.tls ? 'https:' : 'http:',
    machineLabel: LOOPBACK_PREVIEW_MACHINE_LABEL,
    domain: previewDomain.toLowerCase().replace(/\.$/, ''),
    // In a container, the port people reach it at on the host (RUNHQ_PUBLISHED_AT), not the one it listens on.
    port: config.local?.publishedAt?.port ?? config.port,
  };
}

/** The origin of `port`'s preview under a loopback preview domain: one definition, the clients' too. */
export { loopbackPreviewOriginFor } from '@runhq/server-protocol';
