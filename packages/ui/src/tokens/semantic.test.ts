import { describe, it, expect } from 'vitest';
import { dark, darkWhite } from './dark';
import { THEME_IDS, type ThemePalette } from './themes';
import { over, resolveThemes, themeColors, withAlpha } from './semantic';

const darkPalette: ThemePalette = {
  scheme: 'dark',
  families: dark as unknown as ThemePalette['families'],
  white: darkWhite,
};

describe('over', () => {
  it('composites in sRGB like the browser does for bg-x/50', () => {
    expect(over('#000000', 0.5, '#ffffff')).toBe('#808080');
    expect(over('#ff0000', 1, '#00ff00')).toBe('#ff0000');
    expect(over('#ff0000', 0, '#00ff00')).toBe('#00ff00');
  });

  it("lands Dark's card (slate-800/50 on the page) on the reference card colour", () => {
    // dark.ts: "800 is set so a card drawn as bg-slate-800/50 over the page lands on #1e2024".
    expect(over(dark.slate[800], 0.5, dark.slate[900])).toBe('#1e2024');
  });
});

describe('withAlpha', () => {
  it('appends the opacity as a byte', () => {
    expect(withAlpha('#bcc6ff', 0.15)).toBe('#bcc6ff26');
    expect(withAlpha('#bcc6ff', 1)).toBe('#bcc6ffff');
    expect(withAlpha('#abc', 0)).toBe('#aabbcc00');
  });
});

describe('themeColors', () => {
  it("reads the web's steps for each role", () => {
    const c = themeColors(darkPalette);
    expect(c.background).toBe(dark.slate[900]);
    expect(c.bar).toBe(dark.slate[950]);
    expect(c.raised).toBe(dark.slate[800]);
    expect(c.foreground).toBe(dark.slate[100]);
    expect(c.textMuted).toBe(dark.slate[400]);
    expect(c.border).toBe(dark.slate[700]);
    expect(c.primary).toBe(dark.blue[300]);
    expect(c.primaryForeground).toBe(dark.slate[950]);
    expect(c.success).toBe(dark.emerald[400]);
    expect(c.warning).toBe(dark.amber[400]);
    expect(c.error).toBe(dark.red[400]);
    expect(c.white).toBe(darkWhite);
  });

  it("reads the shell pane's rows on the raised surface they sit on", () => {
    const c = themeColors(darkPalette);
    expect(c.rowSelected).toBe(over(dark.slate[700], 0.8, dark.slate[800]));
    expect(c.rowPressed).toBe(over(dark.slate[700], 0.5, dark.slate[800]));
    expect(c.rowSelectedEdge).toBe(dark.blue[300]);
    expect(c.raisedDivider).toBe(over(dark.slate[700], 0.7, dark.slate[800]));
    expect(c.countPill).toBe(dark.red[500]);
    expect(c.countPillForeground).toBe(dark.slate[950]);
  });
});

describe('resolveThemes', () => {
  it('resolves every theme it is given, keeping scheme and families', () => {
    const palettes = Object.fromEntries(THEME_IDS.map((id) => [id, { ...darkPalette, scheme: id === 'dark' ? 'dark' : 'light' }])) as Record<
      (typeof THEME_IDS)[number],
      ThemePalette
    >;
    const themes = resolveThemes(palettes);
    for (const id of THEME_IDS) {
      expect(themes[id].id).toBe(id);
      expect(themes[id].palette).toBe(palettes[id].families);
    }
    expect(themes.dark.scheme).toBe('dark');
    expect(themes.sand.scheme).toBe('light');
  });
});
