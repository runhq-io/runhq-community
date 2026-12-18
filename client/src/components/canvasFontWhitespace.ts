/**
 * Canvas `font` values with leading/trailing white space, made to work on the
 * Chromium builds that reject them.
 *
 * The canvas `font` setter parses its value as the CSS `font` shorthand, and
 * CSS parsing ignores surrounding white space, so " normal 26px monospace" is a
 * valid font. Chromium 156 (Electron 45, e.g. a third-party Electron app that
 * hosts RunHQ in its tabs) treats it as invalid instead, and per spec an invalid value is
 * ignored: the context keeps its previous font, usually the default
 * "10px sans-serif".
 *
 * xterm's WebGL renderer hits exactly this. Its texture atlas sets each glyph's
 * font as `${italic} ${weight} ${size}px ${family}`, and for upright text the
 * italic slot is empty, so the value starts with a space. Every glyph is then
 * rasterised in 10px sans-serif and drawn into monospace cells sized for the
 * real font: tiny, widely spaced letters (`r o o t @ h o s t`).
 * @xterm/addon-webgl up to 0.20 betas still builds the string this way.
 *
 * The fix normalises the value at the API boundary: the `font` setter of the 2D
 * context prototypes receives the value trimmed. It is installed only where the
 * browser actually rejects surrounding white space (feature-detected), so
 * conforming browsers run untouched.
 */

type FontContextPrototype = { font: string };

export interface CanvasFontWindow {
  CanvasRenderingContext2D?: { prototype: FontContextPrototype };
  OffscreenCanvasRenderingContext2D?: { prototype: FontContextPrototype };
  document?: { createElement(tag: 'canvas'): { getContext(id: '2d'): FontContextPrototype | null } };
}

const PROBE_BASE = '12px serif';
const PROBE_PADDED = ' 13px monospace';

/** Whether this browser drops a canvas font that has surrounding white space. */
export function rejectsPaddedCanvasFont(win: CanvasFontWindow): boolean {
  const ctx = win.document?.createElement('canvas').getContext('2d');
  if (!ctx) return false;
  ctx.font = PROBE_BASE;
  const base = ctx.font;
  ctx.font = PROBE_PADDED;
  return ctx.font === base;
}

const patched = new WeakSet<object>();

/**
 * Install the trim on every 2D context prototype of `win`, once, if the browser
 * needs it. Returns whether the trim is in effect.
 */
export function normalizeCanvasFontWhitespace(win: CanvasFontWindow = globalThis as unknown as CanvasFontWindow): boolean {
  const protos = [win.CanvasRenderingContext2D?.prototype, win.OffscreenCanvasRenderingContext2D?.prototype]
    .filter((p): p is FontContextPrototype => !!p);
  if (protos.length === 0) return false;
  if (protos.every((p) => patched.has(p))) return true;
  if (!rejectsPaddedCanvasFont(win)) return false;

  for (const proto of protos) {
    if (patched.has(proto)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'font');
    const set = descriptor?.set;
    if (!descriptor || !set) continue;
    Object.defineProperty(proto, 'font', {
      ...descriptor,
      set(this: FontContextPrototype, value: unknown) {
        set.call(this, typeof value === 'string' ? value.trim() : value);
      },
    });
    patched.add(proto);
  }
  return true;
}
