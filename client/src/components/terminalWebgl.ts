/**
 * The xterm WebGL renderer, with its context loss handled.
 *
 * A WebGL context is not ours to keep. Chrome reclaims contexts from
 * backgrounded tabs, caps how many a page may hold (the oldest is dropped when
 * a new one is made), and drops them all when the GPU process restarts. When
 * that happens the addon waits 3s for a `webglcontextrestored` that usually
 * never comes, then fires `onContextLoss` — and if nobody answers it the
 * renderer stays attached to a dead canvas. Chrome paints a lost canvas as a
 * white box with a broken-image glyph in the corner, so the terminal turns
 * white until the page is reloaded. `terminal.refresh()` cannot help: it
 * redraws through the same dead context.
 *
 * The documented answer is to dispose the addon, which hands rendering back to
 * xterm's built-in DOM renderer on the spot — the buffer is intact, so the
 * screen comes straight back. We then try a fresh WebGL context the next time
 * the page is visible, because the loss was usually the browser reclaiming a
 * background tab, not a GPU that can't do WebGL. A terminal whose contexts
 * keep dying stops asking after MAX_CONTEXT_LOSSES and stays on the DOM
 * renderer, rather than blanking for 3s on every attempt.
 */
import type { Terminal } from '@xterm/xterm';
import { WebglAddon } from '@xterm/addon-webgl';
import { normalizeCanvasFontWhitespace } from './canvasFontWhitespace';

export const MAX_CONTEXT_LOSSES = 3;

interface Disposable {
  dispose(): void;
}

/** The slice of WebglAddon this module drives — lets tests supply a fake. */
export interface WebglRendererAddon extends Disposable {
  activate(terminal: Terminal): void;
  onContextLoss(listener: () => void): Disposable;
}

export interface AttachWebglRendererOptions {
  createAddon?: () => WebglRendererAddon;
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
}

/**
 * Render `terminal` with WebGL for as long as the browser lets it, falling
 * back to the DOM renderer when a context is lost. Call before or after
 * `terminal.open()`. The returned handle detaches everything; disposing the
 * terminal itself also disposes whichever addon is loaded.
 */
export function attachWebglRenderer(
  terminal: Pick<Terminal, 'loadAddon'>,
  {
    createAddon = () => new WebglAddon(),
    doc = document,
  }: AttachWebglRendererOptions = {},
): Disposable {
  let addon: WebglRendererAddon | null = null;
  let lossSub: Disposable | null = null;
  let losses = 0;
  let disposed = false;

  const unload = () => {
    lossSub?.dispose();
    lossSub = null;
    const current = addon;
    addon = null;
    try {
      current?.dispose();
    } catch {
      // The addon is already half torn down by the loss; nothing to recover.
    }
  };

  const load = () => {
    if (disposed || addon) return;
    let next: WebglRendererAddon;
    // The renderer's glyph atlas sets canvas fonts with a leading space, which
    // some Chromium builds reject (glyphs fall back to 10px sans-serif).
    normalizeCanvasFontWhitespace();
    try {
      next = createAddon();
      terminal.loadAddon(next);
    } catch (e) {
      // No WebGL at all (blocklisted GPU, disabled flag): the DOM renderer is
      // already in charge, which is exactly the fallback we want.
      console.warn('[terminal] WebGL renderer unavailable, using DOM renderer:', e);
      return;
    }
    addon = next;
    lossSub = next.onContextLoss(() => {
      losses += 1;
      console.warn(`[terminal] WebGL context lost (${losses}/${MAX_CONTEXT_LOSSES}); falling back to DOM renderer`);
      unload();
      if (losses < MAX_CONTEXT_LOSSES) retryWhenVisible();
    });
  };

  const handleVisibility = () => {
    if (doc.visibilityState !== 'visible') return;
    doc.removeEventListener('visibilitychange', handleVisibility);
    load();
  };

  const retryWhenVisible = () => {
    if (doc.visibilityState === 'visible') {
      load();
    } else {
      doc.addEventListener('visibilitychange', handleVisibility);
    }
  };

  load();

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      doc.removeEventListener('visibilitychange', handleVisibility);
      unload();
    },
  };
}
