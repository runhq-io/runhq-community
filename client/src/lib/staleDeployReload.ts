/**
 * staleDeployReload — recover a page whose deploy was replaced under it.
 *
 * The web client is served as content-hashed files, and a deploy replaces the
 * whole set: the chunks the previous build referenced are gone the moment the
 * new one is live, and the host answers a request for one with the SPA
 * fallback — index.html, 200, text/html — which the browser refuses to run as
 * a module. A page that was open across the deploy still works for everything
 * it has already loaded, but every code-split import from then on fails: the
 * file editor, the review editor, the diff surfaces. The first thing most
 * people do that needs a late chunk is open a file, so the deploy read as
 * "documents cannot be opened", and Retry could not help — it re-fetched a
 * file that no longer exists.
 *
 * Vite raises `vite:preloadError` on `window` for every dynamic import (and
 * CSS preload) that fails. That is the definitive signal that this page's
 * assets are gone, because nothing else on the page that has not loaded yet
 * can load either; the correct response is to reload, which is what the
 * error screens were asking the user to do by hand.
 *
 * The reload happens ONCE per build. The build is identified by the entry
 * module's URL (`import.meta.url` in main.tsx): the entry chunk's hash
 * cascades from every chunk it references, so a replaced deploy always means
 * a different URL, while a reload that lands on the SAME build again means
 * the failure was not a stale deploy at all — the network is down, or the
 * deploy itself is broken — and reloading would loop (a route-level chunk
 * that fails at boot would reload, fail at boot, reload…). It has to be the
 * ENTRY's URL: this module's own would only change when this module or its
 * imports change, and under any chunking that shares it between entries it
 * would sit still across deploys.
 * The build that was reloaded for is kept in sessionStorage, which is this
 * tab's memory across the reload and nothing wider. Without storage there is
 * no auto-reload: a dead editor with a Retry button is recoverable; an endless
 * reload is not.
 *
 * Before the reload, the browser cache is repaired (boot/assetCacheRepair): a
 * build file the browser once got index.html for while it was missing is kept
 * that way for a year (build files are cached immutably), and a reload alone
 * would load the same wrong copy again.
 *
 * The import is left rejecting (the event is not default-prevented): the
 * lazy boundary shows its error screen until the reload lands, and stays as
 * the fallback when the user keeps the page — the `beforeunload` guards over
 * unsaved editor buffers still stand in front of this reload like any other,
 * so nothing unsaved is lost silently.
 */

import { assetUrlsInText, repairAssetCache } from '@/boot/assetCacheRepair';

export const STALE_DEPLOY_RELOAD_KEY = 'runhq:stale-deploy-reloaded-for';

type ReloadMemory = Pick<Storage, 'getItem' | 'setItem'>;

export interface StaleDeployReloadOptions {
  /** Performs the reload. Default `window.location.reload()`. */
  reload?: () => void;
  /** Remembers, across the reload, which build already reloaded. Default `sessionStorage`; null disables auto-reload. */
  storage?: ReloadMemory | null;
  /** Identifies the build this page runs: the ENTRY module's `import.meta.url`, whose hash changes with every deploy. */
  buildId: string;
  /** Where Vite dispatches the event. Default `window`. */
  target?: EventTarget;
  /** Fixes the browser cache before the reload; given the build files the error names. Default {@link repairAssetCache}. */
  repair?: (failedUrls: string[]) => Promise<unknown>;
}

function defaultStorage(): ReloadMemory | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    // Accessing the accessor itself throws when site data is blocked.
    return null;
  }
}

/** Reads the build a previous page in this tab reloaded for; null when unknown or unreadable. */
function reloadedFor(storage: ReloadMemory): string | null {
  try {
    return storage.getItem(STALE_DEPLOY_RELOAD_KEY);
  } catch {
    return null;
  }
}

/** Records the build about to be reloaded for; false when it could not be recorded. */
function remember(storage: ReloadMemory, buildId: string): boolean {
  try {
    storage.setItem(STALE_DEPLOY_RELOAD_KEY, buildId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reload the page, once per build, when a code-split chunk fails to load.
 * Returns the uninstaller.
 */
export function installStaleDeployReload(options: StaleDeployReloadOptions): () => void {
  const reload = options.reload ?? (() => window.location.reload());
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const { buildId } = options;
  const target = options.target ?? window;
  const repair = options.repair ?? ((failedUrls: string[]) => repairAssetCache({ extraUrls: failedUrls }));

  const onPreloadError = (event: Event) => {
    if (!storage) return;
    // This build already reloaded once and still cannot load its chunks: the
    // deploy was not replaced, so a reload would change nothing.
    if (reloadedFor(storage) === buildId) return;
    // If the marker cannot be written there is nothing to stop a loop.
    if (!remember(storage, buildId)) return;
    const payload = (event as Event & { payload?: unknown }).payload;
    const message = payload instanceof Error ? payload.message : String(payload ?? '');
    const failedUrls = typeof location === 'undefined' ? [] : assetUrlsInText(message, location.origin);
    // The reload waits for the repair: it is what makes the reload load the real file.
    void repair(failedUrls).catch(() => {}).then(reload);
  };

  target.addEventListener('vite:preloadError', onPreloadError);
  return () => target.removeEventListener('vite:preloadError', onPreloadError);
}
