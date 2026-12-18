import { describe, it, expect } from 'vitest';
import { languageIdForFilename, parserForFilename } from './languageForFilename';

describe('languageIdForFilename', () => {
  it('maps the javascript/typescript family to javascript', () => {
    for (const f of ['a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'a.ts', 'a.tsx', 'a.mts', 'a.cts']) {
      expect(languageIdForFilename(f)).toBe('javascript');
    }
  });

  it('maps common config and markup extensions', () => {
    expect(languageIdForFilename('package.json')).toBe('json');
    expect(languageIdForFilename('styles.css')).toBe('css');
    expect(languageIdForFilename('styles.scss')).toBe('css');
    expect(languageIdForFilename('index.html')).toBe('html');
    expect(languageIdForFilename('README.md')).toBe('markdown');
    expect(languageIdForFilename('main.py')).toBe('python');
    expect(languageIdForFilename('config.yml')).toBe('yaml');
    expect(languageIdForFilename('config.yaml')).toBe('yaml');
    expect(languageIdForFilename('config.toml')).toBe('properties');
    expect(languageIdForFilename('settings.ini')).toBe('properties');
    expect(languageIdForFilename('nginx.conf')).toBe('properties');
    expect(languageIdForFilename('lib.rs')).toBe('rust');
    expect(languageIdForFilename('query.sql')).toBe('sql');
    expect(languageIdForFilename('feed.xml')).toBe('xml');
    expect(languageIdForFilename('icon.svg')).toBe('xml');
    expect(languageIdForFilename('index.php')).toBe('php');
    expect(languageIdForFilename('main.cpp')).toBe('cpp');
    expect(languageIdForFilename('header.h')).toBe('cpp');
    expect(languageIdForFilename('App.java')).toBe('java');
  });

  it('treats dotenv files (including variants) as properties (KEY=value + # comments)', () => {
    expect(languageIdForFilename('.env')).toBe('properties');
    expect(languageIdForFilename('.env.testing')).toBe('properties');
    expect(languageIdForFilename('.env.staging')).toBe('properties');
  });

  it('is case-insensitive and ignores directory portions', () => {
    expect(languageIdForFilename('SRC/Components/Foo.TSX')).toBe('javascript');
    expect(languageIdForFilename('C:\\proj\\Main.PY')).toBe('python');
  });

  it('returns null for unknown extensions and empty input', () => {
    expect(languageIdForFilename('archive.zip')).toBeNull();
    expect(languageIdForFilename('binary')).toBeNull();
    expect(languageIdForFilename('.gitignore')).toBeNull();
    expect(languageIdForFilename('')).toBeNull();
    expect(languageIdForFilename(null)).toBeNull();
    expect(languageIdForFilename(undefined)).toBeNull();
  });
});

describe('parserForFilename', () => {
  it('resolves a standalone parser for LanguageSupport-backed languages', () => {
    const parser = parserForFilename('src/app.tsx');
    expect(parser).not.toBeNull();
    // Usable outside an editor: static parsing for diff highlighting.
    expect(() => parser!.parse('const x = 1;')).not.toThrow();
  });

  it('resolves a parser for StreamLanguage-backed languages (.env → properties)', () => {
    const parser = parserForFilename('.env');
    expect(parser).not.toBeNull();
    expect(() => parser!.parse('KEY=value')).not.toThrow();
  });

  it('returns null when there is no grammar for the file', () => {
    expect(parserForFilename('LICENSE')).toBeNull();
    expect(parserForFilename(null)).toBeNull();
  });
});
