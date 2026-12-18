/**
 * highlightDiff — static syntax highlighting for diff lines, matching the
 * Files tab's CodeMirror editor exactly.
 *
 * The editor colors tokens with `codeHighlightStyle`; that style's public
 * `specs` (tag → color) are reused here to build a Highlighter that emits the
 * *colors themselves* instead of CSS classes, so static rendering needs no
 * stylesheet mounting and the two surfaces can never drift apart.
 *
 * Each side of the diff is reconstructed into a document (old = context +
 * deletions, new = context + additions) and parsed ONCE per side, so
 * multi-line constructs (block comments, template strings) highlight
 * correctly across lines — per-line parsing would break them.
 */
import { highlightCode, tagHighlighter, type Highlighter, type Tag } from '@lezer/highlight';
import type { Parser } from '@lezer/common';
import { codeHighlightStyle } from '../codeEditor/highlightStyle';
import { parserForFilename } from '../codeEditor/languageForFilename';
import type { DiffFile, DiffLine } from './parsePatch';

/** A run of characters within one line sharing one token color. */
export interface CodeSpan {
  text: string;
  /** A palette colour (a CSS colour value), or null for unstyled text. */
  color: string | null;
}

// Build the color-emitting highlighter from the editor's own style specs.
// `class` carries the colour value; highlightCode hands it back per token.
const colorHighlighter: Highlighter = tagHighlighter(
  codeHighlightStyle.specs
    .filter((spec): spec is typeof spec & { color: string } => typeof (spec as { color?: unknown }).color === 'string')
    .flatMap((spec) => {
      const tags: readonly Tag[] = Array.isArray(spec.tag) ? spec.tag : [spec.tag as Tag];
      return tags.map((tag) => ({ tag, class: spec.color }));
    }),
);

/** Parse `lines` as one document and return per-line colored spans. */
function highlightLines(lines: string[], parser: Parser): CodeSpan[][] {
  const doc = lines.join('\n');
  const out: CodeSpan[][] = [[]];
  try {
    highlightCode(
      doc,
      parser.parse(doc),
      colorHighlighter,
      (text, classes) => {
        // `classes` is space-joined colors for nested tags — the innermost
        // (most specific) tag style comes last, mirroring CSS precedence.
        out[out.length - 1].push({ text, color: classes ? classes.split(' ').pop()! : null });
      },
      () => out.push([]),
    );
  } catch {
    // A parser blowing up on partial/odd hunk content must never take the
    // diff down — the caller falls back to plain text for missing lines.
    return lines.map((text) => [{ text, color: null }]);
  }
  return out;
}

/**
 * Highlight a WHOLE source file — the review editor's file browser, where
 * there is no diff, just code at a revision.
 *
 * Shares the parser map and the colour highlighter with the diff path above, so
 * a file read on the Code tab and the same file seen in a diff are coloured
 * identically. Returns one span list per line, or null when the language is
 * unknown (the caller renders plain text).
 */
export function highlightSource(text: string, filename: string | null | undefined): CodeSpan[][] | null {
  const parser = parserForFilename(filename);
  if (!parser) return null;
  return highlightLines(text.split('\n'), parser);
}

/**
 * Highlight one parsed diff file. Returns a per-DiffLine span map, or null
 * when the file has no known language (caller renders plain text).
 * Deleted lines are colored from the old-side document, context and added
 * lines from the new side.
 */
export function highlightDiffFile(file: DiffFile): Map<DiffLine, CodeSpan[]> | null {
  if (file.isBinary) return null;
  const filename = file.status === 'deleted' ? file.oldPath : file.newPath;
  const parser = parserForFilename(filename);
  if (!parser) return null;

  const oldLines: string[] = [];
  const newLines: string[] = [];
  const oldRefs: DiffLine[] = [];
  const newRefs: DiffLine[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== 'add') { oldLines.push(line.content); oldRefs.push(line); }
      if (line.type !== 'del') { newLines.push(line.content); newRefs.push(line); }
    }
  }

  const spans = new Map<DiffLine, CodeSpan[]>();
  const newSide = highlightLines(newLines, parser);
  newRefs.forEach((line, i) => { if (newSide[i]?.length) spans.set(line, newSide[i]); });
  const oldSide = highlightLines(oldLines, parser);
  oldRefs.forEach((line, i) => {
    if (line.type === 'del' && oldSide[i]?.length) spans.set(line, oldSide[i]);
  });
  return spans;
}
