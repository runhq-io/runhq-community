// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openImageInNewTab } from './openImage';

describe('openImageInNewTab', () => {
  const originalOpen = window.open;
  afterEach(() => { window.open = originalOpen; });

  function fakeTab() {
    const document_ = document.implementation.createHTMLDocument('');
    const tab = { document: document_, opener: window as unknown };
    const open = vi.fn().mockReturnValue(tab);
    window.open = open as unknown as typeof window.open;
    return { open, tab, document: document_ };
  }

  it.each([
    'blob:http://localhost/0b6f-svg',
    'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
  ])('shows in-page bytes (%s) in an <img> on a blank tab, never as the tab\'s address', (src) => {
    const { open, tab, document: doc } = fakeTab();
    openImageInNewTab(src);
    expect(open).toHaveBeenCalledWith('', '_blank');
    expect(doc.body.children).toHaveLength(1);
    expect(doc.querySelector('img')?.getAttribute('src')).toBe(src);
    expect(tab.opener).toBeNull();
  });

  it('opens an http(s) picture at its own address with no handle back', () => {
    const { open } = fakeTab();
    openImageInNewTab('https://user-images.githubusercontent.com/1/a.png');
    expect(open).toHaveBeenCalledWith('https://user-images.githubusercontent.com/1/a.png', '_blank', 'noopener,noreferrer');
  });

  it.each(['javascript:alert(document.domain)', 'vbscript:x', 'file:///etc/passwd'])('opens nothing for %s', (src) => {
    const { open } = fakeTab();
    openImageInNewTab(src);
    expect(open).not.toHaveBeenCalled();
  });
});
