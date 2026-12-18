import { describe, it, expect } from 'vitest';
import { fuzzyScore, fuzzyFilter } from './fuzzyFilter';

const paths = [
  'client/src/components/reviewEditor/ReviewTabs.tsx',
  'client/src/components/diff/DiffView.tsx',
  'server/src/http/routes/repo.ts',
  'client/src/components/reviewEditor/reviewedFiles.ts',
  'README.md',
];
const rank = (query: string) => fuzzyFilter(paths, query, (p) => p).map((r) => r.item);

describe('fuzzyScore', () => {
  it('matches a contiguous substring', () => {
    expect(fuzzyScore('ReviewTabs.tsx', 'Tabs')).not.toBeNull();
  });

  it('matches a non-contiguous subsequence', () => {
    const hit = fuzzyScore('reviewEditor/ReviewTabs.tsx', 'revtabs')!;
    expect(hit).not.toBeNull();
    expect(hit.matched).toHaveLength(7);
  });

  it('rejects characters that are out of order', () => {
    expect(fuzzyScore('abc', 'cb')).toBeNull();
  });

  it('rejects a character that is absent', () => {
    expect(fuzzyScore('abc', 'abz')).toBeNull();
  });

  it('matches everything with score 0 for an empty query', () => {
    expect(fuzzyScore('anything', '')).toEqual({ score: 0, matched: [] });
  });

  it('is case-insensitive', () => {
    expect(fuzzyScore('ReviewTabs.tsx', 'REVIEWTABS')).not.toBeNull();
  });

  it('reports the matched indices in order for highlighting', () => {
    const hit = fuzzyScore('abcd', 'ad')!;
    expect(hit.matched).toEqual([0, 3]);
  });

  it('scores a basename match above a directory match', () => {
    const inName = fuzzyScore('src/x/repo.ts', 'repo')!;
    const inDir = fuzzyScore('repo/x/other.ts', 'repo')!;
    expect(inName.score).toBeGreaterThan(inDir.score);
  });

  it('scores contiguous characters above scattered ones', () => {
    const contiguous = fuzzyScore('abcd.ts', 'abc')!;
    const scattered = fuzzyScore('axbxc.ts', 'abc')!;
    expect(contiguous.score).toBeGreaterThan(scattered.score);
  });

  it('scores word-boundary characters above mid-word ones', () => {
    const boundary = fuzzyScore('review-tabs.ts', 'rt')!;
    const midWord = fuzzyScore('xrxtx.ts', 'rt')!;
    expect(boundary.score).toBeGreaterThan(midWord.score);
  });

  it('scores a camelCase hump as a word boundary', () => {
    const hump = fuzzyScore('reviewEditor.ts', 'rE')!;
    const flat = fuzzyScore('reviewedito.ts', 'rE')!;
    expect(hump.score).toBeGreaterThan(flat.score);
  });

  it('prefers the shorter of two otherwise equal candidates', () => {
    const short = fuzzyScore('repo.ts', 'repo')!;
    const long = fuzzyScore('repo.ts.backup.generated.ts', 'repo')!;
    expect(short.score).toBeGreaterThan(long.score);
  });
});

describe('fuzzyFilter', () => {
  it('drops non-matching items', () => {
    expect(rank('zzz')).toEqual([]);
  });

  it('returns every item for an empty query', () => {
    expect(rank('')).toHaveLength(paths.length);
  });

  it('keeps input order when scores tie', () => {
    // Empty query scores everything 0 — order must be the diff's own order.
    expect(rank('')).toEqual(paths);
  });

  it('ranks the file whose name matches first', () => {
    expect(rank('reviewtabs')[0]).toBe('client/src/components/reviewEditor/ReviewTabs.tsx');
  });

  it('finds a file from initials spanning directories', () => {
    expect(rank('diffview')[0]).toBe('client/src/components/diff/DiffView.tsx');
  });

  it('reads a key off the item rather than requiring strings', () => {
    const items = [{ path: 'a/b.ts' }, { path: 'c/d.ts' }];
    expect(fuzzyFilter(items, 'd.ts', (i) => i.path)[0].item).toEqual({ path: 'c/d.ts' });
  });
});
