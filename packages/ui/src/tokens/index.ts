/**
 * Design tokens — single source of truth for the cross-surface visual language.
 *
 * Web/desktop consume these via `tokensAsCss()` (CSS custom properties).
 * Mobile (React Native) consumes the typed constants directly — no CSS layer.
 *
 * Surface-specific token categories (spacing scale, type ramp, radii, shadows)
 * will land here as they get codified. Today only colors are tokenized because
 * those are the only CSS custom properties defined in `client/src/index.css`.
 */
export { dark, darkWhite } from './dark';
export type { PaletteFamily } from './dark';

export { THEME_IDS, DEFAULT_THEME, THEME_STORAGE_KEY, STEPS, isThemeId, themePalettes, themeScheme } from './themes';
export type { ThemeId, ThemePalette, Scale, Step } from './themes';

export { themeColors, resolveThemes, over, withAlpha } from './semantic';
export type { ThemeColors, ResolvedTheme } from './semantic';

export { colors } from './colors';
export type { Colors, ColorToken } from './colors';

export { tokensAsCss } from './css';
