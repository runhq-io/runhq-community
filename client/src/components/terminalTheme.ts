/**
 * The terminal's colours, taken from the app's palette.
 *
 * xterm paints onto a canvas, so it cannot inherit Tailwind classes: it needs
 * concrete colours. They are read from the same CSS variables every class
 * reads (`--slate-900` …, set by the theme class on <html>, see
 * client/tailwind.config.js), so the terminal is one more surface of the page
 * rather than a black box dropped into it, and it changes with the theme.
 *
 * The terminal FOLLOWS the theme — light in Daylight and Sand — rather than
 * staying dark. Every theme MIRRORS its scales (step 900 is the page in all
 * three, step 200 the body ink), so a mapping written once in dark-theme
 * terms keeps its contrast in a light theme too, the same way the app's
 * classes do. The one thing that cannot follow is a program that paints in
 * literal 24-bit colours tuned for a dark background; `minimumContrastRatio`
 * (the WCAG AA ratio, VS Code's default) has xterm lift any such glyph that
 * would otherwise vanish against its cell.
 *
 * The ANSI colours come from the palette's families, one role each — clay for
 * red, sage for green, ochre for yellow, the accent for blue, lilac for
 * magenta, lagoon for cyan — at step 400 (bright: 300), the steps the app
 * uses for coloured text on the page.
 */
import type { ITheme } from '@xterm/xterm';
import type { ISearchDecorationOptions } from '@xterm/addon-search';

type TerminalSearchDecorations = ISearchDecorationOptions;

/** Reads one palette variable — `--slate-900` → its "r g b" channels. */
export type PaletteReader = (name: string) => string;

/** The palette as the element sees it (a scoped theme class wins over <html>'s). */
export function paletteOf(el: Element): PaletteReader {
  const style = getComputedStyle(el);
  return (name) => style.getPropertyValue(name);
}

const channel = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

/**
 * `#rrggbb` (or `#rrggbbaa` with `alpha`) for a palette step. The variables
 * hold space-separated channels ("30 32 36") so Tailwind can add an alpha to
 * them; xterm wants hex. Undefined where the variable is not set (a document
 * without the app's stylesheet), which leaves that colour to xterm's default
 * rather than inventing one.
 */
export function paletteHex(read: PaletteReader, family: string, step: string, alpha?: number): string | undefined {
  const raw = read(`--${family}-${step}`).trim();
  if (!raw) return undefined;
  const parts = raw.split(/[\s,]+/).map(Number);
  if (parts.length !== 3 || parts.some((p) => !Number.isFinite(p))) return undefined;
  const [r, g, b] = parts as [number, number, number];
  const hex = `#${channel(r)}${channel(g)}${channel(b)}`;
  return alpha === undefined ? hex : `${hex}${channel(alpha * 255)}`;
}

/** WCAG AA for body text — see the module comment. */
export const TERMINAL_MINIMUM_CONTRAST_RATIO = 4.5;

/** The xterm theme for the palette `read` sees. */
export function terminalThemeFrom(read: PaletteReader): ITheme {
  const c = (family: string, step: string, alpha?: number) => paletteHex(read, family, step, alpha);
  const theme: ITheme = {
    // The pane's own page colour: no box, no border between the bar and the shell.
    background: c('slate', '900'),
    foreground: c('slate', '200'),
    cursor: c('slate', '200'),
    cursorAccent: c('slate', '900'),
    // The accent, washed — how a selection reads anywhere else in the app.
    selectionBackground: c('blue', '300', 0.3),
    selectionInactiveBackground: c('slate', '600', 0.5),
    black: c('slate', '700'),
    red: c('red', '400'),
    green: c('green', '400'),
    yellow: c('amber', '400'),
    blue: c('blue', '400'),
    magenta: c('purple', '400'),
    cyan: c('cyan', '400'),
    white: c('slate', '300'),
    brightBlack: c('slate', '500'),
    brightRed: c('red', '300'),
    brightGreen: c('green', '300'),
    brightYellow: c('amber', '300'),
    brightBlue: c('blue', '300'),
    brightMagenta: c('purple', '300'),
    brightCyan: c('cyan', '300'),
    brightWhite: c('slate', '100'),
  };
  return withoutUnset(theme);
}

/** Drops the colours the palette did not supply, so xterm keeps its own for those. */
function withoutUnset<T extends object>(colours: T): T {
  return Object.fromEntries(Object.entries(colours).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Find-in-terminal match colours, from the warn family. The search addon
 * paints them as cell BACKGROUNDS under the glyph (and requires `#rrggbb`), so
 * they are opaque: a deep ochre for every match and a stronger one for the
 * match the search is on — deep enough that the terminal's body ink stays
 * readable on both, in every theme, and distinct from the accent selection
 * the active match also carries.
 */
export function terminalSearchDecorationsFrom(read: PaletteReader): TerminalSearchDecorations | undefined {
  const c = (step: string) => paletteHex(read, 'amber', step);
  const decorations = {
    matchBackground: c('900'),
    matchBorder: c('700'),
    matchOverviewRuler: c('700'),
    activeMatchBackground: c('800'),
    activeMatchBorder: c('400'),
    activeMatchColorOverviewRuler: c('400'),
  };
  // The addon requires every colour; without the palette, xterm's own
  // highlighting (the selection) is the fallback.
  return Object.values(decorations).every((v) => v !== undefined) ? (decorations as TerminalSearchDecorations) : undefined;
}
