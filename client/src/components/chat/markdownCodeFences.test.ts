import { describe, expect, it } from 'vitest';
import { normalizeJsonCodeFences } from './markdownCodeFences';

describe('normalizeJsonCodeFences', () => {
  it('keeps valid JSON code fences unchanged', () => {
    const content = 'Text\n```json\n{"ok":true}\n```\nMore';
    expect(normalizeJsonCodeFences(content)).toBe(content);
  });

  it('moves JSON content off the opening fence line', () => {
    expect(normalizeJsonCodeFences('```json {"ok":true}\n```')).toBe('```json\n{"ok":true}\n```');
  });

  it('normalizes dash-prefixed legacy fences', () => {
    expect(normalizeJsonCodeFences('Intro\n- ```json {"title":"Daily post"}\n```')).toBe(
      'Intro\n```json\n{"title":"Daily post"}\n```',
    );
  });

  it('starts a fence on a new line when it was appended to prose', () => {
    expect(normalizeJsonCodeFences('Intro ```json {"ok":true}```')).toBe(
      'Intro \n```json\n{"ok":true}\n```',
    );
  });
});
