// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadReviewed, setReviewed, storageKey, fileRevision, fileRevisions } from './reviewedFiles';
import { parsePatch } from '../diff/parsePatch';

/** A one-file patch whose single changed line is `content`. */
function fileWith(content: string, path = 'src/a.ts') {
  return parsePatch(
    [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      '@@ -1,2 +1,2 @@',
      ' keep',
      `+${content}`,
    ].join('\n'),
  )[0];
}

/** A binary file's diff. `index` present or absent, as different producers emit. */
function binaryFile(blobs: string | null, path = 'assets/rates.bin') {
  return parsePatch(
    [
      `diff --git a/${path} b/${path}`,
      ...(blobs ? [`index ${blobs} 100644`] : []),
      `Binary files a/${path} and b/${path} differ`,
    ].join('\n'),
  )[0];
}

const revs = (...pairs: [string, string][]) => new Map(pairs);

describe('fileRevision', () => {
  it('is stable for identical content', () => {
    expect(fileRevision(fileWith('const a = 1;'))).toBe(fileRevision(fileWith('const a = 1;')));
  });

  it('changes when a single character of the content changes', () => {
    expect(fileRevision(fileWith('const rate = 0.05;'))).not.toBe(
      fileRevision(fileWith('const rate = 0.5;')),
    );
  });

  it('changes when the file moves', () => {
    expect(fileRevision(fileWith('x', 'src/a.ts'))).not.toBe(fileRevision(fileWith('x', 'src/b.ts')));
  });

  it('changes when git’s blob ids change, even if the visible lines do not', () => {
    // A mode-only change (100644 → 100755) produces NO hunks. Without the index
    // line there would be nothing to tell it from "no change at all", and a
    // checkmark would survive it.
    const mk = (index: string) =>
      parsePatch(
        [
          'diff --git a/run.sh b/run.sh',
          `index ${index}`,
          '--- a/run.sh',
          '+++ b/run.sh',
        ].join('\n'),
      )[0];
    expect(fileRevision(mk('1111111..1111111 100644'))).not.toBe(
      fileRevision(mk('1111111..1111111 100755')),
    );
  });

  it('fingerprints a BINARY file from its blob ids', () => {
    expect(fileRevision(binaryFile('aaa..bbb'))).not.toBe(fileRevision(binaryFile('aaa..ccc')));
    expect(fileRevision(binaryFile('aaa..bbb'))).toBe(fileRevision(binaryFile('aaa..bbb')));
  });

  it('fingerprints a mode-only change, which has no index line and no hunks', () => {
    const mk = (newMode: string) =>
      parsePatch(
        ['diff --git a/run.sh b/run.sh', 'old mode 100644', `new mode ${newMode}`].join('\n'),
      )[0];
    expect(fileRevision(mk('100755'))).not.toBeNull();
    expect(fileRevision(mk('100755'))).not.toBe(fileRevision(mk('100644')));
  });

  it('returns NULL for a binary whose patch carries no content signal at all', () => {
    // GitHub's pull-request files API emits no index line. Two entirely
    // different versions of the file would hash identically, so refuse to
    // fingerprint it rather than fingerprint it wrongly.
    expect(fileRevision(binaryFile(null))).toBeNull();
  });

  it('produces a fixed-width hex fingerprint', () => {
    expect(fileRevision(fileWith('x'))).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('fileRevisions', () => {
  it('omits files whose content cannot be fingerprinted', () => {
    const files = [binaryFile(null), fileWith('x', 'a.ts')];
    expect([...fileRevisions(files).keys()]).toEqual(['a.ts']);
  });

  it('keys every file of a diff by its display path', () => {
    const files = parsePatch(
      [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,1 +1,1 @@',
        '+x',
        'diff --git a/b.ts b/b.ts',
        '--- a/b.ts',
        '+++ b/b.ts',
        '@@ -1,1 +1,1 @@',
        '+y',
      ].join('\n'),
    );
    expect([...fileRevisions(files).keys()]).toEqual(['a.ts', 'b.ts']);
  });
});

describe('reviewedFiles', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips sign-off when the content is unchanged', () => {
    const r = revs(['a.ts', 'rev1'], ['b.ts', 'rev2']);
    expect(setReviewed('pr:312', 'a.ts', 'rev1', true)).toBe(true);
    setReviewed('pr:312', 'b.ts', 'rev2', true);
    expect(loadReviewed('pr:312', r)).toEqual(new Set(['a.ts', 'b.ts']));
  });

  it('MERGES concurrent writes instead of clobbering them', () => {
    // Tab A ticks a.ts. Tab B, whose React state predates that, then ticks
    // b.ts. Writing whole sets lost A's tick; a per-path delta keeps both.
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    setReviewed('pr:312', 'b.ts', 'rev2', true);
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1'], ['b.ts', 'rev2']))).toEqual(
      new Set(['a.ts', 'b.ts']),
    );
  });

  it('does not RESURRECT a sign-off another tab removed', () => {
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    setReviewed('pr:312', 'b.ts', 'rev2', true);
    // Tab A unticks a.ts…
    setReviewed('pr:312', 'a.ts', 'rev1', false);
    // …and tab B, still holding a.ts as ticked in memory, writes b.ts again.
    setReviewed('pr:312', 'b.ts', 'rev2', true);
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1'], ['b.ts', 'rev2']))).toEqual(
      new Set(['b.ts']),
    );
  });

  it('never persists sign-off for content it cannot fingerprint, and SAYS so', () => {
    // Reporting success here would tell the reviewer their sign-off was durable
    // while the tick silently vanished on the next reload.
    expect(setReviewed('pr:312', 'rates.bin', null, true)).toBe(false);
    expect(localStorage.getItem(storageKey('pr:312'))).toBeNull();
  });

  it('a mode-only change CAN be signed off, because it is fingerprintable', () => {
    // Real git shape: two header lines, no index, no hunks.
    const [file] = parsePatch(
      ['diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755'].join('\n'),
    );
    const revision = fileRevision(file)!;
    expect(revision).not.toBeNull();
    expect(setReviewed('pr:312', 'run.sh', revision, true)).toBe(true);
    expect(loadReviewed('pr:312', new Map([['run.sh', revision]]))).toEqual(new Set(['run.sh']));
  });

  it('returns an empty set when nothing was ever stored', () => {
    expect(loadReviewed('pr:999', revs(['a.ts', 'rev1']))).toEqual(new Set());
  });

  it('DROPS sign-off for a file whose content moved', () => {
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    // A force-push rewrote this file.
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev-NEW']))).toEqual(new Set());
  });

  it('KEEPS sign-off for the files a later push did not touch', () => {
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    setReviewed('pr:312', 'b.ts', 'rev2', true);
    // Only b.ts was amended.
    const after = revs(['a.ts', 'rev1'], ['b.ts', 'rev-NEW']);
    expect(loadReviewed('pr:312', after)).toEqual(new Set(['a.ts']));
  });

  it('ignores stored files that are no longer in the diff', () => {
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    setReviewed('pr:312', 'gone.ts', 'rev2', true);
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1']))).toEqual(new Set(['a.ts']));
  });

  it('preserves sign-off for files outside the diff it was handed', () => {
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    setReviewed('pr:312', 'b.ts', 'rev2', true);
    // A later write that only knows about a.ts must not wipe b.ts.
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1'], ['b.ts', 'rev2']))).toEqual(
      new Set(['a.ts', 'b.ts']),
    );
  });

  it('un-marking a file removes just that file', () => {
    const r = revs(['a.ts', 'rev1'], ['b.ts', 'rev2']);
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    setReviewed('pr:312', 'b.ts', 'rev2', true);
    setReviewed('pr:312', 'a.ts', 'rev1', false);
    expect(loadReviewed('pr:312', r)).toEqual(new Set(['b.ts']));
  });

  it('keeps reviews of different diffs independent', () => {
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1']))).toEqual(new Set(['a.ts']));
    expect(loadReviewed('commit:xyz', revs(['a.ts', 'rev1']))).toEqual(new Set());
  });

  it('removes the record entirely when nothing is left signed off', () => {
    setReviewed('pr:312', 'a.ts', 'rev1', true);
    setReviewed('pr:312', 'a.ts', 'rev1', false);
    expect(localStorage.getItem(storageKey('pr:312'))).toBeNull();
  });

  it('ignores a corrupt stored value instead of throwing', () => {
    localStorage.setItem(storageKey('pr:312'), '{not json');
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1']))).toEqual(new Set());
  });

  it('ignores a stored value of the wrong shape', () => {
    localStorage.setItem(storageKey('pr:312'), JSON.stringify({ files: { 'a.ts': 7 } }));
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1']))).toEqual(new Set());
  });

  it('reports failure and does not throw when writing is refused', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    expect(setReviewed('pr:312', 'a.ts', 'rev1', true)).toBe(false);
  });

  it('returns an empty set and does not throw when reading is refused', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('SecurityError');
    });
    expect(loadReviewed('pr:312', revs(['a.ts', 'rev1']))).toEqual(new Set());
  });

  it('namespaces its key so it cannot collide with other client storage', () => {
    expect(storageKey('pr:312')).toBe('runhq:review-editor:v2:pr:312');
  });
});
