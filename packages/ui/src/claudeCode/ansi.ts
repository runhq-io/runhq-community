/**
 * Terminal output → styled lines, for showing what a background command
 * printed (Claude's `get_task_output`: the last 8 KiB, "escape sequences
 * included: render it as plain text").
 *
 * It is a small screen model, not a regex strip, because the output is what a
 * terminal would have drawn: a progress bar rewrites its line with `\r`, a
 * spinner backs up with `\b`, colours come and go with SGR. Interpreted:
 *
 *  - SGR (`ESC[…m`): bold, dim, italic, underline, inverse, strike; 16, 256
 *    and 24-bit colours, foreground and background, `;` or `:` separated.
 *  - Cursor moves within a line: `\r`, `\b`, `\t`, CHA (`ESC[nG`), CUF/CUB
 *    (`ESC[nC` / `ESC[nD`), and EL (`ESC[nK`) erasing.
 *  - Everything else — other CSI, OSC (titles, hyperlinks; the link text
 *    stays), charset selects, stray C0 controls — is dropped, never shown as
 *    `[32m` garbage.
 */

export type AnsiColor = { kind: 'palette'; index: number } | { kind: 'rgb'; r: number; g: number; b: number };

export interface AnsiStyle {
  fg: AnsiColor | null;
  bg: AnsiColor | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  strike: boolean;
}

export interface AnsiSpan {
  text: string;
  style: AnsiStyle;
}

/** One line of output: its runs of equally styled text, left to right. */
export type AnsiLine = AnsiSpan[];

export const PLAIN_ANSI_STYLE: AnsiStyle = Object.freeze({
  fg: null,
  bg: null,
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  inverse: false,
  strike: false,
}) as AnsiStyle;

const ESC = '\u001b';
const BEL = '\u0007';
const TAB_WIDTH = 8;

interface Cell {
  ch: string;
  style: AnsiStyle;
}

/** The xterm 256-colour palette entry `n` (16–255) as RGB; 0–15 stay palette colours. */
export function ansi256(n: number): AnsiColor {
  if (n < 16) return { kind: 'palette', index: n };
  if (n < 232) {
    const i = n - 16;
    const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return { kind: 'rgb', r: level(Math.floor(i / 36)), g: level(Math.floor(i / 6) % 6), b: level(i % 6) };
  }
  const v = 8 + (n - 232) * 10;
  return { kind: 'rgb', r: v, g: v, b: v };
}

/** Parameters of an SGR sequence, with `:` sub-parameters folded into the list the way `;` gives them. */
function sgrParams(raw: string): number[] {
  if (raw === '') return [0];
  return raw.split(/[;:]/).map((p) => (p === '' ? 0 : Number.parseInt(p, 10) || 0));
}

function applySgr(style: AnsiStyle, raw: string): AnsiStyle {
  const p = sgrParams(raw);
  let next = { ...style };
  for (let i = 0; i < p.length; i++) {
    const code = p[i];
    if (code === 0) next = { ...PLAIN_ANSI_STYLE };
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 9) next.strike = true;
    else if (code === 21 || code === 22) { next.bold = false; next.dim = false; }
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code === 29) next.strike = false;
    else if (code >= 30 && code <= 37) next.fg = { kind: 'palette', index: code - 30 };
    else if (code === 39) next.fg = null;
    else if (code >= 40 && code <= 47) next.bg = { kind: 'palette', index: code - 40 };
    else if (code === 49) next.bg = null;
    else if (code >= 90 && code <= 97) next.fg = { kind: 'palette', index: code - 90 + 8 };
    else if (code >= 100 && code <= 107) next.bg = { kind: 'palette', index: code - 100 + 8 };
    else if (code === 38 || code === 48) {
      let color: AnsiColor | null = null;
      if (p[i + 1] === 5 && i + 2 < p.length) {
        color = ansi256(Math.max(0, Math.min(255, p[i + 2])));
        i += 2;
      } else if (p[i + 1] === 2 && i + 4 < p.length) {
        const clamp = (v: number) => Math.max(0, Math.min(255, v));
        color = { kind: 'rgb', r: clamp(p[i + 2]), g: clamp(p[i + 3]), b: clamp(p[i + 4]) };
        i += 4;
      } else {
        break; // malformed: the rest of the sequence cannot be read reliably
      }
      if (code === 38) next.fg = color;
      else next.bg = color;
    }
  }
  return next;
}

function sameStyle(a: AnsiStyle, b: AnsiStyle): boolean {
  if (a === b) return true;
  return a.bold === b.bold && a.dim === b.dim && a.italic === b.italic && a.underline === b.underline
    && a.inverse === b.inverse && a.strike === b.strike && sameColor(a.fg, b.fg) && sameColor(a.bg, b.bg);
}

function sameColor(a: AnsiColor | null, b: AnsiColor | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === 'palette') return b.kind === 'palette' && a.index === b.index;
  return b.kind === 'rgb' && a.r === b.r && a.g === b.g && a.b === b.b;
}

export interface RenderAnsiOptions {
  /**
   * The text is the end of a longer output: its first line is a fragment cut
   * at an arbitrary byte (possibly inside an escape sequence) and is dropped.
   */
  truncated?: boolean;
}

/** Interpret terminal output as the lines a terminal would show. */
export function renderAnsi(output: string, options: RenderAnsiOptions = {}): AnsiLine[] {
  let text = output;
  if (options.truncated) {
    const firstNewline = text.indexOf('\n');
    text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
  }
  const lines: Cell[][] = [[]];
  let line = lines[0];
  let col = 0;
  let style: AnsiStyle = PLAIN_ANSI_STYLE;
  const blank = (): Cell => ({ ch: ' ', style: PLAIN_ANSI_STYLE });
  const put = (ch: string) => {
    while (line.length < col) line.push(blank());
    line[col] = { ch, style };
    col++;
  };

  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ESC) {
      const kind = chars[i + 1];
      if (kind === '[') {
        // CSI: parameter bytes 0x30–0x3F, intermediates 0x20–0x2F, final 0x40–0x7E.
        let j = i + 2;
        let params = '';
        while (j < chars.length && chars[j] >= '0' && chars[j] <= '?') params += chars[j++];
        while (j < chars.length && chars[j] >= ' ' && chars[j] <= '/') j++;
        const final = chars[j];
        if (final === undefined) break; // cut off mid-sequence
        i = j;
        const n = Number.parseInt(params, 10);
        const count = Number.isFinite(n) && n > 0 ? n : 1;
        if (final === 'm' && !/[<=>?]/.test(params)) style = applySgr(style, params);
        else if (final === 'G') col = count - 1;
        else if (final === 'C') col += count;
        else if (final === 'D') col = Math.max(0, col - count);
        else if (final === 'K') {
          const mode = Number.isFinite(n) ? n : 0;
          if (mode === 0) line.length = Math.min(line.length, col);
          else if (mode === 1) for (let k = 0; k <= col && k < line.length; k++) line[k] = blank();
          else if (mode === 2) line.length = 0;
        }
        continue;
      }
      if (kind === ']' || kind === 'P' || kind === '_' || kind === '^') {
        // OSC / DCS / APC / PM: a string ended by BEL or ST (ESC \).
        let j = i + 2;
        while (j < chars.length && chars[j] !== BEL && !(chars[j] === ESC && chars[j + 1] === '\\')) j++;
        i = chars[j] === ESC ? j + 1 : j;
        continue;
      }
      // Two- and three-character escapes (charset selects, keypad modes, …).
      i += kind === '(' || kind === ')' || kind === '*' || kind === '+' || kind === '#' || kind === '%' ? 2 : 1;
      continue;
    }
    if (ch === '\n') {
      line = [];
      lines.push(line);
      col = 0;
      continue;
    }
    if (ch === '\r') {
      col = 0;
      continue;
    }
    if (ch === '\b') {
      col = Math.max(0, col - 1);
      continue;
    }
    if (ch === '\t') {
      const stop = (Math.floor(col / TAB_WIDTH) + 1) * TAB_WIDTH;
      while (col < stop) put(' ');
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) continue;
    put(ch);
  }
  if (lines.length > 1 && lines[lines.length - 1].length === 0) lines.pop();

  return lines.map((cells) => {
    const spans: AnsiSpan[] = [];
    for (const cell of cells) {
      const last = spans[spans.length - 1];
      if (last && sameStyle(last.style, cell.style)) last.text += cell.ch;
      else spans.push({ text: cell.ch, style: cell.style });
    }
    return spans;
  });
}

/** The output as plain text, every sequence interpreted — for copying. */
export function ansiPlainText(lines: readonly AnsiLine[]): string {
  return lines.map((spans) => spans.map((s) => s.text).join('').trimEnd()).join('\n');
}
