import { describe, it, expect } from 'vitest';
import { normalizeCanvasFontWhitespace, rejectsPaddedCanvasFont, type CanvasFontWindow } from './canvasFontWhitespace';

/**
 * A 2D context class whose `font` accessor lives on the prototype, like the
 * real one. `strict` mimics Chromium 156: a value with surrounding white space
 * is invalid and ignored, so the previous font stays.
 */
function makeContextClass(strict: boolean) {
  class Ctx {
    private _font = '10px sans-serif';
  }
  Object.defineProperty(Ctx.prototype, 'font', {
    configurable: true,
    enumerable: true,
    get(this: { _font: string }) { return this._font; },
    set(this: { _font: string }, value: string) {
      if (strict && value !== value.trim()) return;
      this._font = value.trim();
    },
  });
  return Ctx as unknown as { new (): { font: string }; prototype: { font: string } };
}

function makeWindow(strict: boolean): CanvasFontWindow & { Ctx: { new (): { font: string } } } {
  const Ctx = makeContextClass(strict);
  const Offscreen = makeContextClass(strict);
  return {
    Ctx,
    CanvasRenderingContext2D: Ctx,
    OffscreenCanvasRenderingContext2D: Offscreen,
    document: { createElement: () => ({ getContext: () => new Ctx() }) },
  };
}

// xterm's texture atlas builds `${italic} ${weight} ${size}px ${family}`.
const XTERM_UPRIGHT_FONT = ' normal 26px JetBrains Mono, Menlo, Monaco, Consolas, monospace';

describe('normalizeCanvasFontWhitespace', () => {
  it('reproduces the bug: a strict browser keeps 10px sans-serif for xterm\'s font', () => {
    const win = makeWindow(true);
    const ctx = new win.Ctx();
    ctx.font = XTERM_UPRIGHT_FONT;
    expect(ctx.font).toBe('10px sans-serif');
    expect(rejectsPaddedCanvasFont(win)).toBe(true);
  });

  it('makes the strict browser take xterm\'s font', () => {
    const win = makeWindow(true);
    expect(normalizeCanvasFontWhitespace(win)).toBe(true);
    const ctx = new win.Ctx();
    ctx.font = XTERM_UPRIGHT_FONT;
    expect(ctx.font).toBe('normal 26px JetBrains Mono, Menlo, Monaco, Consolas, monospace');
    const offscreen = new (win.OffscreenCanvasRenderingContext2D as unknown as { new (): { font: string } })();
    offscreen.font = ' italic bold 26px monospace ';
    expect(offscreen.font).toBe('italic bold 26px monospace');
  });

  it('wraps the setter once, however often it is called', () => {
    const win = makeWindow(true);
    normalizeCanvasFontWhitespace(win);
    const setter = Object.getOwnPropertyDescriptor(win.CanvasRenderingContext2D!.prototype, 'font')!.set;
    expect(normalizeCanvasFontWhitespace(win)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(win.CanvasRenderingContext2D!.prototype, 'font')!.set).toBe(setter);
  });

  it('leaves a conforming browser untouched', () => {
    const win = makeWindow(false);
    const before = Object.getOwnPropertyDescriptor(win.CanvasRenderingContext2D!.prototype, 'font')!.set;
    expect(normalizeCanvasFontWhitespace(win)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(win.CanvasRenderingContext2D!.prototype, 'font')!.set).toBe(before);
  });

  it('does nothing without canvas support', () => {
    expect(normalizeCanvasFontWhitespace({})).toBe(false);
  });
});
