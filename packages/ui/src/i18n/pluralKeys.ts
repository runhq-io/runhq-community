/**
 * Which catalog keys a locale must carry, given the fallback locale's keys.
 *
 * Plain keys translate one-to-one. Plural keys do not: i18next picks
 * `key_<category>` by the CLDR plural rules of the *rendering* language, so
 * English needs `_one` + `_other` while Korean, which has a single plural
 * category, needs only `_other` — a Korean `_one` is never read. Comparing
 * key sets literally therefore fails Korean for being correct, and passes a
 * Polish catalog that copied English's two forms but lacks `_few`/`_many`.
 *
 * `_zero` is the exception: i18next reads it for `count === 0` in any
 * language, so when the fallback locale has one, every locale needs one.
 *
 * Pure (Intl only), so the catalog test in this package and the repo-root
 * `scripts/i18n-audit.ts` enforce the same rule.
 */

const PLURAL_KEY = /^(.+?)_(ordinal_)?(zero|one|two|few|many|other)$/;

/** CLDR plural categories a locale distinguishes, cardinal or ordinal. */
function pluralCategories(locale: string, type: Intl.PluralRuleType): string[] {
  return new Intl.PluralRules(locale, { type }).resolvedOptions().pluralCategories;
}

/** The keys `locale` must define to render every key the fallback locale defines. */
export function requiredLocaleKeys(fallbackKeys: Iterable<string>, locale: string): Set<string> {
  const required = new Set<string>();
  // stem + ('' | 'ordinal_') → whether the fallback locale defines `_zero` for it
  const pluralStems = new Map<string, boolean>();
  for (const key of fallbackKeys) {
    const match = PLURAL_KEY.exec(key);
    if (!match) {
      required.add(key);
      continue;
    }
    const stem = `${match[1]}_${match[2] ?? ''}`;
    pluralStems.set(stem, (pluralStems.get(stem) ?? false) || match[3] === 'zero');
  }
  for (const [stem, hasZero] of pluralStems) {
    const categories = pluralCategories(locale, stem.endsWith('_ordinal_') ? 'ordinal' : 'cardinal');
    for (const category of categories) required.add(`${stem}${category}`);
    if (hasZero) required.add(`${stem}zero`);
  }
  return required;
}
