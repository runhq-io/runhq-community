// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  isPanelCollapsed,
  setPanelCollapsed,
  togglePanelCollapsed,
  usePanelCollapsed,
  resetCollapsiblePanelsForTests,
} from './collapsiblePanels';

beforeEach(() => {
  localStorage.clear();
  resetCollapsiblePanelsForTests();
});

describe('collapsiblePanels', () => {
  it('every panel starts shown', () => {
    expect(isPanelCollapsed('shell-sidebar')).toBe(false);
    expect(isPanelCollapsed('git-list')).toBe(false);
  });

  it('toggles a panel shut and open, persisting only while collapsed', () => {
    togglePanelCollapsed('shell-sidebar');
    expect(isPanelCollapsed('shell-sidebar')).toBe(true);
    expect(localStorage.getItem('runhq:panel-collapsed:shell-sidebar')).toBe('1');
    // Another panel is untouched — each is its own preference.
    expect(isPanelCollapsed('git-list')).toBe(false);
    togglePanelCollapsed('shell-sidebar');
    expect(isPanelCollapsed('shell-sidebar')).toBe(false);
    expect(localStorage.getItem('runhq:panel-collapsed:shell-sidebar')).toBeNull();
  });

  it('survives a reload — reads back what was stored', () => {
    localStorage.setItem('runhq:panel-collapsed:git-list', '1');
    expect(isPanelCollapsed('git-list')).toBe(true);
  });

  it('treats anything but the stored marker as shown', () => {
    localStorage.setItem('runhq:panel-collapsed:git-list', 'true');
    expect(isPanelCollapsed('git-list')).toBe(false);
  });

  it('the hook re-renders on change and setting the same value is a no-op', () => {
    const { result } = renderHook(() => usePanelCollapsed('git-list'));
    expect(result.current).toBe(false);
    act(() => setPanelCollapsed('git-list', true));
    expect(result.current).toBe(true);
    act(() => setPanelCollapsed('git-list', true));
    expect(result.current).toBe(true);
    act(() => setPanelCollapsed('git-list', false));
    expect(result.current).toBe(false);
  });
});
