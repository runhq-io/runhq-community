/**
 * Shared translation catalogs. Imported by both the web client (client/src/i18n/index.ts,
 * which adds the browser language detector) and the mobile client (apps/mobile/src/i18n,
 * which will use Expo's locale resolver) — neither of those host-specific concerns
 * lives in this package.
 */

import { en } from './locales/en';
import { ko } from './locales/ko';

/**
 * Every locale's catalog. A host that loads locales on demand imports the
 * per-locale modules (`./locales/<code>`) instead; this map bundles them all.
 */
export const i18nResources = { en, ko } as const;

export type AvailableLocale = keyof typeof i18nResources;
export const availableLocales: AvailableLocale[] = ['en', 'ko'];
export const fallbackLocale: AvailableLocale = 'en';

export type I18nNamespace = keyof (typeof i18nResources)[typeof fallbackLocale];

/**
 * Every namespace the catalogs define, derived from the fallback locale so a
 * host's i18next `ns` option can never drift from the files actually shipped.
 */
// Read from `en` itself, not `i18nResources`: a host that imports only this
// list (and the English catalog) must not keep every other locale reachable.
export const i18nNamespaces = Object.keys(en) as I18nNamespace[];
