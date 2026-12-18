// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useWordWrap, WORD_WRAP_STORAGE_KEY } from './useWordWrap';

describe('useWordWrap', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('defaults to off when nothing is stored', () => {
    const { result } = renderHook(() => useWordWrap());
    expect(result.current[0]).toBe(false);
  });

  it('reads a previously stored preference on mount', () => {
    localStorage.setItem(WORD_WRAP_STORAGE_KEY, 'true');
    const { result } = renderHook(() => useWordWrap());
    expect(result.current[0]).toBe(true);
  });

  it('toggles the value and persists it to localStorage', () => {
    const { result } = renderHook(() => useWordWrap());
    act(() => result.current[1]());
    expect(result.current[0]).toBe(true);
    expect(localStorage.getItem(WORD_WRAP_STORAGE_KEY)).toBe('true');

    act(() => result.current[1]());
    expect(result.current[0]).toBe(false);
    expect(localStorage.getItem(WORD_WRAP_STORAGE_KEY)).toBe('false');
  });
});
