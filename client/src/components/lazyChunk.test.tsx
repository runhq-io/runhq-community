// @vitest-environment jsdom
//
// The fallback every lazy surface shows. What matters: its action is a page
// reload — the only recovery for a chunk the browser has already refused.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ChunkLoadFailed } from './lazyChunk';

afterEach(cleanup);

describe('ChunkLoadFailed', () => {
  it('names what failed and reloads the page on its one action', () => {
    const reload = vi.fn();
    // jsdom's location.reload is "not implemented"; the page's reload is stood in for.
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } });
    try {
      render(<ChunkLoadFailed what="the changes" />);
      expect(screen.getByText('Couldn’t load the changes')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Reload page' }));
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('tells the user why, and to save first — the reload meets the unsaved-work prompt like any other', () => {
    render(<ChunkLoadFailed what="the editor" dense />);
    expect(document.body.textContent).toContain('save any unsaved work first');
  });
});
