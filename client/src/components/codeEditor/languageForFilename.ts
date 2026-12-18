import type { Extension } from '@codemirror/state';
import type { Parser } from '@lezer/common';
import { Language, LanguageSupport, StreamLanguage } from '@codemirror/language';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { yaml } from '@codemirror/lang-yaml';
import { rust } from '@codemirror/lang-rust';
import { sql } from '@codemirror/lang-sql';
import { xml } from '@codemirror/lang-xml';
import { php } from '@codemirror/lang-php';
import { cpp } from '@codemirror/lang-cpp';
import { java } from '@codemirror/lang-java';

/**
 * The set of language ids we can syntax-highlight. Exported so callers (and
 * tests) can reason about coverage without importing CodeMirror internals.
 */
export type LanguageId =
  | 'javascript'
  | 'json'
  | 'css'
  | 'html'
  | 'markdown'
  | 'python'
  | 'yaml'
  | 'properties'
  | 'rust'
  | 'sql'
  | 'xml'
  | 'php'
  | 'cpp'
  | 'java';

/**
 * Resolve a filename to a stable language id (or null for plain text).
 *
 * This is the single source of truth for extension → language mapping. It is a
 * pure function so it can be unit-tested in isolation from CodeMirror.
 *
 * Detection prefers full-name matches (e.g. `Dockerfile`, `.env`) and falls
 * back to the trailing extension.
 */
export function languageIdForFilename(filename: string | null | undefined): LanguageId | null {
  if (!filename) return null;

  // Strip any directory portion (handles both / and \ separators) and lowercase.
  const base = filename.split(/[/\\]/).pop()!.toLowerCase();

  // Whole-name matches first — these files often have no conventional extension.
  switch (base) {
    case 'dockerfile':
    case 'makefile':
      return null; // no dedicated grammar bundled; keep as plain text
    case '.env':
    case '.env.local':
    case '.env.development':
    case '.env.production':
    case '.env.testing':
    case '.env.test':
    case '.npmrc':
    case '.editorconfig':
      // dotenv / ini-style: KEY=value with # comments. The `properties` grammar
      // (not YAML, which is key: value) is what actually colors these.
      return 'properties';
    case '.gitignore':
    case '.dockerignore':
    case '.gitattributes':
      return null;
  }

  // `.env.*` variants (e.g. `.env.staging`) not enumerated above.
  if (base.startsWith('.env')) return 'properties';

  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : '';

  switch (ext) {
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      return 'javascript';
    case 'json':
    case 'jsonc':
    case 'json5':
    case 'webmanifest':
      return 'json';
    case 'css':
    case 'scss':
    case 'less':
      return 'css';
    case 'html':
    case 'htm':
    case 'xhtml':
    case 'vue':
    case 'svelte':
      return 'html';
    case 'md':
    case 'markdown':
    case 'mdx':
      return 'markdown';
    case 'py':
    case 'pyi':
    case 'pyw':
      return 'python';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'toml':
    case 'ini':
    case 'conf':
    case 'cfg':
    case 'properties':
      return 'properties';
    case 'rs':
      return 'rust';
    case 'sql':
      return 'sql';
    case 'xml':
    case 'svg':
    case 'plist':
    case 'xsd':
      return 'xml';
    case 'php':
      return 'php';
    case 'c':
    case 'h':
    case 'cpp':
    case 'cc':
    case 'cxx':
    case 'hpp':
    case 'hh':
    case 'hxx':
      return 'cpp';
    case 'java':
      return 'java';
    default:
      return null;
  }
}

/**
 * Map a language id to its CodeMirror language extension. Kept separate from
 * {@link languageIdForFilename} so the pure id-mapping can be tested without
 * loading CodeMirror language packages.
 */
export function extensionForLanguageId(id: LanguageId | null): Extension | null {
  switch (id) {
    case 'javascript':
      // jsx + typescript cover the js/jsx/ts/tsx family in one grammar.
      return javascript({ jsx: true, typescript: true });
    case 'json':
      return json();
    case 'css':
      return css();
    case 'html':
      return html();
    case 'markdown':
      return markdown();
    case 'python':
      return python();
    case 'yaml':
      return yaml();
    case 'properties':
      return StreamLanguage.define(properties);
    case 'rust':
      return rust();
    case 'sql':
      return sql();
    case 'xml':
      return xml();
    case 'php':
      return php();
    case 'cpp':
      return cpp();
    case 'java':
      return java();
    default:
      return null;
  }
}

/** Convenience: resolve a filename directly to a CodeMirror language extension. */
export function languageForFilename(filename: string | null | undefined): Extension | null {
  return extensionForLanguageId(languageIdForFilename(filename));
}

/**
 * Resolve a filename to the bare Lezer parser for its language — for static
 * highlighting outside an editor (e.g. diff rendering). Same language map as
 * the editor, so both surfaces always agree on what a file is.
 */
export function parserForFilename(filename: string | null | undefined): Parser | null {
  const ext = extensionForLanguageId(languageIdForFilename(filename));
  if (ext instanceof LanguageSupport) return ext.language.parser;
  if (ext instanceof Language) return ext.parser; // StreamLanguage extends Language
  return null;
}
