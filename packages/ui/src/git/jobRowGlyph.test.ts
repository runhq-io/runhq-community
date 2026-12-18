import { describe, expect, it } from 'vitest';
import { jobRowGlyphSource } from './jobRowGlyph';

describe('jobRowGlyphSource', () => {
  it('draws a deployed ticket over any PR verdict', () => {
    expect(jobRowGlyphSource('open', { status: 'deployed:prod' as never, deployed: true })).toBe('lifecycle');
  });
  it('draws the PR verdict over a ticket stage it outranks', () => {
    expect(jobRowGlyphSource('merged', { status: 'done', deployed: false })).toBe('pr');
    expect(jobRowGlyphSource('open', { status: 'in_progress', deployed: false })).toBe('pr');
  });
  it('lets a reopened ticket speak over a landed branch', () => {
    expect(jobRowGlyphSource('merged', { status: 'in_progress', deployed: false })).toBe('lifecycle');
  });
  it('falls back to the ticket, then to nothing', () => {
    expect(jobRowGlyphSource(null, { status: 'pending', deployed: false })).toBe('lifecycle');
    expect(jobRowGlyphSource(null, null)).toBeNull();
  });
});
