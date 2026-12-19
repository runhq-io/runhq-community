import i18n, { type BackendModule, type ResourceKey } from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { i18nNamespaces, fallbackLocale, type AvailableLocale } from '@runhq/ui';
import { en } from '@runhq/ui/i18n/locales/en';

export const SUPPORTED_LANGUAGES = [
  { code: 'en', label: 'English', flag: '🇺🇸' },
  { code: 'ko', label: '한국어', flag: '🇰🇷' },
] as const;

export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number]['code'];

type Catalog = Record<string, ResourceKey>;

/**
 * Each locale's catalog, as its own chunk. English, the fallback, is bundled
 * with the app (it renders whenever a key is missing, so it is always needed);
 * every other locale downloads only for someone using it. Bundling them all
 * put every language's strings in the entry chunk, in front of the first
 * paint for everyone. Typed by AvailableLocale, so a new locale cannot ship
 * without a loader.
 */
const catalogs: Record<AvailableLocale, () => Promise<Catalog>> = {
  en: () => Promise.resolve(en),
  ko: () => import('@runhq/ui/i18n/locales/ko').then((m) => m.ko),
};

/**
 * A translation namespace one edition brings (edition/types.ts `catalogs`):
 * English bundled, like the shared fallback, and every other locale on demand.
 * A name the shared catalogs also define ADDS the edition's keys to that
 * namespace (the cloud's billing copy in `settings`), so the shared catalogs —
 * which RunHQ Community ships — carry none of it.
 */
export type EditionCatalogs = Record<string, { en: Catalog } & { [L in Exclude<AvailableLocale, 'en'>]: () => Promise<Catalog> }>;

const editionCatalogs = new Map<string, EditionCatalogs[string]>();

/** Adds an edition's namespaces before the first render; settles once the current language has them. */
export async function registerEditionCatalogs(catalogs: EditionCatalogs | undefined): Promise<void> {
  const namespaces = Object.keys(catalogs ?? {});
  if (!catalogs || namespaces.length === 0) return;
  for (const ns of namespaces) {
    editionCatalogs.set(ns, catalogs[ns]);
    // Added to whatever the shared catalog already put there, as a new object:
    // i18next's own deep merge writes into the bundled catalog module itself.
    const current = (i18n.getResourceBundle(fallbackLocale, ns) ?? {}) as Catalog;
    i18n.addResourceBundle(fallbackLocale, ns, mergeCatalogs(current, catalogs[ns].en), false, true);
  }
  // A shared namespace already loaded in another language (the visitor's,
  // read before boot got here) is read again, now with the edition's keys.
  const extended = namespaces.filter((ns) => isSharedNamespace(ns));
  if (extended.length > 0) await i18n.reloadResources(i18n.languages.filter(isAvailableLocale), extended);
  await i18n.loadNamespaces(namespaces);
}

function isSharedNamespace(ns: string): boolean {
  return (i18nNamespaces as readonly string[]).includes(ns);
}

/** `extra`'s keys added to `base`, nested objects merged rather than replaced. */
function mergeCatalogs(base: Catalog, extra: Catalog): Catalog {
  const merged: Catalog = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const prior = merged[key];
    merged[key] = prior && typeof prior === 'object' && value && typeof value === 'object'
      ? mergeCatalogs(prior as Catalog, value as Catalog)
      : value;
  }
  return merged;
}

function isAvailableLocale(code: string): code is AvailableLocale {
  return Object.prototype.hasOwnProperty.call(catalogs, code);
}

/**
 * i18next's loader for the locales not bundled. i18next asks it for each
 * (language, namespace) it lacks — `ko-KR`, then `ko`, then the fallback — and
 * never for one already in the store (`partialBundledLanguages`). A code with
 * no catalog of its own (a regional variant, an unsupported language) gets an
 * empty bundle, so lookups fall through to the next code exactly as they did
 * when every catalog was bundled.
 */
const catalogBackend: BackendModule = {
  type: 'backend',
  // read(language, namespace, callback): declared, not left to i18next to guess
  // from the parameter count (deprecated since i18next 26.7).
  callbackApi: true,
  init() {},
  read(language, namespace, callback) {
    if (!isAvailableLocale(language)) {
      callback(null, {});
      return;
    }
    const own = editionCatalogs.get(namespace);
    const shared: Promise<Catalog> = own && !isSharedNamespace(namespace)
      ? Promise.resolve({})
      : catalogs[language]().then((catalog) => (catalog[namespace] ?? {}) as Catalog);
    const edition: Promise<Catalog> = !own
      ? Promise.resolve({})
      : language === fallbackLocale ? Promise.resolve(own.en) : own[language as Exclude<AvailableLocale, 'en'>]();
    Promise.all([shared, edition]).then(
      ([base, extra]) => callback(null, mergeCatalogs(base, extra)),
      (err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), null),
    );
  },
};

/**
 * Settles once the detected language's catalog is in. main.tsx renders after
 * it, so a Korean visitor never sees an English first frame. English needs no
 * download and settles at once. A later `changeLanguage` loads the new
 * catalog before it switches.
 */
export const i18nReady = i18n
  .use(LanguageDetector)
  .use(catalogBackend)
  .use(initReactI18next)
  .init({
    // A copy: i18next stores bundles by reference, and an edition's keys are
    // added to them (registerEditionCatalogs) — never to the shared module.
    resources: { [fallbackLocale]: { ...en } },
    partialBundledLanguages: true,
    // Load synchronously when nothing needs downloading (an English visitor,
    // and the unit tests that import this module and render at once).
    initAsync: false,
    fallbackLng: fallbackLocale,
    defaultNS: 'common',
    ns: i18nNamespaces,
    interpolation: {
      // React already escapes JSX children, so plain `t(...)` results rendered
      // as JSX text are safe by default. Keep escapeValue:false here so values
      // like "R&D" don't get double-escaped to "R&amp;D" in normal interpolation.
      // Translations that need to render markup (e.g. <strong>{{name}}</strong>)
      // must use the <Trans> component — never pipe t() output through
      // dangerouslySetInnerHTML.
      escapeValue: false,
    },
    detection: {
      order: ['localStorage', 'navigator'],
      lookupLocalStorage: 'runhq:language',
      caches: ['localStorage'],
    },
  });

// Sync html lang attribute when language changes
i18n.on('languageChanged', (lng) => {
  document.documentElement.lang = lng;
});

// Set initial lang attribute
document.documentElement.lang = i18n.language;

export default i18n;
