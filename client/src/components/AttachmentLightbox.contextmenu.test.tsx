// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AttachmentLightbox } from './TodoView';
import { __resetEscapeStackForTest } from './TodoModalShell';

class FakeClipboardItem {
  items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
}

const attachment = {
  id: 'a1',
  filename: 'img-test.png',
  mimeType: 'image/png',
  url: 'https://example.com/test.png',
} as any;

function findButtonByText(text: string): HTMLButtonElement | null {
  return (
    Array.from(document.body.querySelectorAll('button')).find(b =>
      b.textContent?.includes(text)
    ) ?? null
  );
}

describe('AttachmentLightbox right-click context menu', () => {
  let container: HTMLDivElement;
  let root: Root;
  let writeMock: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    __resetEscapeStackForTest();
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    writeMock = vi.fn().mockResolvedValue(undefined);
    (globalThis as any).ClipboardItem = FakeClipboardItem;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { write: writeMock },
      configurable: true,
    });
    const pngBlob = new Blob(['png-bytes'], { type: 'image/png' });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(pngBlob) }) as any;
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    if (container.parentNode) container.parentNode.removeChild(container);
    __resetEscapeStackForTest();
    globalThis.fetch = originalFetch;
    delete (globalThis as any).ClipboardItem;
    delete (globalThis.navigator as any).clipboard;
  });

  function renderLightbox(onClose = vi.fn()) {
    act(() => {
      root.render(<AttachmentLightbox attachment={attachment} onClose={onClose} />);
    });
    return onClose;
  }

  function rightClickImage() {
    const img = document.body.querySelector('img');
    expect(img).toBeTruthy();
    act(() => {
      img!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
      );
    });
  }

  it('right-clicking the previewed image opens a menu with "Copy image"', () => {
    renderLightbox();
    expect(findButtonByText('Copy image')).toBeNull();

    rightClickImage();

    expect(findButtonByText('Copy image')).toBeTruthy();
  });

  it('right-clicking does not close the lightbox', () => {
    const onClose = renderLightbox();
    rightClickImage();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('"Copy image" writes the image to the clipboard and shows confirmation', async () => {
    renderLightbox();
    rightClickImage();

    const copyBtn = findButtonByText('Copy image')!;
    await act(async () => {
      copyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(writeMock).toHaveBeenCalledTimes(1);
    const item = writeMock.mock.calls[0][0][0] as FakeClipboardItem;
    expect(item).toBeInstanceOf(FakeClipboardItem);
    expect(document.body.textContent).toContain('Image copied');
    // Menu closed after the action
    expect(findButtonByText('Copy image')).toBeNull();
  });

  it('shows a failure notice when the clipboard write is rejected', async () => {
    writeMock.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    renderLightbox();
    rightClickImage();

    const copyBtn = findButtonByText('Copy image')!;
    await act(async () => {
      copyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(document.body.textContent).toContain('Copy failed');
  });

  it('copies a stored attachment from the workspace, never by fetching its presigned storage link', async () => {
    // A widget-reported screenshot: its url is a presigned R2 link the bucket
    // sends no CORS headers for, so fetch(url) from the app is refused.
    const stored = {
      filename: 'px-1.png',
      mimeType: 'image/png',
      storageProvider: 'r2',
      storageKey: 'servers/ws_1/workspace-tasks/px-1.png',
      canonicalAttachmentId: 'att_42',
      url: 'https://bucket.r2.cloudflarestorage.com/servers/ws_1/workspace-tasks/px-1.png?X-Amz-Signature=x',
    } as any;
    const bytes = new Blob(['png-bytes'], { type: 'image/png' });
    const fetchAttachmentBlob = vi.fn().mockResolvedValue(bytes);
    (window as any).server = { todos: { fetchAttachmentBlob } };
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as any;
    act(() => {
      root.render(<AttachmentLightbox attachment={stored} todoId="todo_7" onClose={vi.fn()} />);
    });
    rightClickImage();

    await act(async () => {
      findButtonByText('Copy image')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(fetchAttachmentBlob).toHaveBeenCalledWith('todo_7', 'att_42');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const item = writeMock.mock.calls[0][0][0] as FakeClipboardItem;
    await expect(item.items['image/png']).resolves.toBe(bytes);
    expect(document.body.textContent).toContain('Image copied');
    delete (window as any).server;
  });

  it('clicking elsewhere dismisses the menu without closing the lightbox', () => {
    const onClose = renderLightbox();
    rightClickImage();
    expect(findButtonByText('Copy image')).toBeTruthy();

    // The menu renders a fixed click-catcher overlay as the previous sibling of the menu itself
    const overlay = findButtonByText('Copy image')!.parentElement!.previousElementSibling!;
    act(() => {
      overlay.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });

    expect(findButtonByText('Copy image')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
