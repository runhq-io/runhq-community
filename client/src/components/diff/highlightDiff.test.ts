import { describe, it, expect } from 'vitest';
import { parsePatch } from './parsePatch';
import { highlightDiffFile } from './highlightDiff';

// The shared code token colours (codeEditor/highlightStyle.ts).
const VIOLET = 'rgb(var(--violet-300))'; // keyword
const SAGE = 'rgb(var(--emerald-300))'; // string
const STONE = 'rgb(var(--slate-500))'; // comment

const TS_PATCH = [
  'diff --git a/src/x.ts b/src/x.ts',
  'index 1..2 100644',
  '--- a/src/x.ts',
  '+++ b/src/x.ts',
  '@@ -1,4 +1,4 @@',
  ' /* multi',
  '    line comment */',
  "-const removed = 'old';",
  "+const added = 'new';",
  ' let kept = 1;',
].join('\n');

const flat = (spans: { text: string }[] | undefined) => (spans ?? []).map((s) => s.text).join('');
const colorOf = (spans: { text: string; color: string | null }[] | undefined, text: string) =>
  (spans ?? []).find((s) => s.text === text)?.color;

describe('highlightDiffFile', () => {
  it('colors tokens with the One Dark palette used by the Files editor', () => {
    const [file] = parsePatch(TS_PATCH);
    const spans = highlightDiffFile(file)!;
    expect(spans).not.toBeNull();
    const addLine = file.hunks[0].lines.find((l) => l.type === 'add')!;
    expect(colorOf(spans.get(addLine), 'const')).toBe(VIOLET);
    expect(colorOf(spans.get(addLine), "'new'")).toBe(SAGE);
  });

  it('highlights deleted lines from the old-side document', () => {
    const [file] = parsePatch(TS_PATCH);
    const spans = highlightDiffFile(file)!;
    const delLine = file.hunks[0].lines.find((l) => l.type === 'del')!;
    expect(colorOf(spans.get(delLine), 'const')).toBe(VIOLET);
    expect(colorOf(spans.get(delLine), "'old'")).toBe(SAGE);
  });

  it('spans reconstruct each line exactly (no characters lost)', () => {
    const [file] = parsePatch(TS_PATCH);
    const spans = highlightDiffFile(file)!;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        const s = spans.get(line);
        if (s) expect(flat(s)).toBe(line.content);
      }
    }
  });

  it('parses each side as one document so multi-line constructs highlight', () => {
    const [file] = parsePatch(TS_PATCH);
    const spans = highlightDiffFile(file)!;
    // The comment spans two context lines; the SECOND line only closes it —
    // per-line parsing would not color it as a comment.
    const second = file.hunks[0].lines[1];
    expect(second.content).toContain('line comment */');
    expect(colorOf(spans.get(second), '   line comment */')).toBe(STONE);
  });

  it('returns null for files with no known language', () => {
    const patch = TS_PATCH.replaceAll('src/x.ts', 'LICENSE');
    const [file] = parsePatch(patch);
    expect(highlightDiffFile(file)).toBeNull();
  });

  it('uses the old path for deleted files', () => {
    const patch = [
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-const x = 1;',
    ].join('\n');
    const [file] = parsePatch(patch);
    const spans = highlightDiffFile(file)!;
    const del = file.hunks[0].lines[0];
    expect(colorOf(spans.get(del), 'const')).toBe(VIOLET);
  });
});
