/**
 * Design tokens — the app's themes: Dark (the default), Daylight and Sand
 * (light). From the reference design's three palettes.
 *
 * The app is written once, in dark-theme terms: `bg-slate-900` is the page,
 * `bg-slate-800` a card, `text-slate-100` a heading, `blue-300` the accent.
 * A theme is a value for every step of every colour family, set as CSS
 * variables by its class on <html> (client/tailwind.config.js), so no class
 * name in the app knows which theme is on.
 *
 * A light theme MIRRORS the scales: step 900 (the page) is the lightest
 * surface, step 100 (a heading) the darkest ink, and so on, so every pairing
 * the app was written with keeps its contrast, just inverted.
 *   - Greys are the reference's own surfaces and inks, step by step.
 *   - Every other family is derived (./oklch.ts): each step takes the
 *     lightness Tailwind gives the MIRRORED step of the family it stands in
 *     for, the hue of the reference's colour for that role, and at most its
 *     chroma — so the accent and statuses match the reference where it names
 *     them and stay in proportion everywhere else.
 */
import { dark, darkWhite, type PaletteFamily } from './dark';
import { hexToOklch, oklchToHex } from './oklch';

export const THEME_IDS = ['dark', 'daylight', 'sand'] as const;
export type ThemeId = (typeof THEME_IDS)[number];
export const DEFAULT_THEME: ThemeId = 'dark';

/**
 * Where a surface keeps the person's choice: the web's browser storage (its
 * index.html boot script reads it before first paint) and the app's device
 * storage. The app also writes it into the web pages it hosts, so a page in
 * the app's web view draws the app's theme.
 */
export const THEME_STORAGE_KEY = 'runhq.theme';

export const STEPS = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'] as const;
export type Step = (typeof STEPS)[number];
export type Scale = Record<Step, string>;

/** 50 ↔ 950, 100 ↔ 900, … 500 stays. */
const mirrorStep = (step: Step): Step => STEPS[STEPS.length - 1 - STEPS.indexOf(step)]!;

/** A role's colour in the reference: its hue, and the most chroma the scale may take. */
interface Tint {
  /** The Tailwind family whose lightness curve the scale follows. */
  stock: string;
  hue: number;
  chroma: number;
}

const fromAnchor = (stock: string, hex: string): Tint => {
  const { h, c } = hexToOklch(hex);
  return { stock, hue: h, chroma: c };
};

interface LightThemeSpec {
  grey: Scale;
  /** "White" in a light theme: the ink that sits on an accent, and headings. */
  white: string;
  tints: Record<PaletteFamily, Tint>;
}

const roles = (r: { accent: Tint; good: Tint; warn: Tint; bad: Tint; lilac: Tint; lagoon: Tint; apricot: Tint }): Record<PaletteFamily, Tint> => ({
  slate: r.accent, // unused: greys are given, not derived
  blue: r.accent,
  sky: r.accent,
  indigo: r.accent,
  emerald: r.good,
  green: r.good,
  lime: r.good,
  amber: r.warn,
  yellow: r.warn,
  rose: r.bad,
  red: r.bad,
  pink: r.bad,
  violet: r.lilac,
  purple: r.lilac,
  fuchsia: r.lilac,
  teal: r.lagoon,
  cyan: r.lagoon,
  orange: r.apricot,
});

const LIGHT: Record<Exclude<ThemeId, 'dark'>, LightThemeSpec> = {
  /** Cool white, slate ink, a clear blue accent. */
  daylight: {
    grey: {
      50: '#0b1120',
      100: '#0f172a',
      200: '#1e293b',
      300: '#334155',
      400: '#64748b',
      500: '#94a3b8',
      600: '#cdd5e3',
      700: '#e1e6f0',
      800: '#ffffff',
      900: '#f4f6fb',
      950: '#e9edf5',
    },
    white: '#0f172a',
    tints: roles({
      accent: fromAnchor('blue', '#4058e0'),
      good: fromAnchor('emerald', '#0f7a55'),
      warn: fromAnchor('amber', '#93590a'),
      bad: fromAnchor('red', '#b8352b'),
      lilac: { stock: 'violet', hue: 300, chroma: 0.16 },
      lagoon: { stock: 'teal', hue: 200, chroma: 0.11 },
      apricot: { stock: 'orange', hue: 50, chroma: 0.15 },
    }),
  },
  /** Warm paper, brown ink, a clay accent. */
  sand: {
    grey: {
      50: '#2a211b',
      100: '#3a2f27',
      200: '#43372e',
      300: '#54473c',
      400: '#7f7064',
      500: '#a8998b',
      600: '#d4c7b4',
      700: '#e3d9ca',
      800: '#faf6ef',
      900: '#f2ece3',
      950: '#ebe3d7',
    },
    white: '#3a2f27',
    tints: roles({
      accent: fromAnchor('orange', '#a65d37'),
      good: fromAnchor('green', '#4f6c38'),
      warn: fromAnchor('amber', '#80590d'),
      bad: fromAnchor('red', '#a13d2d'),
      lilac: { stock: 'violet', hue: 320, chroma: 0.09 },
      lagoon: { stock: 'teal', hue: 195, chroma: 0.06 },
      apricot: { stock: 'orange', hue: 60, chroma: 0.11 },
    }),
  },
};

export interface ThemePalette {
  scheme: 'dark' | 'light';
  families: Record<PaletteFamily, Scale>;
  white: string;
}

/**
 * Every theme's palette. `stock` is Tailwind's own colours (the config passes
 * `tailwindcss/colors`), which the light themes take their lightness from.
 */
export function themePalettes(stock: Record<string, Record<string, string>>): Record<ThemeId, ThemePalette> {
  const light = (spec: LightThemeSpec): ThemePalette => {
    const families = {} as Record<PaletteFamily, Scale>;
    for (const family of Object.keys(dark) as PaletteFamily[]) {
      if (family === 'slate') {
        families.slate = spec.grey;
        continue;
      }
      const tint = spec.tints[family];
      const source = stock[tint.stock]!;
      families[family] = Object.fromEntries(
        STEPS.map((step) => {
          const { l, c } = hexToOklch(source[mirrorStep(step)]!);
          return [step, oklchToHex({ l, c: Math.min(c, tint.chroma), h: tint.hue })];
        }),
      ) as Scale;
    }
    return { scheme: 'light', families, white: spec.white };
  };
  return {
    dark: { scheme: 'dark', families: dark as unknown as Record<PaletteFamily, Scale>, white: darkWhite },
    daylight: light(LIGHT.daylight),
    sand: light(LIGHT.sand),
  };
}

/** Whether a theme is light or dark — what {@link themePalettes} gives it, without building the palettes. */
export function themeScheme(theme: ThemeId): ThemePalette['scheme'] {
  return Object.prototype.hasOwnProperty.call(LIGHT, theme) ? 'light' : 'dark';
}

export const isThemeId = (value: unknown): value is ThemeId =>
  typeof value === 'string' && (THEME_IDS as readonly string[]).includes(value);
