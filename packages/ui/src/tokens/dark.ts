/**
 * Design tokens — Dark, the app's default theme (./themes.ts has all three).
 *
 * Near-black surfaces, warm off-white ink, one periwinkle accent — the
 * reference design's second dark ("I love the dark color it has"). The
 * status hues (good / waiting / bad) are unmistakably green, amber and red. Contrast is set for long reading: body text 14:1 on the
 * page, muted text 8.5:1, faint text 5.7:1.
 *
 * Tailwind's colour utilities for the families below read CSS variables
 * (client/tailwind.config.js), and the `theme-dark` class — set on <html>,
 * so dialogs and portals share it — re-points them at these scales. No class
 * name in the app changes.
 *
 * How the scales were made, so they can be extended rather than eyeballed:
 *   - Greys are the reference's own values by role: 950 bars, 900 page,
 *     700 border, 600 strong border, 400 muted text, 300 body, 100 headings.
 *     800 is set so a card drawn as `bg-slate-800/50` over the page lands on
 *     the reference's card colour (#1e2024), and used solid (menus, hovers)
 *     on its raised colour (#26292e).
 *   - The accent takes the reference's colour EXACTLY at step 300 (the step
 *     the app draws text and buttons with) — periwinkle #bcc6ff — and every
 *     other step keeps Tailwind's lightness for that step, with the reference
 *     colour's hue and at most its chroma. The families the reference has no
 *     colour for follow the same rule from a fixed hue: lilac (305°) 0.10,
 *     lagoon (200°) 0.08, apricot (55°) 0.11.
 *   - The status families (sage / ochre / clay) are the exception: a status
 *     colour has one job, to be told apart at a glance, so they keep
 *     Tailwind's lightness AND chroma at every step. The reference's pastels
 *     (sage #b0e6b8, ochre #f3d28a, clay #f6b4ab, all ~0.08 chroma) capped
 *     every step at that chroma, and a red badge read as pink or burgundy,
 *     an amber dot as cream. Sage and clay keep the reference's hues (149°,
 *     27° — warmer than Tailwind's pink-leaning 20° red); ochre is
 *     Tailwind's amber outright, whose hue walks toward orange as it darkens
 *     instead of going olive.
 */

const grey = {
  50: '#fdfbf8',
  100: '#f8f5f0',
  200: '#f1ede6',
  300: '#e6e1d8',
  400: '#b6afa4',
  500: '#948e84',
  600: '#4a4f59',
  700: '#3a3e46',
  800: '#282b30',
  900: '#131417',
  950: '#0e0f11',
} as const;

/** The accent: links, primary buttons, selection, focus. */
const periwinkle = {
  50: '#f2f5ff',
  100: '#e3e7fe',
  200: '#ced6ff',
  300: '#bcc6ff',
  400: '#959ed5',
  500: '#7a83b8',
  600: '#646c9f',
  700: '#545b8d',
  800: '#43497a',
  900: '#373d6c',
  950: '#202350',
} as const;

/** Good: on, granted, sent, paid. */
const sage = {
  50: '#f1fdf3',
  100: '#dffbe3',
  200: '#c1f6c9',
  300: '#91eea3',
  400: '#57dd79',
  500: '#28c55c',
  600: '#18a349',
  700: '#1b803b',
  800: '#1d6531',
  900: '#1b5329',
  950: '#0a2e13',
} as const;

/** Waiting: needs a reply, pending, not yet set up. */
const ochre = {
  50: '#fffbeb',
  100: '#fef3c7',
  200: '#fde68a',
  300: '#fcd34d',
  400: '#fbbf24',
  500: '#f59e0b',
  600: '#d97706',
  700: '#b45309',
  800: '#92400e',
  900: '#78350f',
  950: '#451a03',
} as const;

/** Bad: failed, refused, destructive. */
const clay = {
  50: '#fef2f1',
  100: '#fee2df',
  200: '#fecbc4',
  300: '#fca69c',
  400: '#f87267',
  500: '#ef453f',
  600: '#dc2627',
  700: '#b91c1e',
  800: '#991b1b',
  900: '#7f1d1b',
  950: '#450a09',
} as const;

/** Agents, AI and other "not a person" marks — what violet/purple/fuchsia drew. */
const lilac = {
  50: '#f7f2fe',
  100: '#f0e8fc',
  200: '#e4d4fa',
  300: '#d0b1f6',
  400: '#b091d4',
  500: '#9072b2',
  600: '#7d5f9e',
  700: '#6e518e',
  800: '#5d407c',
  900: '#4f326c',
  950: '#351850',
} as const;

/** A second cool hue for categories (teal/cyan) — quiet, never an action. */
const lagoon = {
  50: '#effdfd',
  100: '#c9fafd',
  200: '#a0f2f6',
  300: '#8ee0e4',
  400: '#77c9cd',
  500: '#5dafb3',
  600: '#3b8f93',
  700: '#197478',
  800: '#0d5d61',
  900: '#114d50',
  950: '#032f31',
} as const;

/** Orange, softened: an attention hue between ochre and clay. */
const apricot = {
  50: '#fff6ef',
  100: '#ffead9',
  200: '#ffd3b1',
  300: '#ffb683',
  400: '#e69d6a',
  500: '#d58d5a',
  600: '#c17b48',
  700: '#a35f2c',
  800: '#88470d',
  900: '#753500',
  950: '#401800',
} as const;

/**
 * Which Tailwind family draws from which scale. Families that mean the same
 * thing share one scale: blue, sky and indigo all become the one accent, so
 * the app stops carrying three near-identical blues.
 */
export const dark = {
  slate: grey,
  blue: periwinkle,
  sky: periwinkle,
  indigo: periwinkle,
  emerald: sage,
  green: sage,
  amber: ochre,
  yellow: ochre,
  rose: clay,
  red: clay,
  pink: clay,
  violet: lilac,
  purple: lilac,
  fuchsia: lilac,
  teal: lagoon,
  cyan: lagoon,
  orange: apricot,
  lime: sage,
} as const;

/** "White" in the dark theme: text and knobs in warm off-white, never pure white. */
export const darkWhite = '#f8f5f0';

/** The colour families every theme sets. */
export type PaletteFamily = keyof typeof dark;
