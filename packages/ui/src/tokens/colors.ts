/**
 * Design tokens — colors.
 *
 * Source of truth for the brand palette across all surfaces (web, mobile, desktop).
 * Values mirror the CSS custom properties currently defined in the `:root` block
 * of `client/src/index.css`. Mobile (RN) imports these directly as JS constants;
 * web/desktop can keep using `var(--name)` and rely on `tokensAsCss()` (see
 * ./css.ts) to emit a `:root { ... }` block from this same source.
 *
 * Keys are camelCased mirrors of the CSS variable names (e.g. `--card-foreground`
 * → `cardForeground`). Do NOT introduce hierarchy that doesn't exist in the CSS
 * — the CSS-shim generator depends on this 1:1 name correspondence so the emitted
 * `:root` block exactly matches `client/src/index.css`.
 */
export const colors = {
  /** Semantic surfaces */
  background: '#0f172a',
  foreground: '#f8fafc',
  card: '#1e293b',
  cardForeground: '#f8fafc',
  border: '#334155',

  /** Brand action */
  primary: '#3b82f6',
  primaryForeground: '#ffffff',

  /** Alternate / chrome action */
  secondary: '#475569',
  secondaryForeground: '#f8fafc',

  /** Highlight */
  accent: '#0ea5e9',
  accentForeground: '#ffffff',

  /** Muted / disabled */
  muted: '#64748b',
  textMuted: '#94a3b8',

  /** Status */
  success: '#22c55e',
  warning: '#f59e0b',
  error: '#ef4444',
} as const;

export type Colors = typeof colors;
export type ColorToken = keyof Colors;
