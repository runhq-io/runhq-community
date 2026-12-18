/**
 * Design tokens — a theme's colours by ROLE, for surfaces that have no
 * Tailwind (the React Native app).
 *
 * The web never names a role: it is written in palette steps (`bg-slate-900`
 * is the page, `text-slate-400` muted text, `bg-blue-300 text-slate-950` the
 * primary button) and a theme re-points the steps (./themes.ts). A native
 * screen can't write `bg-slate-800/50`, so this module reads the SAME steps the
 * web's conventions use and hands them over by role. Every value comes from a
 * `ThemePalette` — nothing here is a colour of its own — so a role looks the
 * same on the phone as the class it stands for looks on the web, in every
 * theme.
 */
import type { PaletteFamily } from './dark';
import type { Scale, ThemeId, ThemePalette } from './themes';

export interface ThemeColors {
  /** The page — `bg-slate-900`. */
  background: string;
  /** Bars and wells drawn darker than the page (top bar, tab strip) — `bg-slate-950`. */
  bar: string;
  /** A card on the page — `bg-slate-800/50` composited over the page. */
  card: string;
  /** Text on a card — `text-slate-100`. */
  cardForeground: string;
  /** Raised surfaces: menus, sheets, a pressed row — `bg-slate-800`. */
  raised: string;
  /** Headings and primary text — `text-slate-100`. */
  foreground: string;
  /** Body copy — `text-slate-300`. */
  text: string;
  /** Secondary text, labels — `text-slate-400`. */
  textMuted: string;
  /** Faint text, placeholders, idle icons — `text-slate-500`. */
  muted: string;
  /** Dividers and card edges — `border-slate-700`. */
  border: string;
  /** Inputs and controls' edges — `border-slate-600`. */
  borderStrong: string;
  /** The accent: primary buttons, links, selection — `bg-blue-300` / `text-blue-300`. */
  primary: string;
  /** Ink on the accent — `text-slate-950` (the primary button's label). */
  primaryForeground: string;
  /** A secondary control's fill — `bg-slate-700`. */
  secondary: string;
  /** Ink on a secondary control — `text-slate-100`. */
  secondaryForeground: string;
  /** Highlight (a hovered link, an info tint's text) — `text-blue-200`. */
  accent: string;
  /** Ink on the highlight — `text-slate-950`. */
  accentForeground: string;
  /** Good: on, granted, done — `text-emerald-400`. */
  success: string;
  /** Waiting: needs a reply, pending — `text-amber-400`. */
  warning: string;
  /** Bad: failed, destructive — `text-red-400`. */
  error: string;
  /** The theme's "white": warm off-white in Dark, the ink in a light theme. */
  white: string;
  /**
   * The selected row of the shell's panes and menus (on `raised`) —
   * `bg-slate-700/80` (shell/shellStyles.ts `activeRowClass`).
   */
  rowSelected: string;
  /** A pressed (hovered, on the web) row on `raised` — `hover:bg-slate-700/50`. */
  rowPressed: string;
  /** The edge the selected row carries on its left — `shadow-[inset_2px_0_0_rgb(var(--blue-300))]`. */
  rowSelectedEdge: string;
  /** A hairline inside a `raised` pane, between its groups — `border-slate-700/70`. */
  raisedDivider: string;
  /** Every notification count pill's fill — `bg-red-500` (shellStyles `COUNT_PILL_TONE`). */
  countPill: string;
  /** …and its ink — `text-slate-950`. */
  countPillForeground: string;
}

const hexChannels = (hex: string): [number, number, number] => {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.slice(0, 6);
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
};

const toHex = (channels: number[]): string =>
  `#${channels.map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('')}`;

/**
 * `color` at `opacity` composited over `base`, the way the browser draws
 * `bg-slate-800/50` on the page (sRGB, straight alpha). Opaque, so it can sit
 * under a hairline border without the border showing through.
 */
export function over(color: string, opacity: number, base: string): string {
  const fg = hexChannels(color);
  const bg = hexChannels(base);
  return toHex(fg.map((c, i) => c * opacity + bg[i]! * (1 - opacity)));
}

/** `color` (a `#rrggbb` token) at `opacity` as `#rrggbbaa` — a tint like `bg-blue-300/15`. */
export function withAlpha(color: string, opacity: number): string {
  const [r, g, b] = hexChannels(color);
  return toHex([r, g, b, Math.min(1, Math.max(0, opacity)) * 255]);
}

/** A theme's palette by role (see `ThemeColors` for the class each role stands for). */
export function themeColors(palette: ThemePalette): ThemeColors {
  const f = palette.families;
  const slate = f.slate;
  return {
    background: slate['900'],
    bar: slate['950'],
    card: over(slate['800'], 0.5, slate['900']),
    cardForeground: slate['100'],
    raised: slate['800'],
    foreground: slate['100'],
    text: slate['300'],
    textMuted: slate['400'],
    muted: slate['500'],
    border: slate['700'],
    borderStrong: slate['600'],
    primary: f.blue['300'],
    primaryForeground: slate['950'],
    secondary: slate['700'],
    secondaryForeground: slate['100'],
    accent: f.blue['200'],
    accentForeground: slate['950'],
    success: f.emerald['400'],
    warning: f.amber['400'],
    error: f.red['400'],
    white: palette.white,
    rowSelected: over(slate['700'], 0.8, slate['800']),
    rowPressed: over(slate['700'], 0.5, slate['800']),
    rowSelectedEdge: f.blue['300'],
    raisedDivider: over(slate['700'], 0.7, slate['800']),
    countPill: f.red['500'],
    countPillForeground: slate['950'],
  };
}

/** Everything a non-Tailwind surface draws a theme with. */
export interface ResolvedTheme {
  id: ThemeId;
  /** Light or dark: the status bar's ink, the keyboard's look. */
  scheme: ThemePalette['scheme'];
  colors: ThemeColors;
  /** Every family by step, for the places the web names a step outright (`text-violet-400`). */
  palette: Record<PaletteFamily, Scale>;
}

export function resolveThemes(palettes: Record<ThemeId, ThemePalette>): Record<ThemeId, ResolvedTheme> {
  return Object.fromEntries(
    (Object.keys(palettes) as ThemeId[]).map((id) => {
      const palette = palettes[id];
      return [id, { id, scheme: palette.scheme, colors: themeColors(palette), palette: palette.families }];
    }),
  ) as Record<ThemeId, ResolvedTheme>;
}
