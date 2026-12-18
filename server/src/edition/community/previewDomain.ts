/**
 * Where Community's previews live when `PREVIEW_DOMAIN` is unset.
 *
 * Every preview needs an origin of its own: served on the app's origin, a
 * project's JavaScript could read the app's CSRF token and act as whoever is
 * signed in (accounts/requestGuard.ts refuses the path-based proxy for that).
 *
 * Served on this computer only (no public hostname), previews default to
 * `localhost` subdomains: `<port>-local.localhost:<server port>`. Browsers
 * resolve every `*.localhost` to loopback themselves (RFC 6761), so this needs
 * no DNS and no setup. Each of those names is another site than the app's
 * (`localhost` / `127.0.0.1`): the Public Suffix List's default rule makes
 * `localhost` the public suffix, so `5173-local.localhost` is its own
 * registrable domain. The app's session cookie is host-only (no `Domain`), so
 * it never reaches a preview host, and SameSite=Strict keeps it off requests a
 * preview page makes to the app.
 *
 * Served under a public hostname, `*.localhost` would point at the visitor's
 * own computer, not this server: the operator gives previews a wildcard name
 * of their own (`PREVIEW_DOMAIN`, DNS `*.<domain>` → this server); without
 * one there are no previews.
 */
import type { Config, PreviewDomainContext } from '../../config.js';
import { loopbackPreviewOriginOf } from '../../http/preview-host.js';

/** The loopback preview domain Community uses on this computer. */
export const COMMUNITY_LOOPBACK_PREVIEW_DOMAIN = 'localhost';

/** `loadConfig`'s `defaultPreviewDomain` for Community: `localhost` when served on this computer only, else none. */
export function communityDefaultPreviewDomain({ authMode, local }: PreviewDomainContext): string | null {
  if (authMode !== 'local' || !local || local.publicHostname) return null;
  return COMMUNITY_LOOPBACK_PREVIEW_DOMAIN;
}

/** What to say at boot about where previews are served, or why there are none. */
export function previewNotice(config: Pick<Config, 'previewDomain' | 'port' | 'local'>): string | null {
  const loopback = loopbackPreviewOriginOf(config);
  if (loopback) {
    return `[Community] Previews open on their own origins: ${loopback.protocol}//<port>-${loopback.machineLabel}.${loopback.domain}:${loopback.port}`;
  }
  if (config.previewDomain) return null;
  const served = config.local?.publicHostname;
  return served
    ? `[Community] Previews are off: served as ${served}, previews need a wildcard name of their own. ` +
        'Set PREVIEW_DOMAIN=<domain> with DNS *.<domain> pointing at this server (accounts/README.md, "Previews").'
    : '[Community] Previews are off (PREVIEW_DOMAIN is empty).';
}
