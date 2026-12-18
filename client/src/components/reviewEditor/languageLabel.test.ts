import { describe, it, expect } from 'vitest';
import { languageLabel } from './languageLabel';

describe('languageLabel', () => {
  it('names a TypeScript file TypeScript, not by its javascript grammar', () => {
    expect(languageLabel('src/billing/fees.ts')).toBe('TypeScript');
    expect(languageLabel('a.mts')).toBe('TypeScript');
    expect(languageLabel('a.tsx')).toBe('TypeScript JSX');
  });

  it('names JavaScript variants', () => {
    expect(languageLabel('a.js')).toBe('JavaScript');
    expect(languageLabel('a.mjs')).toBe('JavaScript');
    expect(languageLabel('a.jsx')).toBe('JavaScript JSX');
  });

  it('names families the properties grammar covers by their own name', () => {
    expect(languageLabel('pyproject.toml')).toBe('TOML');
    expect(languageLabel('setup.ini')).toBe('INI');
    expect(languageLabel('.env.production')).toBe('Properties');
  });

  it('names files whose grammar name is already right', () => {
    expect(languageLabel('a.py')).toBe('Python');
    expect(languageLabel('a.rs')).toBe('Rust');
    expect(languageLabel('a.json')).toBe('JSON');
    expect(languageLabel('README.md')).toBe('Markdown');
    expect(languageLabel('a.java')).toBe('Java');
    expect(languageLabel('a.cpp')).toBe('C++');
  });

  it('distinguishes C from C++ headers', () => {
    expect(languageLabel('a.c')).toBe('C');
    expect(languageLabel('a.h')).toBe('C Header');
    expect(languageLabel('a.hpp')).toBe('C++ Header');
  });

  it('falls back to Plain Text for unknown or missing paths', () => {
    expect(languageLabel('Dockerfile')).toBe('Plain Text');
    expect(languageLabel('a.zzz')).toBe('Plain Text');
    expect(languageLabel(null)).toBe('Plain Text');
    expect(languageLabel(undefined)).toBe('Plain Text');
    expect(languageLabel('')).toBe('Plain Text');
  });

  it('ignores the directory part and is case-insensitive', () => {
    expect(languageLabel('a/b/C/Fees.TS')).toBe('TypeScript');
  });
});
