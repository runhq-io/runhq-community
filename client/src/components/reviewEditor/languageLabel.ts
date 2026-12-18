/**
 * languageLabel — the human name for a file's language, for the status bar.
 *
 * The editor's grammar map (`languageIdForFilename`) answers "which parser
 * highlights this?", which is not the same question. One grammar covers a
 * family: `javascript` colours .ts/.tsx/.jsx too, and `properties` colours
 * .env/.ini/.toml. Showing the grammar id would tell a reviewer their
 * TypeScript file is "javascript" and their TOML file is "properties".
 *
 * So the grammar stays the source of truth for *which* files we can highlight,
 * and this adds only the display concern on top: name the family member when
 * the extension identifies one, otherwise name the grammar.
 */
import { languageIdForFilename, type LanguageId } from '../codeEditor/languageForFilename';

/** Extensions whose display name differs from their grammar's name. */
const BY_EXTENSION: Record<string, string> = {
  ts: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  tsx: 'TypeScript JSX',
  jsx: 'JavaScript JSX',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  scss: 'SCSS',
  less: 'Less',
  vue: 'Vue',
  svelte: 'Svelte',
  toml: 'TOML',
  ini: 'INI',
  svg: 'SVG',
  mdx: 'MDX',
  h: 'C Header',
  c: 'C',
  hpp: 'C++ Header',
  hh: 'C++ Header',
  hxx: 'C++ Header',
};

const BY_GRAMMAR: Record<LanguageId, string> = {
  javascript: 'JavaScript',
  json: 'JSON',
  css: 'CSS',
  html: 'HTML',
  markdown: 'Markdown',
  python: 'Python',
  yaml: 'YAML',
  properties: 'Properties',
  rust: 'Rust',
  sql: 'SQL',
  xml: 'XML',
  php: 'PHP',
  cpp: 'C++',
  java: 'Java',
};

/** Human-readable language name for a path. Falls back to "Plain Text". */
export function languageLabel(path: string | null | undefined): string {
  if (!path) return 'Plain Text';
  const base = path.split(/[/\\]/).pop()!.toLowerCase();
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : '';
  const byExt = BY_EXTENSION[ext];
  if (byExt) return byExt;
  const grammar = languageIdForFilename(path);
  return grammar ? BY_GRAMMAR[grammar] : 'Plain Text';
}
