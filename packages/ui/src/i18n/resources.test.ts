/**
 * Catalog parity: every locale must carry exactly the keys the fallback locale
 * defines, with the same interpolation placeholders. Without this guard a new
 * English string ships silently untranslated — i18next falls back to English
 * for the missing key, so nothing breaks, and nobody notices until a Korean
 * user reads "Queue jobs under CPU pressure". That is how 95 keys drifted
 * between May and September 2026.
 */
import { describe, it, expect } from 'vitest';
import { i18nResources, i18nNamespaces, availableLocales, fallbackLocale } from './resources';
import { requiredLocaleKeys } from './pluralKeys';

type Catalog = Record<string, unknown>;

/** `{ a: { b: 'x' } }` → `[['a.b', 'x']]`, so nested catalogs compare key by key. */
function flatten(catalog: Catalog, prefix = ''): Array<[string, string]> {
  return Object.entries(catalog).flatMap(([key, value]) =>
    value !== null && typeof value === 'object'
      ? flatten(value as Catalog, `${prefix}${key}.`)
      : [[`${prefix}${key}`, String(value)]],
  );
}

/** The `{{name}}` interpolation slots a string carries, order-insensitive. */
function placeholders(text: string): string[] {
  return [...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]).sort();
}

const otherLocales = availableLocales.filter((locale) => locale !== fallbackLocale);

describe('i18n catalog parity', () => {
  it('lists every namespace the fallback locale ships', () => {
    expect([...i18nNamespaces].sort()).toEqual(Object.keys(i18nResources[fallbackLocale]).sort());
  });

  it.each(otherLocales)('%s ships every namespace the fallback locale ships', (locale) => {
    expect(Object.keys(i18nResources[locale]).sort()).toEqual([...i18nNamespaces].sort());
  });

  for (const namespace of i18nNamespaces) {
    describe(namespace, () => {
      const base = new Map(flatten(i18nResources[fallbackLocale][namespace] as Catalog));

      it.each(otherLocales)('%s has exactly the fallback keys, plural forms per its own plural rules', (locale) => {
        const translated = new Map(flatten(i18nResources[locale][namespace] as Catalog));
        const required = requiredLocaleKeys(base.keys(), locale);
        const missing = [...required].filter((key) => !translated.has(key));
        const orphaned = [...translated.keys()].filter((key) => !required.has(key));
        expect({ missing, orphaned }).toEqual({ missing: [], orphaned: [] });
      });

      it.each(otherLocales)('%s keeps every interpolation placeholder', (locale) => {
        const translated = new Map(flatten(i18nResources[locale][namespace] as Catalog));
        const mismatched = [...base]
          .filter(([key, text]) => translated.has(key))
          .filter(([key, text]) => placeholders(text).join(',') !== placeholders(translated.get(key)!).join(','))
          .map(([key]) => key);
        expect(mismatched).toEqual([]);
      });

      it.each(availableLocales)('%s has no empty strings', (locale) => {
        const empty = flatten(i18nResources[locale][namespace] as Catalog)
          .filter(([, text]) => text.trim() === '')
          .map(([key]) => key);
        expect(empty).toEqual([]);
      });
    });
  }
});

/**
 * Every key path written more than once in a raw JSON source. `JSON.parse`
 * (and so every catalog import) keeps the LAST duplicate silently, which the
 * parity checks above cannot see: they compare the already-parsed objects.
 * That is how a new `connectingTo` ("{{name}}") lost to an older, unused one
 * ("{{host}}") further down the same file, and the connecting screen would
 * have read a raw "Connecting to {{host}}...".
 */
function duplicateKeys(source: string): string[] {
  const duplicates: string[] = [];
  // One frame per open container: its key path and, for objects, keys seen.
  const stack: Array<{ path: string; keys: Set<string> | null }> = [];
  let pendingKey: string | null = null;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"') {
      let end = i + 1;
      while (source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
      const text = JSON.parse(source.slice(i, end + 1)) as string;
      i = end + 1;
      while (/\s/.test(source[i] ?? '')) i++;
      const frame = stack[stack.length - 1];
      if (source[i] === ':' && frame?.keys) {
        const path = frame.path ? `${frame.path}.${text}` : text;
        if (frame.keys.has(text)) duplicates.push(path);
        frame.keys.add(text);
        pendingKey = path;
        i++;
      }
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push({ path: pendingKey ?? stack[stack.length - 1]?.path ?? '', keys: ch === '{' ? new Set() : null });
      pendingKey = null;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    }
    i++;
  }
  return duplicates;
}

describe('i18n catalog sources', () => {
  const sources = import.meta.glob('./locales/*/*.json', { query: '?raw', import: 'default', eager: true }) as Record<
    string,
    string
  >;

  it('finds every catalog source', () => {
    expect(Object.keys(sources)).toHaveLength(availableLocales.length * i18nNamespaces.length);
  });

  it.each(Object.keys(sources))('%s defines each key once', (file) => {
    expect(duplicateKeys(sources[file])).toEqual([]);
  });

  it('the duplicate-key scan sees nested and top-level repeats', () => {
    expect(duplicateKeys('{"a":"x","b":{"c":1,"c":2},"a":"y","d":[{"e":1}],"f":"{\\"a\\":1}"}')).toEqual(['b.c', 'a']);
  });
});
