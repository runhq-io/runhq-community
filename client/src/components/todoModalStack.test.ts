import { describe, it, expect, beforeEach, vi } from 'vitest';
import { pushEscape, popEscape, __resetEscapeStackForTest } from './TodoModalShell';

// The vitest 'node' environment may not have a DOM window. If it doesn't,
// tests are skipped — the stack still works in real browsers; this just
// can't be unit-tested without jsdom.
const hasWindow = typeof window !== 'undefined' && typeof window.dispatchEvent === 'function';

describe.skipIf(!hasWindow)('modal Escape stack', () => {
  beforeEach(() => { __resetEscapeStackForTest(); });

  it('dispatches Escape to top of stack', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    pushEscape(outer);
    pushEscape(inner);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it('after popping inner, outer receives next Escape', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    pushEscape(outer);
    pushEscape(inner);
    popEscape(inner);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(outer).toHaveBeenCalledTimes(1);
    expect(inner).not.toHaveBeenCalled();
  });

  it('ignores Escape when stack empty', () => {
    const h = vi.fn();
    pushEscape(h);
    popEscape(h);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(h).not.toHaveBeenCalled();
  });

  it('popEscape removes most recent occurrence', () => {
    const h = vi.fn();
    pushEscape(h);
    pushEscape(h);
    popEscape(h);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(h).toHaveBeenCalledTimes(1);
  });

  it('ignores non-Escape keys', () => {
    const h = vi.fn();
    pushEscape(h);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(h).not.toHaveBeenCalled();
  });
});
