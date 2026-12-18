// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AttachmentLightbox } from './TodoView';
import { pushEscape, popEscape, __resetEscapeStackForTest } from './TodoModalShell';

describe('AttachmentLightbox Escape behavior', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    __resetEscapeStackForTest();
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    if (container.parentNode) container.parentNode.removeChild(container);
    __resetEscapeStackForTest();
  });

  it('Escape closes only the lightbox when stacked over a parent modal handler', () => {
    const outerModalOnClose = vi.fn();
    const lightboxOnClose = vi.fn();

    // Simulate the task modal already registering its Escape handler (TodoModalShell does this)
    pushEscape(outerModalOnClose);

    const attachment = {
      id: 'a1',
      filename: 'img-test.png',
      mimeType: 'image/png',
      url: 'https://example.com/test.png',
    } as any;

    act(() => {
      root.render(<AttachmentLightbox attachment={attachment} onClose={lightboxOnClose} />);
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(lightboxOnClose).toHaveBeenCalledTimes(1);
    expect(outerModalOnClose).not.toHaveBeenCalled();
  });

  it('after lightbox unmounts, parent modal handler receives subsequent Escape', () => {
    const outerModalOnClose = vi.fn();
    const lightboxOnClose = vi.fn();

    pushEscape(outerModalOnClose);

    const attachment = {
      id: 'a1',
      filename: 'img-test.png',
      mimeType: 'image/png',
      url: 'https://example.com/test.png',
    } as any;

    act(() => {
      root.render(<AttachmentLightbox attachment={attachment} onClose={lightboxOnClose} />);
    });
    act(() => {
      root.render(<></>);
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(lightboxOnClose).not.toHaveBeenCalled();
    expect(outerModalOnClose).toHaveBeenCalledTimes(1);
  });
});
