import { desktopBridge, type DesktopAppInfo } from '@runhq/ui/platform/desktopBridge';
import { copyPendingTextToClipboard } from './clipboard';

/**
 * The origin a link meant for someone else is built on.
 *
 * On the web that is the page's own origin. In RunHQ desktop the page lives at
 * app://runhq, which opens nowhere outside the app, so the link is built on
 * the web app's address the desktop was built with (DesktopAppInfo.webAppUrl).
 * Null when there is no such address (a desktop build without one): there is
 * then no link anyone else could open.
 *
 * The desktop's answer is asked once and kept — it is fixed for the build.
 */
let desktopOrigin: Promise<string | null> | null = null;

export function shareOrigin(): Promise<string | null> {
  const bridge = desktopBridge();
  if (!bridge) return Promise.resolve(window.location.origin);
  const origin = desktopOrigin ?? bridge.appInfo().then((info: DesktopAppInfo) => info.webAppUrl || null, () => null);
  desktopOrigin = origin;
  return origin;
}

/** The shareable URL for an in-app path (`/server/…`), or null when there is none. */
export async function shareUrl(path: string): Promise<string | null> {
  const origin = await shareOrigin();
  return origin ? origin + path : null;
}

/**
 * Copy the shareable URL for an in-app path; false when there is none or the
 * copy failed. The path may still be on its way (a link the cloud mints): the
 * clipboard write starts inside the click either way, which Safari requires.
 */
export async function copyShareLink(path: string | Promise<string | null>): Promise<boolean> {
  return copyPendingTextToClipboard(
    Promise.resolve(path).then((p) => (p === null ? null : shareUrl(p))),
  );
}

/** For tests: forget the desktop's answer. */
export function resetShareOriginForTests(): void {
  desktopOrigin = null;
}
