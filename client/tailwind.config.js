/** @type {import('tailwindcss').Config} */
import defaultColors from 'tailwindcss/colors';
import plugin from 'tailwindcss/plugin';
// The design tokens' own entry point, not the `@runhq/ui` barrel (which
// pulls in React components the config has no business loading).
import { dark, themePalettes, THEME_IDS } from '@runhq/ui/tokens';

/**
 * Themes. Every colour family the app's themes recolour
 * reads CSS variables (`--slate-900`, `--blue-600`, `--white` …) instead of a
 * fixed colour. `:root` sets them to Tailwind's own values; a theme class on
 * <html> (@runhq/ui/tokens → themes: `theme-dark`, `theme-daylight`,
 * `theme-sand`; index.html applies the saved one before first paint) re-points
 * them for the whole app — dialogs and portals included — without a class
 * name in the app changing.
 *
 * `text-xs` reads a variable the same way: 12px by default; 13px inside
 * `text-roomy` — the content screens people read all day (the CRM, the
 * dashboards), where it is the body size. Dense surfaces (sidebars, the
 * job's terminal and file tree) keep 12px.
 */
const STEPS = Object.keys(defaultColors.slate);
const AREA_FAMILIES = Object.keys(dark);
const rgbChannels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');
const scaleVars = (family, scale) =>
  Object.fromEntries(STEPS.map((step) => [`--${family}-${step}`, rgbChannels(scale[step])]));
const familiesVars = (palette) =>
  Object.assign({}, ...Object.entries(palette).map(([family, scale]) => scaleVars(family, scale)));
const scaleFromVars = (family) =>
  Object.fromEntries(STEPS.map((step) => [step, `rgb(var(--${family}-${step}) / <alpha-value>)`]));
const stockPalette = Object.fromEntries(AREA_FAMILIES.map((family) => [family, defaultColors[family]]));

/**
 * Stacking tables: `stack-table-{40,56,72}` on a table's wrapper. When the
 * wrapper is narrower than its columns need (the number, in rem), the table
 * stacks into one block per row, each cell showing its column's name
 * (`data-label`) above its value. The wrapper is the size container, so the
 * table follows the pane it sits in — a tool pane beside a sidebar and a
 * chat panel is narrow on the widest screen — not the window.
 *
 * Cell hooks while stacked: `data-stack="lead"` takes the row's first line
 * (its identity) — beside a `"start"` cell before it (a row's checkbox, a
 * generation's number), `--stack-start` wide (a utility on the wrapper sets it) —
 * `"end"` sits at the row's end (its actions), `"hide"` is dropped
 * (meaningful only as a column, like a row's chevron).
 */
const STACK_TABLE_WIDTHS = [40, 56, 72];
const stackTables = plugin(({ addComponents }) => {
  addComponents(Object.fromEntries(STACK_TABLE_WIDTHS.map((rem) => [`.stack-table-${rem}`, {
    containerType: 'inline-size',
    overflowX: 'auto',
    '--stack-start': '1.25rem',
    [`@container (max-width: ${rem}rem)`]: {
      '& thead': {
        position: 'absolute', width: '1px', height: '1px', padding: '0', margin: '-1px',
        overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', borderWidth: '0',
      },
      '& table, & tbody': { display: 'block', width: '100%' },
      '& tr': { '--stack-gap': '1.75rem', display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: '0.875rem var(--stack-gap)', padding: '1rem 1.25rem' },
      '& td': { display: 'block', minWidth: '0', padding: '0' },
      '& td[data-label]::before': {
        content: 'attr(data-label)', display: 'block', marginBottom: '0.375rem',
        fontSize: '11px', lineHeight: '1rem', fontWeight: '600', letterSpacing: '0.08em', textTransform: 'uppercase',
        color: 'rgb(var(--slate-400))',
      },
      '& td[data-stack="lead"]': { flexBasis: '100%', maxWidth: 'none' },
      '& td[data-stack="start"]': { width: 'var(--stack-start)', alignSelf: 'center' },
      '& td[data-stack="start"] + td[data-stack="lead"]': { flexBasis: 'calc(100% - var(--stack-start) - var(--stack-gap))' },
      '& td[data-stack="end"]': { marginLeft: 'auto', alignSelf: 'flex-end' },
      '& td[data-stack="hide"]': { display: 'none' },
    },
  }])));
});

export default {
  content: [
    './index.html',
    './src/**/*.{js,ts,jsx,tsx}',
    // Include desktop components we're sharing
    '../desktop/src/renderer/src/**/*.{js,ts,jsx,tsx}',
  ],
  // Theme classes are set from code (`theme-${id}`, lib/theme.ts) and the
  // boot script, never written out whole, so the content scan cannot find them.
  safelist: THEME_IDS.map((id) => `theme-${id}`),
  future: {
    hoverOnlyWhenSupported: true,
  },
  theme: {
    extend: {
      colors: {
        // Read from variables so an area can switch palettes (see above).
        ...Object.fromEntries(AREA_FAMILIES.map((family) => [family, scaleFromVars(family)])),
        white: 'rgb(var(--white) / <alpha-value>)',
      },
      // "The screen" is the window less RunHQ desktop's own title bar
      // (--titlebar-height, index.css; 0 everywhere else).
      height: { screen: 'calc(100vh - var(--titlebar-height))' },
      minHeight: { screen: 'calc(100vh - var(--titlebar-height))' },
      fontSize: {
        xs: ['var(--text-xs)', { lineHeight: 'var(--text-xs-leading)' }],
      },
      fontFamily: {
        // The reading face for long-form conversation (see index.css); the
        // system stack stays behind it for the glyphs the subsets omit.
        reading: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'sans-serif'],
        // The face a model's reply is set in (see index.css and
        // chat/chatProse). Georgia stands in while it loads; the system sans
        // stack after it draws the scripts the Latin subsets omit (Hangul,
        // CJK), which read better in a sans than in a system serif.
        'reading-serif': ['"Source Serif 4"', 'Georgia', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'serif'],
      },
      keyframes: {
        'loading-bar': {
          '0%': { width: '0%', marginLeft: '0%' },
          '50%': { width: '60%', marginLeft: '20%' },
          '100%': { width: '0%', marginLeft: '100%' },
        },
      },
      animation: {
        'loading-bar': 'loading-bar 1.5s ease-in-out infinite',
      },
    },
  },
  plugins: [
    plugin(({ addBase }) => {
      addBase({
        ':root': { ...familiesVars(stockPalette), '--white': rgbChannels('#ffffff'), '--text-xs': '0.75rem', '--text-xs-leading': '1rem' },
        ...Object.fromEntries(
          Object.entries(themePalettes(defaultColors)).map(([id, palette]) => [
            `.theme-${id}`,
            { ...familiesVars(palette.families), '--white': rgbChannels(palette.white), colorScheme: palette.scheme },
          ]),
        ),
        '.text-roomy': { '--text-xs': '0.8125rem', '--text-xs-leading': '1.125rem' },
      });
    }),
    stackTables,
  ],
};
