/**
 * Preview addresses as this browser opens them. `toProxyUrl` and
 * `withPreviewUrl` live in `@runhq/ui` (`src/api/proxyUrl.ts`), shared with the
 * app; this adds what the web client's preview frames need.
 */
import { previewSignInRequired, toProxyUrl, withPreviewUrl } from '@runhq/ui';

export { toProxyUrl, withPreviewUrl } from '@runhq/ui';

/** The latest load asked of each frame: a slower sign-in for an earlier one never overwrites it. */
const frameLoads = new WeakMap<HTMLIFrameElement, number>();

/**
 * Load `localUrl`'s preview into `frame`, signed in for this browser (a
 * preview sign-in ticket, where one is needed). The latest call wins.
 */
export function loadPreviewFrame(frame: HTMLIFrameElement, localUrl: string): void {
  const load = (frameLoads.get(frame) ?? 0) + 1;
  frameLoads.set(frame, load);
  withPreviewUrl(localUrl, (url) => {
    if (frameLoads.get(frame) === load) frame.src = url;
  });
}

/**
 * The address a preview frame is first rendered with, or null when it must be
 * signed in to first: the frame then starts empty and `loadPreviewFrame` loads it.
 */
export function initialPreviewFrameSrc(localUrl: string): string | null {
  return previewSignInRequired() ? null : toProxyUrl(localUrl);
}
