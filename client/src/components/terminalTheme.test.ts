import { describe, expect, it } from 'vitest';
import { paletteHex, terminalSearchDecorationsFrom, terminalThemeFrom, type PaletteReader } from './terminalTheme';

/** A palette where every variable named in `vars` holds its "r g b" channels. */
const reader = (vars: Record<string, string>): PaletteReader => (name) => vars[name] ?? '';

describe('paletteHex', () => {
  it('turns a palette variable\'s channels into hex', () => {
    expect(paletteHex(reader({ '--slate-900': '30 32 36' }), 'slate', '900')).toBe('#1e2024');
  });

  it('adds an alpha byte when asked', () => {
    expect(paletteHex(reader({ '--blue-300': '255 0 128' }), 'blue', '300', 0.3)).toBe('#ff00804d');
  });

  it('reads nothing into a variable that is not set', () => {
    expect(paletteHex(reader({}), 'slate', '900')).toBeUndefined();
    expect(paletteHex(reader({ '--slate-900': 'garbage' }), 'slate', '900')).toBeUndefined();
  });
});

describe('terminalThemeFrom', () => {
  it('maps the page, the ink and each ANSI colour to its palette role', () => {
    const vars: Record<string, string> = {};
    let i = 1;
    for (const family of ['slate', 'blue', 'red', 'green', 'amber', 'purple', 'cyan']) {
      for (const step of ['100', '200', '300', '400', '500', '600', '700', '800', '900']) vars[`--${family}-${step}`] = `${i} ${i} ${i++}`;
    }
    const hex = (family: string, step: string) => paletteHex(reader(vars), family, step);
    const theme = terminalThemeFrom(reader(vars));
    expect(theme.background).toBe(hex('slate', '900'));
    expect(theme.foreground).toBe(hex('slate', '200'));
    expect(theme.red).toBe(hex('red', '400'));
    expect(theme.brightRed).toBe(hex('red', '300'));
    expect(theme.green).toBe(hex('green', '400'));
    expect(theme.yellow).toBe(hex('amber', '400'));
    expect(theme.blue).toBe(hex('blue', '400'));
    expect(theme.magenta).toBe(hex('purple', '400'));
    expect(theme.cyan).toBe(hex('cyan', '400'));
    expect(theme.white).toBe(hex('slate', '300'));
    expect(theme.brightWhite).toBe(hex('slate', '100'));
  });

  it('leaves to xterm any colour the palette does not supply', () => {
    const theme = terminalThemeFrom(reader({ '--slate-900': '1 2 3' }));
    expect(theme).toEqual({ background: '#010203', cursorAccent: '#010203' });
  });
});

describe('terminalSearchDecorationsFrom', () => {
  it('needs the whole warn family, or offers none', () => {
    expect(terminalSearchDecorationsFrom(reader({}))).toBeUndefined();
    const vars = Object.fromEntries(['400', '700', '800', '900'].map((s) => [`--amber-${s}`, '200 150 50']));
    expect(terminalSearchDecorationsFrom(reader(vars))?.activeMatchBackground).toBe('#c89632');
  });
});
