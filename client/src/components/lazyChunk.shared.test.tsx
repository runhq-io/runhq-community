// @vitest-environment jsdom
//
// A lazy surface shown again after its chunk has loaded renders at once. A
// React.lazy component suspends on its first render even when the module is
// already loaded, so a lazy component per mount flashed the loading state on
// every visit (every route change, for the route-level pages — lazyPages).
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { lazyChunk } from './lazyChunk';

afterEach(cleanup);

function Page({ label }: { label: string }) {
  return <p>{label}</p>;
}

describe('lazyChunk', () => {
  it('imports once, and a second mount renders without the loading state', async () => {
    const load = vi.fn(() => Promise.resolve(Page));
    const Surface = lazyChunk(load, {
      renderLoading: () => <p>LOADING</p>,
      renderError: () => <p>FAILED</p>,
    });

    // Defining a surface fetches nothing.
    expect(load).not.toHaveBeenCalled();

    const first = render(<Surface label="one" />);
    expect(screen.getByText('LOADING')).toBeTruthy();
    expect(await screen.findByText('one')).toBeTruthy();
    first.unmount();

    render(<Surface label="two" />);
    expect(screen.queryByText('LOADING')).toBeNull();
    expect(screen.getByText('two')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a failed import stays failed for later mounts, and the retry imports again', async () => {
    const load = vi
      .fn<[], Promise<typeof Page>>()
      .mockRejectedValueOnce(new Error('chunk load failed'))
      .mockResolvedValue(Page);
    const Surface = lazyChunk(load, {
      renderLoading: () => <p>LOADING</p>,
      renderError: (retry) => <button type="button" onClick={retry}>RETRY</button>,
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = render(<Surface label="one" />);
      expect(await screen.findByText('RETRY')).toBeTruthy();
      first.unmount();

      // The browser memoises a failed module fetch, so a new mount could not
      // succeed by importing again either: it shows the failure at once.
      render(<Surface label="two" />);
      expect(await screen.findByText('RETRY')).toBeTruthy();
      expect(load).toHaveBeenCalledTimes(1);

      screen.getByText('RETRY').click();
      expect(await screen.findByText('two')).toBeTruthy();
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});
