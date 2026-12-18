import { desktopBridge } from '@runhq/ui/platform/desktopBridge';

export interface UpdateStatus {
  available: boolean;
  version?: string;
  /** Why this install does not update itself (a dev build, or run from outside Applications on macOS). */
  disabledReason?: string;
}

/** The desktop app's own updater; null on web and in the Mac App Store build, which the App Store updates. */
function appUpdater() {
  return desktopBridge()?.updater ?? null;
}

/**
 * Whether this install updates itself, so the UI offers "Check for updates":
 * RunHQ desktop, except the Mac App Store build. False on web.
 */
export function canUpdateItself(): boolean {
  return appUpdater() !== null;
}

/**
 * Checks for an update through RunHQ desktop's main process (electron-updater,
 * apps/desktop/src/main/updater.ts). No-op where the app does not update
 * itself (web, Mac App Store): returns `{ available: false }`.
 */
export async function checkForUpdate(): Promise<UpdateStatus> {
  const updater = appUpdater();
  if (!updater) return { available: false };
  const status = await updater.check();
  if (status.available) return { available: true, version: status.version };
  return status.disabledReason ? { available: false, disabledReason: status.disabledReason } : { available: false };
}

/** The running app's version; null on web. */
export async function currentAppVersion(): Promise<string | null> {
  const bridge = desktopBridge();
  if (!bridge) return null;
  return (await bridge.appInfo()).version;
}

// The account menu's "Check for updates" (ProfileFooter), asked in this page.
const pageCheckListeners = new Set<() => void>();

/** The member asked to check for updates from the UI itself (the account menu). */
export function requestUpdateCheck(): void {
  for (const listener of pageCheckListeners) listener();
}

/**
 * Calls `handler` when the member asks to check for updates: "Check for
 * Updates…" in the desktop app's menu (macOS), or the account menu's item.
 * Returns an unsubscribe; a no-op where the app does not update itself.
 */
export function onUpdateCheckRequested(handler: () => void): () => void {
  const updater = appUpdater();
  if (!updater) return () => {};
  pageCheckListeners.add(handler);
  const offMenu = updater.onCheckRequested(handler);
  return () => {
    pageCheckListeners.delete(handler);
    offMenu();
  };
}

/**
 * Downloads the update found by the last checkForUpdate() in the background
 * and stages it once main has verified its signature. Deliberately does NOT
 * relaunch: the update applies the next time the app is opened (Discord-style:
 * never interrupt the user). No-op where the app does not update itself, or
 * when nothing is pending.
 *
 * `onProgress` (optional) receives a 0..1 download fraction for a passive
 * progress indicator.
 */
export async function downloadAndInstallUpdate(
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const updater = appUpdater();
  if (!updater) return;
  await updater.downloadAndInstall(onProgress);
}

/**
 * Restarts the app, booting into the staged update. Desktop only. Called only
 * from the member's own Restart now; the app never restarts on its own.
 */
export async function relaunchApp(): Promise<void> {
  const updater = appUpdater();
  if (!updater) return;
  await updater.relaunch();
}
