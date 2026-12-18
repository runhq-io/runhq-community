import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }));

import { attachWebglRenderer, MAX_CONTEXT_LOSSES, type WebglRendererAddon } from './terminalWebgl';

class FakeAddon implements WebglRendererAddon {
  disposed = false;
  private listeners: Array<() => void> = [];
  activate() {}
  dispose() {
    this.disposed = true;
  }
  onContextLoss(listener: () => void) {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter((l) => l !== listener); } };
  }
  loseContext() {
    for (const l of [...this.listeners]) l();
  }
}

class FakeDoc {
  visibilityState: DocumentVisibilityState = 'visible';
  private listeners = new Set<() => void>();
  addEventListener(_type: string, l: () => void) { this.listeners.add(l); }
  removeEventListener(_type: string, l: () => void) { this.listeners.delete(l); }
  setVisibility(state: DocumentVisibilityState) {
    this.visibilityState = state;
    for (const l of [...this.listeners]) l();
  }
  get listenerCount() { return this.listeners.size; }
}

describe('attachWebglRenderer', () => {
  let addons: FakeAddon[];
  let loaded: FakeAddon[];
  let doc: FakeDoc;
  const terminal = { loadAddon: (a: unknown) => { loaded.push(a as FakeAddon); } };
  const createAddon = () => {
    const a = new FakeAddon();
    addons.push(a);
    return a;
  };

  beforeEach(() => {
    addons = [];
    loaded = [];
    doc = new FakeDoc();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('loads a WebGL addon into the terminal', () => {
    attachWebglRenderer(terminal as never, { createAddon, doc: doc as never });
    expect(loaded).toHaveLength(1);
    expect(addons[0].disposed).toBe(false);
  });

  it('disposes the addon on context loss so xterm falls back to the DOM renderer', () => {
    doc.visibilityState = 'hidden';
    attachWebglRenderer(terminal as never, { createAddon, doc: doc as never });
    addons[0].loseContext();
    expect(addons[0].disposed).toBe(true);
    // Still hidden: no new context is made for a tab nobody is looking at.
    expect(loaded).toHaveLength(1);
  });

  it('tries a fresh WebGL context when the page becomes visible again', () => {
    doc.visibilityState = 'hidden';
    attachWebglRenderer(terminal as never, { createAddon, doc: doc as never });
    addons[0].loseContext();
    doc.setVisibility('visible');
    expect(loaded).toHaveLength(2);
    expect(addons[1].disposed).toBe(false);
    expect(doc.listenerCount).toBe(0);
  });

  it('reattaches at once when the context is lost while visible', () => {
    attachWebglRenderer(terminal as never, { createAddon, doc: doc as never });
    addons[0].loseContext();
    expect(loaded).toHaveLength(2);
  });

  it(`stays on the DOM renderer after ${MAX_CONTEXT_LOSSES} losses`, () => {
    attachWebglRenderer(terminal as never, { createAddon, doc: doc as never });
    for (let i = 0; i < MAX_CONTEXT_LOSSES; i++) addons[i].loseContext();
    expect(loaded).toHaveLength(MAX_CONTEXT_LOSSES);
    expect(addons.every((a) => a.disposed)).toBe(true);
  });

  it('keeps the DOM renderer when WebGL cannot load at all', () => {
    const handle = attachWebglRenderer(
      { loadAddon: () => { throw new Error('no webgl'); } } as never,
      { createAddon, doc: doc as never },
    );
    expect(() => handle.dispose()).not.toThrow();
  });

  it('dispose detaches the addon and any pending retry', () => {
    doc.visibilityState = 'hidden';
    const handle = attachWebglRenderer(terminal as never, { createAddon, doc: doc as never });
    addons[0].loseContext();
    handle.dispose();
    doc.setVisibility('visible');
    expect(loaded).toHaveLength(1);
    expect(doc.listenerCount).toBe(0);
  });
});
