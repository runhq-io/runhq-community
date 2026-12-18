// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useIsTouch } from './useIsTouch';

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

describe('useIsTouch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is true when the pointer is coarse', () => {
    mockMatchMedia({ '(pointer: coarse)': true, '(max-width: 1023px)': false });
    const { result } = renderHook(() => useIsTouch());
    expect(result.current).toBe(true);
  });

  it('is true on a narrow (mobile) viewport even with a fine pointer', () => {
    mockMatchMedia({ '(pointer: coarse)': false, '(max-width: 1023px)': true });
    const { result } = renderHook(() => useIsTouch());
    expect(result.current).toBe(true);
  });

  it('is false on a wide, fine-pointer device', () => {
    mockMatchMedia({ '(pointer: coarse)': false, '(max-width: 1023px)': false });
    const { result } = renderHook(() => useIsTouch());
    expect(result.current).toBe(false);
  });
});
