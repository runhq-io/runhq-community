// @vitest-environment jsdom
/**
 * The Formatted view's pictures — the thumbnail in a turn and its expanded
 * view — open the app's Copy / Save menu on right-click. The app cancels the
 * browser's own context menu everywhere (App.tsx), so before this there was no
 * way to copy or save a picture from either.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';
import { ClaudeImageLightbox, ClaudeImageThumb } from './ClaudeChatImage';

const IMAGE = { kind: 'image' as const, mediaType: 'image/png', data: btoa('png-bytes'), bytes: 9 };
const OBJECT_URL = 'blob:http://localhost/claude-image';

class FakeClipboardItem {
  constructor(public items: Record<string, Blob | Promise<Blob>>) {}
}

describe('Formatted view image context menu', () => {
  const originalFetch = globalThis.fetch;
  let writeMock: ReturnType<typeof vi.fn>;
  let downloads: Array<{ href: string; download: string }>;

  beforeEach(() => {
    // jsdom implements neither.
    URL.createObjectURL = vi.fn(() => OBJECT_URL);
    URL.revokeObjectURL = vi.fn();
    writeMock = vi.fn().mockResolvedValue(undefined);
    (globalThis as any).ClipboardItem = FakeClipboardItem;
    Object.defineProperty(globalThis.navigator, 'clipboard', { value: { write: writeMock }, configurable: true });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(['png-bytes'], { type: 'image/png' })),
    }) as any;
    downloads = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, download: this.download });
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (URL as any).createObjectURL;
    delete (URL as any).revokeObjectURL;
    globalThis.fetch = originalFetch;
    delete (globalThis as any).ClipboardItem;
    delete (globalThis.navigator as any).clipboard;
  });

  it('right-clicking a thumbnail opens the menu (and cancels the native one) without opening the lightbox', async () => {
    const onOpen = vi.fn();
    render(<ClaudeImageThumb image={IMAGE} onOpen={onOpen} />);
    const thumb = await screen.findByRole('button', { name: 'Open image' });

    const notCancelled = fireEvent.contextMenu(thumb);

    expect(notCancelled).toBe(false);
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('"Copy image" from a thumbnail puts the picture on the clipboard and says so', async () => {
    render(<ClaudeImageThumb image={IMAGE} />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'Open image' }));

    await act(async () => {
      fireEvent.click(screen.getByText('Copy image'));
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(OBJECT_URL);
    expect(writeMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toBe('Image copied');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('"Save image" from a thumbnail downloads it under its file name', async () => {
    render(<ClaudeImageThumb image={IMAGE} name="screenshot.png" />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'Open image screenshot.png' }));

    await act(async () => {
      fireEvent.click(screen.getByText('Save image'));
    });

    expect(downloads).toEqual([{ href: OBJECT_URL, download: 'screenshot.png' }]);
  });

  it('an unnamed picture saves as a timestamped .png; Copy location is not offered for page-local bytes', async () => {
    render(<ClaudeImageThumb image={IMAGE} />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'Open image' }));

    expect(screen.queryByText('Copy location')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByText('Save image'));
    });

    expect(downloads).toHaveLength(1);
    expect(downloads[0].download).toMatch(/^image-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.png$/);
  });

  it('the zoomed picture opens the same menu, and using it leaves the lightbox open', async () => {
    const onClose = vi.fn();
    render(<ClaudeImageLightbox image={IMAGE} caption="diagram.png" onClose={onClose} />);
    const img = await screen.findByRole('img', { name: 'diagram.png' });

    fireEvent.contextMenu(img);
    await act(async () => {
      fireEvent.click(screen.getByText('Save image'));
    });

    expect(downloads).toEqual([{ href: OBJECT_URL, download: 'diagram.png' }]);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('dismissing the menu over the lightbox closes only the menu', async () => {
    const onClose = vi.fn();
    render(<ClaudeImageLightbox image={IMAGE} onClose={onClose} />);
    fireEvent.contextMenu(await screen.findByRole('img', { name: 'Attached image' }));

    fireEvent.click(screen.getByTestId('image-context-menu-backdrop'));

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  });
});
