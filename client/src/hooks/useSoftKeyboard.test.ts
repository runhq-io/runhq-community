// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useSoftKeyboard } from './useSoftKeyboard';

function mockMatchMedia(matches: Record<string, boolean>) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matches[query] ?? false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    onchange: null,
    dispatchEvent: vi.fn(),
  }));
}

describe('useSoftKeyboard', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('is true when the primary input cannot hover (a touchscreen)', () => {
    mockMatchMedia({ '(hover: none)': true });
    const { result } = renderHook(() => useSoftKeyboard());
    expect(result.current).toBe(true);
  });

  it('is false with a hovering pointer, whatever the viewport width', () => {
    mockMatchMedia({ '(hover: none)': false, '(max-width: 1023px)': true, '(pointer: coarse)': true });
    const { result } = renderHook(() => useSoftKeyboard());
    expect(result.current).toBe(false);
  });

  it('is false where matchMedia does not exist', () => {
    vi.stubGlobal('matchMedia', undefined);
    const { result } = renderHook(() => useSoftKeyboard());
    expect(result.current).toBe(false);
  });
});
