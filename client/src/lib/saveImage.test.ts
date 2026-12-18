// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { imageFileName, saveImage } from './saveImage';

describe('imageFileName', () => {
  const NOW = new Date('2026-10-04T12:34:56.789Z');

  it('keeps a name that already has an extension', () => {
    expect(imageFileName('screenshot.jpeg', 'image/png', NOW)).toBe('screenshot.jpeg');
  });

  it('gives a bare name the extension of its type', () => {
    expect(imageFileName('diagram', 'image/webp', NOW)).toBe('diagram.webp');
    expect(imageFileName('photo', 'image/jpeg', NOW)).toBe('photo.jpg');
  });

  it('names an unnamed picture by time so saves never collide', () => {
    expect(imageFileName(null, 'image/png', NOW)).toBe('image-2026-10-04-12-34-56.png');
    expect(imageFileName('   ', 'image/gif', NOW)).toBe('image-2026-10-04-12-34-56.gif');
  });

  it('falls back to png for an unknown type', () => {
    expect(imageFileName('x', 'application/octet-stream', NOW)).toBe('x.png');
  });
});

describe('saveImage', () => {
  const originalFetch = globalThis.fetch;
  let clicks: Array<{ href: string; download: string }>;

  beforeEach(() => {
    // jsdom implements neither.
    URL.createObjectURL = vi.fn(() => 'blob:http://localhost/tmp');
    URL.revokeObjectURL = vi.fn();
    clicks = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, download: this.download });
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    delete (URL as any).createObjectURL;
    delete (URL as any).revokeObjectURL;
  });

  it('downloads a blob: picture as-is, named by its type, without revoking the URL the view still shows', async () => {
    const revoke = vi.mocked(URL.revokeObjectURL);
    globalThis.fetch = vi.fn().mockResolvedValue({ blob: () => Promise.resolve(new Blob(['x'], { type: 'image/jpeg' })) }) as any;

    await expect(saveImage('blob:http://localhost/abc', 'photo')).resolves.toBe(true);

    expect(clicks).toEqual([{ href: 'blob:http://localhost/abc', download: 'photo.jpg' }]);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('reads a data: URL type without fetching it', async () => {
    globalThis.fetch = vi.fn() as any;

    await expect(saveImage('data:image/gif;base64,R0lGOD', 'anim')).resolves.toBe(true);

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(clicks[0].download).toBe('anim.gif');
  });

  it('fetches a server URL into a temporary object URL (download= is ignored cross-origin) and revokes it later', async () => {
    vi.useFakeTimers();
    const create = vi.mocked(URL.createObjectURL);
    const revoke = vi.mocked(URL.revokeObjectURL);
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(new Blob(['x'], { type: 'image/png' })) }) as any;

    await expect(saveImage('https://cdn.example.com/a.png?sig=1', 'a.png')).resolves.toBe(true);

    expect(create).toHaveBeenCalledTimes(1);
    expect(clicks).toEqual([{ href: 'blob:http://localhost/tmp', download: 'a.png' }]);
    expect(revoke).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:http://localhost/tmp');
    vi.useRealTimers();
  });

  it('reports failure when the picture cannot be fetched', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, blob: () => Promise.resolve(new Blob()) }) as any;
    await expect(saveImage('https://cdn.example.com/gone.png')).resolves.toBe(false);

    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('network')) as any;
    await expect(saveImage('https://cdn.example.com/gone.png')).resolves.toBe(false);
    expect(clicks).toEqual([]);
  });
});
