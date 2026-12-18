/**
 * assetCacheRepair — undo a browser cache entry that holds index.html under a
 * build file's name.
 *
 * Build files (`/assets/*`) are cached for a year without revalidation
 * (`public/_headers`), because a hashed name always means the same bytes. But
 * Pages answers a name it has no file for with index.html (the SPA fallback),
 * and that answer gets the same header. A browser that asks for a build file
 * while it is missing (a tab older than the retention window,
 * scripts/retain-client-assets.ts) keeps index.html under that name for a
 * year. If the same file is deployed again later (same content, same name:
 * a reverted library upgrade brings its vendor chunk back), that browser
 * keeps running index.html as the module and the app cannot start, reload or
 * not. Nothing on the server can reach that cache entry.
 *
 * The page can. `fetch(url, { cache: 'reload' })` goes to the network and
 * replaces the stored entry, and `cache: 'only-if-cached'` reads an entry
 * without any network, so the page checks every build file it knows of, and
 * refetches only those whose stored copy is HTML (verified in Chromium: a
 * module that failed on a cached HTML answer loads after this and a reload).
 *
 * Runs at two points, both after a build file failed to load:
 *  - the entry module or one of its static imports (the vendor chunks):
 *    the app's own code never runs, so {@link installEntryFailureRecovery} is
 *    inlined into index.html as a classic script (build-config/assetRecoveryTag);
 *  - a code-split import (lib/staleDeployReload), before its reload.
 *
 * Self-contained (no imports): it is compiled on its own for index.html.
 */

/** Where Vite writes the content-hashed build files. */
const ASSET_PATH_PREFIX = '/assets/';

/** Remembers, across the reload, which entry this tab already recovered for. */
export const ENTRY_RECOVERY_KEY = 'runhq:entry-recovery-reloaded-for';

export interface RepairAssetCacheOptions {
  /** URLs known to have failed (e.g. named in the import error), checked with the rest. */
  extraUrls?: Iterable<string>;
  fetchImpl?: typeof fetch;
  doc?: Pick<Document, 'querySelectorAll'>;
  /** Source of this document's resource timing entries; null to skip. */
  perf?: Pick<Performance, 'getEntriesByType'> | null;
  /** This page's origin: only same-origin build files are checked. */
  origin?: string;
}

/** The same-origin build file a URL names, as an absolute URL; null for anything else. */
export function buildAssetUrl(raw: string, origin: string): string | null {
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || !url.pathname.startsWith(ASSET_PATH_PREFIX)) return null;
  url.hash = '';
  return url.href;
}

/** Build-file URLs named in free text, e.g. "Failed to fetch dynamically imported module: https://…/assets/x.js". */
export function assetUrlsInText(text: string, origin: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:https?:\/\/[^\s'"()]+)?\/assets\/[^\s'"()]+/g)) {
    const url = buildAssetUrl(match[0], origin);
    if (url) found.push(url);
  }
  return found;
}

/** Every build file this document has asked for or references. */
function knownAssetUrls(options: Required<Pick<RepairAssetCacheOptions, 'origin'>> & RepairAssetCacheOptions): Set<string> {
  const { origin } = options;
  const urls = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const url = raw ? buildAssetUrl(raw, origin) : null;
    if (url) urls.add(url);
  };
  for (const raw of options.extraUrls ?? []) add(raw);
  // The entry, its stylesheet and modulepreloads, and the modulepreload links
  // Vite adds for each code-split import's dependencies.
  const doc = options.doc ?? (typeof document === 'undefined' ? null : document);
  doc?.querySelectorAll('script[src], link[href]').forEach((el) => {
    add(el.getAttribute('src') ?? el.getAttribute('href'));
  });
  // Everything fetched so far, including imports that have no element.
  const perf = options.perf === undefined ? (typeof performance === 'undefined' ? null : performance) : options.perf;
  try {
    for (const entry of perf?.getEntriesByType('resource') ?? []) add(entry.name);
  } catch {
    // No resource timing: the elements and named URLs still cover the entry graph.
  }
  return urls;
}

function isHtml(res: Response): boolean {
  return (res.headers.get('content-type') ?? '').toLowerCase().includes('text/html');
}

/**
 * Refetch, past the cache, every build file whose cached copy is HTML.
 * Resolves with the ones that came back as the real file, i.e. those a reload
 * can now load. Never rejects.
 */
export async function repairAssetCache(options: RepairAssetCacheOptions = {}): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'undefined' ? null : fetch);
  const origin = options.origin ?? (typeof location === 'undefined' ? null : location.origin);
  if (!fetchImpl || !origin) return [];
  const urls = knownAssetUrls({ ...options, origin });

  const repaired = await Promise.all(
    [...urls].map(async (url) => {
      try {
        // The stored copy only; no network. Not stored → rejects or 504.
        const cached = await fetchImpl(url, { cache: 'only-if-cached', mode: 'same-origin' });
        if (!cached.ok || !isHtml(cached)) return null;
        const fresh = await fetchImpl(url, { cache: 'reload' });
        // Read to the end so the replacement is stored completely.
        await fresh.arrayBuffer();
        return fresh.ok && !isHtml(fresh) ? url : null;
      } catch {
        return null;
      }
    }),
  );
  return repaired.filter((url): url is string => url !== null);
}

export interface EntryFailureRecoveryOptions {
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  reload?: () => void;
  repair?: (extraUrls: string[]) => Promise<string[]>;
  origin?: string;
}

function sessionStorageOrNull(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * When the app's entry module (or one of its static imports) fails to load,
 * repair the cache and reload, once per entry. Only reloads when the repair
 * fixed something: offline, or a broken deploy, a reload would change
 * nothing. Returns the uninstaller.
 */
export function installEntryFailureRecovery(options: EntryFailureRecoveryOptions = {}): () => void {
  const target = options.target ?? window;
  const storage = options.storage === undefined ? sessionStorageOrNull() : options.storage;
  const reload = options.reload ?? (() => location.reload());
  const origin = options.origin ?? location.origin;
  const repair = options.repair ?? ((extraUrls: string[]) => repairAssetCache({ extraUrls }));

  const onError = (event: Event) => {
    const el = event.target as { tagName?: string; type?: string; src?: string } | null;
    // A module script's `error` fires when any module in its graph fails to load.
    if (!el || el.tagName !== 'SCRIPT' || el.type !== 'module' || !el.src) return;
    const entry = buildAssetUrl(el.src, origin);
    if (!entry || !storage) return;
    try {
      // This entry already reloaded once and failed again: do not loop.
      if (storage.getItem(ENTRY_RECOVERY_KEY) === entry) return;
    } catch {
      return;
    }
    void repair([entry]).then((repaired) => {
      if (repaired.length === 0) return;
      try {
        storage.setItem(ENTRY_RECOVERY_KEY, entry);
      } catch {
        return;
      }
      reload();
    });
  };

  // Capture: `error` on an element does not bubble to window.
  target.addEventListener('error', onError, true);
  return () => target.removeEventListener('error', onError, true);
}
