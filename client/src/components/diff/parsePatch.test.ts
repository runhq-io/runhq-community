import { describe, it, expect } from 'vitest';
import { parsePatch } from './parsePatch';

describe('parsePatch — index line', () => {
  it('captures git’s blob ids, which are the only content identity for a binary', () => {
    const [file] = parsePatch(
      [
        'diff --git a/logo.png b/logo.png',
        'index 1111111..2222222 100644',
        'Binary files a/logo.png and b/logo.png differ',
      ].join('\n'),
    );
    expect(file.isBinary).toBe(true);
    expect(file.index).toBe('1111111..2222222 100644');
  });

  it('captures a mode change from the shape git ACTUALLY emits', () => {
    // Verified against real git: a pure mode change has no index line and no
    // hunks — only these two lines. They are its entire content signal.
    const [file] = parsePatch(
      ['diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755'].join('\n'),
    );
    expect(file.modeChange).toBe('100644->100755');
    expect(file.index).toBeNull();
    expect(file.hunks).toHaveLength(0);
  });

  it('leaves modeChange null when the mode did not change', () => {
    const [file] = parsePatch(
      ['diff --git a/a.ts b/a.ts', '@@ -1,1 +1,1 @@', '-a', '+b'].join('\n'),
    );
    expect(file.modeChange).toBeNull();
  });

  it('does not carry one file’s mode change onto the next', () => {
    const files = parsePatch(
      [
        'diff --git a/run.sh b/run.sh',
        'old mode 100644',
        'new mode 100755',
        'diff --git a/a.ts b/a.ts',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
      ].join('\n'),
    );
    expect(files[0].modeChange).toBe('100644->100755');
    expect(files[1].modeChange).toBeNull();
  });

  it('is null when the producer emits no index line (GitHub’s PR files API)', () => {
    const [file] = parsePatch(
      ['diff --git a/a.ts b/a.ts', '@@ -1,1 +1,1 @@', '-a', '+b'].join('\n'),
    );
    expect(file.index).toBeNull();
  });
});

describe('parsePatch', () => {
  it('returns an empty array for an empty patch', () => {
    expect(parsePatch('')).toEqual([]);
    expect(parsePatch('   \n')).toEqual([]);
  });

  it('parses a single modified file with one hunk and assigns line numbers', () => {
    const patch = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1234567..89abcde 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,4 +1,4 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      ' const c = 4;',
      '',
    ].join('\n');

    const files = parsePatch(patch);
    expect(files).toHaveLength(1);
    const f = files[0];
    expect(f.oldPath).toBe('src/app.ts');
    expect(f.newPath).toBe('src/app.ts');
    expect(f.status).toBe('modified');
    expect(f.added).toBe(1);
    expect(f.deleted).toBe(1);
    expect(f.hunks).toHaveLength(1);

    const lines = f.hunks[0].lines;
    // context, del, add, context — with correct old/new numbering
    expect(lines.map((l) => [l.type, l.oldNo, l.newNo, l.content])).toEqual([
      ['context', 1, 1, 'const a = 1;'],
      ['del', 2, null, 'const b = 2;'],
      ['add', null, 2, 'const b = 3;'],
      ['context', 3, 3, 'const c = 4;'],
    ]);
  });

  it('parses a new (added) file', () => {
    const patch = [
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      'index 0000000..e69de29',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1,2 @@',
      '+hello',
      '+world',
    ].join('\n');

    const [f] = parsePatch(patch);
    expect(f.status).toBe('added');
    expect(f.newPath).toBe('new.txt');
    expect(f.added).toBe(2);
    expect(f.deleted).toBe(0);
    expect(f.hunks[0].lines.map((l) => [l.type, l.oldNo, l.newNo])).toEqual([
      ['add', null, 1],
      ['add', null, 2],
    ]);
  });

  it('parses a deleted file', () => {
    const patch = [
      'diff --git a/old.txt b/old.txt',
      'deleted file mode 100644',
      'index e69de29..0000000',
      '--- a/old.txt',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-gone one',
      '-gone two',
    ].join('\n');

    const [f] = parsePatch(patch);
    expect(f.status).toBe('deleted');
    expect(f.oldPath).toBe('old.txt');
    expect(f.deleted).toBe(2);
    expect(f.added).toBe(0);
    expect(f.hunks[0].lines.map((l) => [l.type, l.oldNo, l.newNo])).toEqual([
      ['del', 1, null],
      ['del', 2, null],
    ]);
  });

  it('parses a pure rename with no content changes (no hunks)', () => {
    const patch = [
      'diff --git a/a.txt b/b.txt',
      'similarity index 100%',
      'rename from a.txt',
      'rename to b.txt',
    ].join('\n');

    const [f] = parsePatch(patch);
    expect(f.status).toBe('renamed');
    expect(f.oldPath).toBe('a.txt');
    expect(f.newPath).toBe('b.txt');
    expect(f.hunks).toEqual([]);
    expect(f.added).toBe(0);
    expect(f.deleted).toBe(0);
  });

  it('parses a rename with edits', () => {
    const patch = [
      'diff --git a/a.txt b/b.txt',
      'similarity index 80%',
      'rename from a.txt',
      'rename to b.txt',
      'index 1234567..89abcde 100644',
      '--- a/a.txt',
      '+++ b/b.txt',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '+new',
    ].join('\n');

    const [f] = parsePatch(patch);
    expect(f.status).toBe('renamed');
    expect(f.oldPath).toBe('a.txt');
    expect(f.newPath).toBe('b.txt');
    expect(f.added).toBe(1);
    expect(f.deleted).toBe(1);
  });

  it('flags a binary file and produces no hunks', () => {
    const patch = [
      'diff --git a/img.png b/img.png',
      'new file mode 100644',
      'index 0000000..abc1234',
      'Binary files /dev/null and b/img.png differ',
    ].join('\n');

    const [f] = parsePatch(patch);
    expect(f.isBinary).toBe(true);
    expect(f.status).toBe('added');
    expect(f.newPath).toBe('img.png');
    expect(f.hunks).toEqual([]);
  });

  it('parses multiple hunks in one file with independent numbering', () => {
    const patch = [
      'diff --git a/f.ts b/f.ts',
      'index 111..222 100644',
      '--- a/f.ts',
      '+++ b/f.ts',
      '@@ -1,3 +1,3 @@',
      ' line1',
      '-line2',
      '+line2x',
      ' line3',
      '@@ -10,3 +10,4 @@',
      ' line10',
      ' line11',
      '+inserted',
      ' line12',
    ].join('\n');

    const [f] = parsePatch(patch);
    expect(f.hunks).toHaveLength(2);
    expect(f.added).toBe(2);
    expect(f.deleted).toBe(1);
    // second hunk starts numbering at 10
    const h2 = f.hunks[1].lines;
    expect(h2.map((l) => [l.type, l.oldNo, l.newNo])).toEqual([
      ['context', 10, 10],
      ['context', 11, 11],
      ['add', null, 12],
      ['context', 12, 13],
    ]);
  });

  it('parses multiple files in one patch', () => {
    const patch = [
      'diff --git a/one.ts b/one.ts',
      'index 1..2 100644',
      '--- a/one.ts',
      '+++ b/one.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/two.ts b/two.ts',
      'index 3..4 100644',
      '--- a/two.ts',
      '+++ b/two.ts',
      '@@ -1 +1 @@',
      '-c',
      '+d',
    ].join('\n');

    const files = parsePatch(patch);
    expect(files.map((f) => f.newPath)).toEqual(['one.ts', 'two.ts']);
    expect(files[0].hunks).toHaveLength(1);
    expect(files[1].hunks).toHaveLength(1);
  });

  it('supports the short hunk header form "@@ -a +c @@" (count omitted = 1)', () => {
    const patch = [
      'diff --git a/x b/x',
      'index 1..2 100644',
      '--- a/x',
      '+++ b/x',
      '@@ -5 +5 @@',
      '-old',
      '+new',
    ].join('\n');
    const [f] = parsePatch(patch);
    const lines = f.hunks[0].lines;
    expect(lines.map((l) => [l.type, l.oldNo, l.newNo])).toEqual([
      ['del', 5, null],
      ['add', null, 5],
    ]);
  });

  it('does not mistake diff-like body content for a new file boundary', () => {
    // A context/add line whose CONTENT starts with "diff --git" / "@@" / "+++"
    // must stay inside the current file's hunk (it has a leading prefix char).
    const patch = [
      'diff --git a/readme.md b/readme.md',
      'index 1..2 100644',
      '--- a/readme.md',
      '+++ b/readme.md',
      '@@ -1,3 +1,4 @@',
      ' Run this:',
      '+diff --git a/fake b/fake',
      '+@@ -1 +1 @@',
      ' end',
    ].join('\n');

    const files = parsePatch(patch);
    expect(files).toHaveLength(1); // NOT split into bogus extra files
    expect(files[0].added).toBe(2);
    const added = files[0].hunks[0].lines.filter((l) => l.type === 'add');
    expect(added.map((l) => l.content)).toEqual([
      'diff --git a/fake b/fake',
      '@@ -1 +1 @@',
    ]);
  });

  it('ignores the "\\ No newline at end of file" marker', () => {
    const patch = [
      'diff --git a/n.txt b/n.txt',
      'index 1..2 100644',
      '--- a/n.txt',
      '+++ b/n.txt',
      '@@ -1 +1 @@',
      '-old',
      '\\ No newline at end of file',
      '+new',
      '\\ No newline at end of file',
    ].join('\n');

    const [f] = parsePatch(patch);
    expect(f.added).toBe(1);
    expect(f.deleted).toBe(1);
    expect(f.hunks[0].lines.map((l) => l.type)).toEqual(['del', 'add']);
  });
});
