// @vitest-environment jsdom
//
// A browser that asked for a build file while it was missing keeps index.html
// under that name for a year (build files are cached immutably). These decide
// which cached copies get refetched, and when the page reloads.
import { describe, it, expect, vi } from 'vitest';
import {
  ENTRY_RECOVERY_KEY,
  assetUrlsInText,
  buildAssetUrl,
  installEntryFailureRecovery,
  repairAssetCache,
} from './assetCacheRepair';

const ORIGIN = 'https://app.example.com';
const VENDOR = `${ORIGIN}/assets/vendor-react-C4ArpOxM.js`;
const PAGE = `${ORIGIN}/assets/ServerPage-CsyCytpA.js`;

function response(type: string, status = 200) {
  return new Response(type === 'html' ? '<!doctype html>' : 'export {}', {
    status,
    headers: { 'content-type': type === 'html' ? 'text/html; charset=utf-8' : 'text/javascript' },
  });
}

/** A fake fetch: `cached` is what the browser cache holds, `network` what the server now serves. */
function fakeFetch(cached: Record<string, 'html' | 'js'>, network: Record<string, 'html' | 'js'>) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const key = String(url);
    if (init?.cache === 'only-if-cached') {
      if (!cached[key]) throw new TypeError('not cached');
      return response(cached[key]);
    }
    return response(network[key] ?? 'html');
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

const noDom = { querySelectorAll: () => [] as unknown as NodeListOf<Element> };

describe('buildAssetUrl / assetUrlsInText', () => {
  it('accepts same-origin build files only', () => {
    expect(buildAssetUrl('/assets/x-1.js', ORIGIN)).toBe(`${ORIGIN}/assets/x-1.js`);
    expect(buildAssetUrl('https://cdn.example/assets/x-1.js', ORIGIN)).toBeNull();
    expect(buildAssetUrl('/fonts/a.woff2', ORIGIN)).toBeNull();
    expect(buildAssetUrl('/api/servers', ORIGIN)).toBeNull();
  });

  it('finds the file a browser’s import error names', () => {
    expect(assetUrlsInText(`Failed to fetch dynamically imported module: ${PAGE}`, ORIGIN)).toEqual([PAGE]);
    expect(assetUrlsInText('Unable to preload CSS for /assets/CrmView-1.css', ORIGIN)).toEqual([`${ORIGIN}/assets/CrmView-1.css`]);
    expect(assetUrlsInText('Importing a module script failed.', ORIGIN)).toEqual([]);
  });
});

describe('repairAssetCache', () => {
  it('refetches only the files whose cached copy is HTML, and reports the ones that came back real', async () => {
    const fetchImpl = fakeFetch({ [VENDOR]: 'html', [PAGE]: 'js' }, { [VENDOR]: 'js', [PAGE]: 'js' });
    const repaired = await repairAssetCache({ fetchImpl, origin: ORIGIN, doc: noDom, perf: null, extraUrls: [VENDOR, PAGE] });

    expect(repaired).toEqual([VENDOR]);
    const reloads = fetchImpl.mock.calls.filter(([, init]) => (init as RequestInit)?.cache === 'reload');
    expect(reloads.map(([url]) => url)).toEqual([VENDOR]);
  });

  it('reports nothing when the file is still missing — a reload would not help', async () => {
    const fetchImpl = fakeFetch({ [VENDOR]: 'html' }, { [VENDOR]: 'html' });
    expect(await repairAssetCache({ fetchImpl, origin: ORIGIN, doc: noDom, perf: null, extraUrls: [VENDOR] })).toEqual([]);
  });

  it('checks the files the page references and has fetched, not just the named ones', async () => {
    document.head.innerHTML = `<script type="module" src="/assets/index-A.js"></script><link rel="modulepreload" href="/assets/vendor-react-C4ArpOxM.js"><link rel="icon" href="/favicon.ico">`;
    const perf = { getEntriesByType: () => [{ name: PAGE }, { name: `${ORIGIN}/api/servers` }] as unknown as PerformanceEntryList };
    const fetchImpl = fakeFetch({}, {});
    await repairAssetCache({ fetchImpl, origin: ORIGIN, doc: document, perf });

    const checked = fetchImpl.mock.calls.map(([url]) => url).sort();
    expect(checked).toEqual([`${ORIGIN}/assets/index-A.js`, PAGE, VENDOR].sort());
    document.head.innerHTML = '';
  });

  it('never rejects', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
    await expect(repairAssetCache({ fetchImpl, origin: ORIGIN, doc: noDom, perf: null, extraUrls: [VENDOR] })).resolves.toEqual([]);
  });
});

describe('installEntryFailureRecovery', () => {
  function memoryStorage(initial: Record<string, string> = {}) {
    const map = new Map(Object.entries(initial));
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, map };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  function failEntry(src = '/assets/index-BBBB.js') {
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', src);
    document.head.appendChild(script);
    script.dispatchEvent(new Event('error'));
    script.remove();
  }

  it('repairs and reloads once when the entry module fails to load', async () => {
    const reload = vi.fn();
    const repair = vi.fn(async () => [VENDOR]);
    const storage = memoryStorage();
    const off = installEntryFailureRecovery({ reload, repair, storage, origin: location.origin });
    failEntry();
    await settle();
    expect(repair).toHaveBeenCalledWith([`${location.origin}/assets/index-BBBB.js`]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.map.get(ENTRY_RECOVERY_KEY)).toBe(`${location.origin}/assets/index-BBBB.js`);
    off();
  });

  it('does not reload when nothing was repaired (offline, a broken deploy)', async () => {
    const reload = vi.fn();
    const off = installEntryFailureRecovery({ reload, repair: async () => [], storage: memoryStorage(), origin: location.origin });
    failEntry();
    await settle();
    expect(reload).not.toHaveBeenCalled();
    off();
  });

  it('does not loop: the same entry failing after its reload is left alone', async () => {
    const reload = vi.fn();
    const repair = vi.fn(async () => [VENDOR]);
    const storage = memoryStorage({ [ENTRY_RECOVERY_KEY]: `${location.origin}/assets/index-BBBB.js` });
    const off = installEntryFailureRecovery({ reload, repair, storage, origin: location.origin });
    failEntry();
    await settle();
    expect(repair).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    off();
  });

  it('ignores errors from anything but a build module script', async () => {
    const repair = vi.fn(async () => [VENDOR]);
    const off = installEntryFailureRecovery({ reload: vi.fn(), repair, storage: memoryStorage(), origin: location.origin });
    const img = document.createElement('img');
    document.body.appendChild(img);
    img.dispatchEvent(new Event('error'));
    failEntry('https://www.googletagmanager.com/gtag/js');
    await settle();
    expect(repair).not.toHaveBeenCalled();
    off();
  });
});
