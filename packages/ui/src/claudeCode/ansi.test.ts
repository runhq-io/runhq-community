import { describe, expect, it } from 'vitest';
import { ansi256, ansiPlainText, renderAnsi, PLAIN_ANSI_STYLE, type AnsiLine } from './ansi';

const texts = (lines: AnsiLine[]) => lines.map((spans) => spans.map((s) => s.text).join(''));

describe('renderAnsi', () => {
  it('styles SGR colours and drops the sequences', () => {
    // What `printf '\033[32mline %d\033[0m ok\n'` writes.
    const [line] = renderAnsi('\u001b[32mline 1\u001b[0m ok\n');
    expect(line).toEqual([
      { text: 'line 1', style: { ...PLAIN_ANSI_STYLE, fg: { kind: 'palette', index: 2 } } },
      { text: ' ok', style: PLAIN_ANSI_STYLE },
    ]);
  });

  it('reads bright, 256 and truecolour, foreground and background, ; or : separated', () => {
    const [line] = renderAnsi('\u001b[1;91ma\u001b[38;5;196mb\u001b[48:2:10:20:30mc\u001b[22;39;49md');
    expect(line.map((s) => [s.text, s.style.bold, s.style.fg, s.style.bg])).toEqual([
      ['a', true, { kind: 'palette', index: 9 }, null],
      ['b', true, ansi256(196), null],
      ['c', true, ansi256(196), { kind: 'rgb', r: 10, g: 20, b: 30 }],
      ['d', false, null, null],
    ]);
    expect(ansi256(196)).toEqual({ kind: 'rgb', r: 255, g: 0, b: 0 });
    expect(ansi256(244)).toEqual({ kind: 'rgb', r: 128, g: 128, b: 128 });
  });

  it('lets a carriage return redraw its line, as a progress bar does', () => {
    expect(texts(renderAnsi('Downloading 10%\rDownloading 55%\rDownloading 100%\ndone\n'))).toEqual(['Downloading 100%', 'done']);
    // A shorter redraw leaves the tail unless the line is erased.
    expect(texts(renderAnsi('abcdef\rxy\n'))).toEqual(['xycdef']);
    expect(texts(renderAnsi('abcdef\r\u001b[Kxy\n'))).toEqual(['xy']);
    expect(texts(renderAnsi('abcdef\r\u001b[2Kxy\n'))).toEqual(['xy']);
  });

  it('treats CRLF as one line break', () => {
    expect(texts(renderAnsi('one\r\ntwo\r\n'))).toEqual(['one', 'two']);
  });

  it('backs up with backspace and moves with CHA/CUF/CUB', () => {
    expect(texts(renderAnsi('ab|\b/\n'))).toEqual(['ab/']);
    expect(texts(renderAnsi('abc\u001b[1GX\u001b[2CY\u001b[3DZ\n'))).toEqual(['XZcY']);
  });

  it('expands tabs to the next stop', () => {
    expect(texts(renderAnsi('a\tb\n'))).toEqual(['a       b']);
  });

  it('drops OSC (keeping a hyperlink’s text), private modes and other controls', () => {
    const out = '\u001b]0;title\u0007\u001b]8;;https://x.test\u001b\\link\u001b]8;;\u001b\\ \u001b[?25lhidden\u001b[?25h\u001b(B\u0007end\n';
    expect(texts(renderAnsi(out))).toEqual(['link hiddenend']);
  });

  it('drops a truncated tail’s first fragment, which may start inside a sequence', () => {
    expect(texts(renderAnsi('2m partial\nline 2\n', { truncated: true }))).toEqual(['line 2']);
  });

  it('stops at a sequence cut off at the end', () => {
    expect(texts(renderAnsi('ok\u001b[3'))).toEqual(['ok']);
  });

  it('keeps blank lines and the last line without a newline', () => {
    expect(texts(renderAnsi('a\n\nb'))).toEqual(['a', '', 'b']);
    expect(renderAnsi('')).toEqual([[]]);
  });

  it('gives plain text for copying', () => {
    expect(ansiPlainText(renderAnsi('\u001b[31mred\u001b[0m   \nx\n'))).toBe('red\nx');
  });
});
