/**
 * "Is anyone looking?" — the one host signal the merge-status stores and hooks
 * need beyond the server bridge.
 *
 * The branch/PR/audit freshness model (branchStatusStore, prAuditStore,
 * useLiveBranchPr, useJobListGitStatus) skips work while the screen is hidden
 * and re-reads the moment the person comes back to it. On the web that is the
 * page's visibility plus window focus; a native host has its own notion (React
 * Native's AppState). This module is the seam: the DOM binding is the default,
 * so the web needs no setup, and a host without a DOM installs its own with
 * {@link configureAppForeground} at boot. Without either, nothing is hidden and
 * nothing fires — the stores still answer reads and the server's pushes.
 */
export interface AppForeground {
  /** True while the app is in the background / the page is hidden. */
  isHidden(): boolean;
  /**
   * Call `onForeground` whenever the person comes back to the app (the page
   * turns visible, the window regains focus, the app returns to the
   * foreground). One return can fire it more than once — the web's
   * `visibilitychange` and `focus` arrive as a pair; callers that care fuse
   * them. Returns the unsubscribe.
   */
  subscribe(onForeground: () => void): () => void;
}

const hasDom = (): boolean =>
  typeof document !== 'undefined'
  && typeof window !== 'undefined'
  && typeof window.addEventListener === 'function';

/** The browser's answer: document visibility + window focus. */
export const domAppForeground: AppForeground = {
  isHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  subscribe: (onForeground) => {
    if (!hasDom()) return () => undefined;
    const onVisible = () => { if (document.visibilityState === 'visible') onForeground(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onForeground);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onForeground);
    };
  },
};

let current: AppForeground = domAppForeground;

/** Install the host's foreground signal (a native app's AppState binding). */
export function configureAppForeground(foreground: AppForeground): void {
  current = foreground;
}

/** The installed foreground signal — the DOM's unless a host configured one. */
export function appForeground(): AppForeground {
  return current;
}
