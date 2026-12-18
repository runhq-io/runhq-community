// Shared iframe security attributes for the dev-server preview panes
// (PreviewPanel and BrowserPane). Kept in one place so the two panes can't drift.
//
// `allow-pointer-lock` is required for the framed app to call
// element.requestPointerLock(). Without it the browser blocks pointer lock in a
// sandboxed iframe, which breaks 3D games / first-person controls that rely on
// capturing the mouse.
export const PREVIEW_IFRAME_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-popups allow-pointer-lock';

// The preview is served cross-origin (the proxy subdomain / path), so in browsers
// that treat pointer-lock as a Permissions-Policy feature (default allowlist
// `self`) we must also delegate it to the frame via the `allow` attribute.
export const PREVIEW_IFRAME_ALLOW = 'pointer-lock';

/**
 * The address a pane's own preview frame reports with `runhq:navigate`, or null
 * when the message is anything else.
 *
 * The framed app is untrusted (it is the member's running code), so the gate is
 * twofold: the message must come from THIS pane's frame (other panes' frames
 * post the same event), and what it reports must be a web address — the only
 * kind of page the frame can be on. The pane's history keeps the address and
 * "Open in new tab" hands it to `window.open` from the app's own origin, where
 * a `javascript:` URL would run as the signed-in member.
 */
export function previewNavigation(e: MessageEvent, frame: HTMLIFrameElement | null): string | null {
  if (!e.data || e.data.type !== 'runhq:navigate') return null;
  if (!frame || e.source !== frame.contentWindow) return null;
  const url: unknown = e.data.url;
  return typeof url === 'string' && isWebUrl(url) ? url : null;
}

/**
 * Whether `url` is an absolute http(s) address — the only kind a preview pane
 * may hand to "Open in new tab" (its home URL comes from project settings, not
 * only from the frame).
 */
export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
