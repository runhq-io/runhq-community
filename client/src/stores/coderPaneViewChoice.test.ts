// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { rememberJobCoderPaneView, useJobCoderPaneChoice } from './coderPaneViewChoice';

describe('useJobCoderPaneChoice', () => {
  beforeEach(() => localStorage.clear());

  it('follows a choice recorded under a mounted pane, for that job alone', () => {
    const one = renderHook(() => useJobCoderPaneChoice('job-1'));
    const two = renderHook(() => useJobCoderPaneChoice('job-2'));
    expect(one.result.current).toBeNull();
    act(() => rememberJobCoderPaneView('job-1', 'terminal'));
    expect(one.result.current).toBe('terminal');
    expect(two.result.current).toBeNull();
  });
});
