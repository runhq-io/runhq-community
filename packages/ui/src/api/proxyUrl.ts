import { serverBridge } from './bridge';

/**
 * Workspace-local URL → externally reachable proxy URL.
 *
 * Anything a workspace process binds (dev servers, PR previews, job previews) is
 * addressable only as `http://localhost:<port>` *inside* that workspace's
 * container. Handing such a URL to the browser points it at the viewer's own
 * machine instead. `window.server.toProxyUrl` rewrites it to the per-port
 * preview host (e.g. `https://<port>-<machine>.<preview-domain>`), or to the
 * workspace's `/preview-proxy/<port>` route when no preview domain is
 * configured, attaching the session token.
 *
 * The runtime helper is installed on the `window.server` singleton at connect
 * time and is not part of its published type, so the cast lives here — once —
 * rather than being re-invented at every call site. Shared by the web client
 * and the app (both install the same bridge; see `serverBridge`).
 *
 * @param localUrl workspace-local URL, e.g. `http://localhost:3101`
 * @param opts `withToken: false` for links that leave the session (anything
 *   shared or made public) — it keeps the session credential out of the URL.
 */
export function toProxyUrl(localUrl: string, opts?: { withToken?: boolean }): string {
  const srv = serverBridge() as { toProxyUrl?: (url: string, opts?: { withToken?: boolean }) => string } | undefined;
  return srv?.toProxyUrl ? srv.toProxyUrl(localUrl, opts) : localUrl;
}

interface PreviewSignInBridge {
  previewSignInRequired?: () => boolean;
  toSignedInProxyUrl?: (url: string) => Promise<string>;
}

/**
 * Whether opening a preview in this browser first needs a sign-in ticket
 * (RunHQ Community: the session is a cookie this page cannot read). False in
 * the cloud, whose `toProxyUrl` addresses carry the session token.
 */
export function previewSignInRequired(): boolean {
  const srv = serverBridge() as PreviewSignInBridge | undefined;
  return !!srv?.previewSignInRequired?.();
}

/** `toProxyUrl(localUrl)`, signed in for this browser (a single-use preview sign-in ticket) when it needs to be. */
export async function toSignedInProxyUrl(localUrl: string): Promise<string> {
  const srv = serverBridge() as PreviewSignInBridge | undefined;
  return srv?.toSignedInProxyUrl ? srv.toSignedInProxyUrl(localUrl) : toProxyUrl(localUrl);
}

/**
 * Hand `localUrl`'s preview address, as this browser opens it, to `use`: at
 * once when no sign-in is needed (the cloud: so a click's window.open stays
 * inside the click), else as soon as the sign-in ticket is there. Every place
 * that loads or opens a preview goes through here.
 */
export function withPreviewUrl(localUrl: string, use: (url: string) => void): void {
  if (!previewSignInRequired()) {
    use(toProxyUrl(localUrl));
    return;
  }
  void toSignedInProxyUrl(localUrl).then(use);
}
