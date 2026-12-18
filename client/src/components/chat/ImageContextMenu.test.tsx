// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { ImageContextMenu } from './ImageContextMenu';

class FakeClipboardItem {
  items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
}

const TARGET = { x: 10, y: 20, src: 'http://localhost/api/agents/job_a/files/raw?path=uploads%2Fx.png' };
const BLOB_TARGET = { x: 10, y: 20, src: 'blob:http://localhost/img-1', fileName: 'shot.png' };

describe('ImageContextMenu', () => {
  let writeMock: ReturnType<typeof vi.fn>;
  let writeTextMock: ReturnType<typeof vi.fn>;
  let openMock: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;
  const originalOpen = window.open;

  beforeEach(() => {
    writeMock = vi.fn().mockResolvedValue(undefined);
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    openMock = vi.fn();
    window.open = openMock as any;
    (globalThis as any).ClipboardItem = FakeClipboardItem;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { write: writeMock, writeText: writeTextMock },
      configurable: true,
    });
    const pngBlob = new Blob(['png-bytes'], { type: 'image/png' });
    globalThis.fetch = vi.fn().mockResolvedValue({ blob: () => Promise.resolve(pngBlob) }) as any;
  });

  afterEach(() => {
    cleanup();
    window.open = originalOpen;
    globalThis.fetch = originalFetch;
    delete (globalThis as any).ClipboardItem;
    delete (globalThis.navigator as any).clipboard;
  });

  it('renders Copy image / Save image / Show original / Copy location; Delete only with onDelete', () => {
    const { rerender } = render(
      <ImageContextMenu target={TARGET} onClose={vi.fn()} onResult={vi.fn()} />
    );
    expect(screen.getByText('Copy image')).toBeTruthy();
    expect(screen.getByText('Save image')).toBeTruthy();
    expect(screen.getByText('Show original')).toBeTruthy();
    expect(screen.getByText('Copy location')).toBeTruthy();
    expect(screen.queryByText('Delete')).toBeNull();

    rerender(
      <ImageContextMenu target={TARGET} onClose={vi.fn()} onResult={vi.fn()} onDelete={vi.fn()} />
    );
    expect(screen.getByText('Delete')).toBeTruthy();
  });

  it('"Copy image" writes the image to the clipboard, closes, and reports success', async () => {
    const onClose = vi.fn();
    const onResult = vi.fn();
    render(<ImageContextMenu target={TARGET} onClose={onClose} onResult={onResult} />);

    await act(async () => {
      fireEvent.click(screen.getByText('Copy image'));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(writeMock.mock.calls[0][0][0]).toBeInstanceOf(FakeClipboardItem);
    expect(onResult).toHaveBeenCalledWith({ action: 'copy', ok: true });
  });

  it('"Copy image" reports failure when the clipboard write is rejected', async () => {
    writeMock.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    const onResult = vi.fn();
    render(<ImageContextMenu target={TARGET} onClose={vi.fn()} onResult={onResult} />);

    await act(async () => {
      fireEvent.click(screen.getByText('Copy image'));
    });

    expect(onResult).toHaveBeenCalledWith({ action: 'copy', ok: false });
  });

  it('"Show original" opens the source in a new tab, with no handle back, and closes', () => {
    const onClose = vi.fn();
    render(<ImageContextMenu target={TARGET} onClose={onClose} onResult={vi.fn()} />);

    fireEvent.click(screen.getByText('Show original'));

    expect(openMock).toHaveBeenCalledWith(TARGET.src, '_blank', 'noopener,noreferrer');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('"Show original" on a blob: never makes the blob the new tab\'s address (an SVG there would run as the app)', () => {
    // A workspace .svg is fetched into a blob: URL of THIS origin; navigated to,
    // its <script> runs with the session. The tab must show it in an <img> instead.
    const tab = document.implementation.createHTMLDocument('');
    openMock.mockReturnValue({ document: tab, opener: window });
    render(<ImageContextMenu target={BLOB_TARGET} onClose={vi.fn()} onResult={vi.fn()} />);

    fireEvent.click(screen.getByText('Show original'));

    expect(openMock).toHaveBeenCalledTimes(1);
    expect(openMock.mock.calls[0][0]).not.toBe(BLOB_TARGET.src);
    expect(tab.querySelector('img')?.getAttribute('src')).toBe(BLOB_TARGET.src);
  });

  it('"Copy location" copies the source URL as text and closes', () => {
    const onClose = vi.fn();
    render(<ImageContextMenu target={TARGET} onClose={onClose} onResult={vi.fn()} />);

    fireEvent.click(screen.getByText('Copy location'));

    expect(writeTextMock).toHaveBeenCalledWith(TARGET.src);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('"Delete" forwards the source to onDelete and closes', () => {
    const onClose = vi.fn();
    const onDelete = vi.fn();
    render(
      <ImageContextMenu target={TARGET} onClose={onClose} onResult={vi.fn()} onDelete={onDelete} />
    );

    fireEvent.click(screen.getByText('Delete'));

    expect(onDelete).toHaveBeenCalledWith(TARGET.src);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('routes location/path actions to originalSrc and visual actions to src (authed media)', async () => {
    const onDelete = vi.fn();
    const target = {
      ...TARGET,
      src: 'blob:http://localhost/resolved',
      originalSrc: 'http://localhost:46617/api/agents/job_a/files/raw?path=uploads%2Fx.png',
    };
    render(
      <ImageContextMenu target={target} onClose={vi.fn()} onResult={vi.fn()} onDelete={onDelete} />
    );

    fireEvent.click(screen.getByText('Copy location'));
    expect(writeTextMock).toHaveBeenCalledWith(target.originalSrc);

    fireEvent.click(screen.getByText('Delete'));
    expect(onDelete).toHaveBeenCalledWith(target.originalSrc);

    const tab = document.implementation.createHTMLDocument('');
    openMock.mockReturnValue({ document: tab, opener: window });
    fireEvent.click(screen.getByText('Show original'));
    expect(tab.querySelector('img')?.getAttribute('src')).toBe(target.src);

    await act(async () => {
      fireEvent.click(screen.getByText('Copy image'));
    });
    expect(globalThis.fetch).toHaveBeenCalledWith(target.src);
  });

  it('clicking the backdrop overlay closes the menu', () => {
    const onClose = vi.fn();
    render(<ImageContextMenu target={TARGET} onClose={onClose} onResult={vi.fn()} />);

    fireEvent.click(screen.getByTestId('image-context-menu-backdrop'));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('hides "Copy location" for a page-local blob: picture — it points at nothing elsewhere', () => {
    render(<ImageContextMenu target={BLOB_TARGET} onClose={vi.fn()} onResult={vi.fn()} />);

    expect(screen.queryByText('Copy location')).toBeNull();
    expect(screen.getByText('Copy image')).toBeTruthy();
    expect(screen.getByText('Save image')).toBeTruthy();
  });

  it('"Save image" downloads the picture under its name, closes, and reports the outcome', async () => {
    const onClose = vi.fn();
    const onResult = vi.fn();
    const clicks: Array<{ href: string; download: string }> = [];
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, download: this.download });
    });
    render(<ImageContextMenu target={BLOB_TARGET} onClose={onClose} onResult={onResult} />);

    await act(async () => {
      fireEvent.click(screen.getByText('Save image'));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(clicks).toEqual([{ href: BLOB_TARGET.src, download: 'shot.png' }]);
    expect(onResult).toHaveBeenCalledWith({ action: 'save', ok: true });
    clickSpy.mockRestore();
  });

  it('renders above the z-[9999] Formatted-view lightbox, portalled to <body>', () => {
    const { container } = render(<ImageContextMenu target={TARGET} onClose={vi.fn()} onResult={vi.fn()} />);

    const menu = screen.getByRole('menu');
    expect(container.contains(menu)).toBe(false);
    expect(document.body.contains(menu)).toBe(true);
    expect(menu.className).toContain('z-[10000]');
  });

  it('keeps a menu opened near the window edge on-screen', () => {
    Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      { width: 160, height: 150, x: 0, y: 0, top: 0, left: 0, right: 160, bottom: 150, toJSON: () => ({}) } as DOMRect,
    );
    render(<ImageContextMenu target={{ ...TARGET, x: 790, y: 590 }} onClose={vi.fn()} onResult={vi.fn()} />);

    const menu = screen.getByRole('menu');
    expect(menu.style.left).toBe('632px');
    expect(menu.style.top).toBe('442px');
    rectSpy.mockRestore();
  });
});
