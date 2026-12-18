import { describe, it, expect } from 'vitest';
import { parsePatch } from '../diff/parsePatch';
import { splitHunkRows, splitFileRows, changeAnchors } from './splitRows';

/** Build a one-file patch from raw hunk body lines (each already prefixed). */
function patchOf(body: string[], header = '@@ -1,3 +1,3 @@'): string {
  return [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 111..222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    header,
    ...body,
  ].join('\n');
}

describe('splitHunkRows', () => {
  it('mirrors a context line onto both sides', () => {
    const [file] = parsePatch(patchOf([' const a = 1;']));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows).toHaveLength(1);
    expect(rows[0].left?.content).toBe('const a = 1;');
    expect(rows[0].right?.content).toBe('const a = 1;');
    expect(rows[0].paired).toBe(false);
  });

  it('pairs a 1:1 replacement into a single row', () => {
    const [file] = parsePatch(patchOf(['-const limit = 10;', '+const limit = 100;']));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows).toHaveLength(1);
    expect(rows[0].left?.content).toBe('const limit = 10;');
    expect(rows[0].right?.content).toBe('const limit = 100;');
    expect(rows[0].paired).toBe(true);
  });

  it('pads the short side when a run deletes more than it adds', () => {
    const [file] = parsePatch(patchOf(['-a', '-b', '-c', '+x']));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => [r.left?.content ?? null, r.right?.content ?? null])).toEqual([
      ['a', 'x'],
      ['b', null],
      ['c', null],
    ]);
    expect(rows.map((r) => r.paired)).toEqual([true, false, false]);
  });

  it('pads the short side when a run adds more than it deletes', () => {
    const [file] = parsePatch(patchOf(['-a', '+x', '+y']));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows.map((r) => [r.left?.content ?? null, r.right?.content ?? null])).toEqual([
      ['a', 'x'],
      [null, 'y'],
    ]);
  });

  it('treats additions with no deletions as right-only rows', () => {
    const [file] = parsePatch(patchOf([' keep', '+new1', '+new2', ' tail']));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows.map((r) => [r.left?.content ?? null, r.right?.content ?? null])).toEqual([
      ['keep', 'keep'],
      [null, 'new1'],
      [null, 'new2'],
      ['tail', 'tail'],
    ]);
  });

  it('flushes a pending run when a context line interrupts it', () => {
    const [file] = parsePatch(patchOf(['-a', ' mid', '+b']));
    const rows = splitHunkRows(file.hunks[0]);
    // The deletion must NOT pair with the addition on the other side of the
    // context line — they are separate edits.
    expect(rows.map((r) => [r.left?.content ?? null, r.right?.content ?? null])).toEqual([
      ['a', null],
      ['mid', 'mid'],
      [null, 'b'],
    ]);
    expect(rows.every((r) => !r.paired)).toBe(true);
  });

  it('flushes a trailing run at the end of the hunk', () => {
    const [file] = parsePatch(patchOf([' head', '-a', '+b']));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows).toHaveLength(2);
    expect(rows[1].paired).toBe(true);
  });

  it('carries the parsed line numbers through to both sides', () => {
    const [file] = parsePatch(patchOf([' a', '-b', '+B', ' c'], '@@ -10,3 +20,3 @@'));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows[0].left?.oldNo).toBe(10);
    expect(rows[0].right?.newNo).toBe(20);
    expect(rows[1].left?.oldNo).toBe(11);
    expect(rows[1].right?.newNo).toBe(21);
    expect(rows[2].left?.oldNo).toBe(12);
    expect(rows[2].right?.newNo).toBe(22);
  });

  it('returns no rows for an empty hunk', () => {
    expect(splitHunkRows({ header: '@@ -0,0 +0,0 @@', lines: [] })).toEqual([]);
  });

  it('preserves the identity of the parsed lines so highlight maps still resolve', () => {
    const [file] = parsePatch(patchOf(['-a', '+b']));
    const rows = splitHunkRows(file.hunks[0]);
    expect(rows[0].left).toBe(file.hunks[0].lines[0]);
    expect(rows[0].right).toBe(file.hunks[0].lines[1]);
  });
});

describe('splitFileRows', () => {
  it('keeps each hunk separate and carries its header', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@ first',
      '-a',
      '+A',
      '@@ -10,2 +10,2 @@ second',
      '-b',
      '+B',
    ].join('\n');
    const [file] = parsePatch(patch);
    const hunks = splitFileRows(file);
    expect(hunks).toHaveLength(2);
    expect(hunks[0].header).toContain('first');
    expect(hunks[1].header).toContain('second');
    expect(hunks[0].rows).toHaveLength(1);
    expect(hunks[1].rows).toHaveLength(1);
  });

  it('returns an empty list for a file with no hunks', () => {
    const [file] = parsePatch(
      ['diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ'].join('\n'),
    );
    expect(splitFileRows(file)).toEqual([]);
  });
});

describe('changeAnchors', () => {
  it('returns the flattened line offset of each hunk start', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' a',
      '-b',
      '+B',
      '@@ -20,2 +20,2 @@',
      '-c',
      '+C',
    ].join('\n');
    const [file] = parsePatch(patch);
    expect(changeAnchors(file)).toEqual([0, 3]);
  });

  it('is empty for a file with no hunks', () => {
    const [file] = parsePatch(
      ['diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ'].join('\n'),
    );
    expect(changeAnchors(file)).toEqual([]);
  });
});
