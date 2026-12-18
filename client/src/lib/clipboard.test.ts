// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { copyImageBlobToClipboard, copyImageToClipboard, copyPendingTextToClipboard } from './clipboard';

// Minimal ClipboardItem stand-in (jsdom has none) that records what it was given.
class FakeClipboardItem {
  items: Record<string, Blob | Promise<Blob>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.items = items;
  }
}

describe('copyImageToClipboard', () => {
  let writeMock: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    // Per spec, clipboard.write() resolves the blob promises inside each
    // ClipboardItem — a fetch/transcode failure surfaces as a write rejection.
    writeMock = vi.fn(async (items: FakeClipboardItem[]) => {
      for (const item of items) await Promise.all(Object.values(item.items));
    });
    (globalThis as any).ClipboardItem = FakeClipboardItem;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      value: { write: writeMock },
      configurable: true,
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete (globalThis as any).ClipboardItem;
    delete (globalThis.navigator as any).clipboard;
  });

  it('writes a PNG blob to the clipboard and resolves true', async () => {
    const pngBlob = new Blob(['png-bytes'], { type: 'image/png' });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(pngBlob) }) as any;

    const ok = await copyImageToClipboard('blob:http://localhost/abc');

    expect(ok).toBe(true);
    expect(writeMock).toHaveBeenCalledTimes(1);
    const item = writeMock.mock.calls[0][0][0] as FakeClipboardItem;
    expect(item).toBeInstanceOf(FakeClipboardItem);
    await expect(item.items['image/png']).resolves.toBe(pngBlob);
  });

  it('resolves false when the clipboard write is rejected (e.g. permission denied)', async () => {
    const pngBlob = new Blob(['png-bytes'], { type: 'image/png' });
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(pngBlob) }) as any;
    writeMock.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));

    await expect(copyImageToClipboard('blob:http://localhost/abc')).resolves.toBe(false);
  });

  it('resolves false when the image fetch fails', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('network error')) as any;

    await expect(copyImageToClipboard('blob:http://localhost/gone')).resolves.toBe(false);
  });

  it('resolves false when the async Clipboard API is unavailable', async () => {
    delete (globalThis as any).ClipboardItem;

    await expect(copyImageToClipboard('blob:http://localhost/abc')).resolves.toBe(false);
    expect(writeMock).not.toHaveBeenCalled();
  });
});

describe('copyImageBlobToClipboard', () => {
  let writeMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeMock = vi.fn(async (items: FakeClipboardItem[]) => {
      for (const item of items) await Promise.all(Object.values(item.items));
    });
    (globalThis as any).ClipboardItem = FakeClipboardItem;
    Object.defineProperty(globalThis.navigator, 'clipboard', { value: { write: writeMock }, configurable: true });
  });

  afterEach(() => {
    delete (globalThis as any).ClipboardItem;
    delete (globalThis.navigator as any).clipboard;
  });

  it('writes the bytes a pending fetch delivers, handing ClipboardItem the promise synchronously', async () => {
    const pngBlob = new Blob(['png-bytes'], { type: 'image/png' });
    let deliver!: (b: Blob) => void;
    const pending = new Promise<Blob>((resolve) => { deliver = resolve; });

    const copied = copyImageBlobToClipboard(pending);
    // write() is called before the bytes arrive (Safari's user-gesture rule).
    expect(writeMock).toHaveBeenCalledTimes(1);
    deliver(pngBlob);

    await expect(copied).resolves.toBe(true);
    const item = writeMock.mock.calls[0][0][0] as FakeClipboardItem;
    await expect(item.items['image/png']).resolves.toBe(pngBlob);
  });

  it('resolves false when the bytes never come', async () => {
    await expect(copyImageBlobToClipboard(Promise.reject(new Error('HTTP 502')))).resolves.toBe(false);
  });
});

describe('copyPendingTextToClipboard', () => {
  let writeMock: ReturnType<typeof vi.fn>;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeMock = vi.fn(async (items: FakeClipboardItem[]) => {
      for (const item of items) await Promise.all(Object.values(item.items));
    });
    writeText = vi.fn(async () => {});
    (globalThis as any).ClipboardItem = FakeClipboardItem;
    Object.defineProperty(globalThis.navigator, 'clipboard', { value: { write: writeMock, writeText }, configurable: true });
  });

  afterEach(() => {
    delete (globalThis as any).ClipboardItem;
  });

  it('starts the clipboard write at once, with the text still pending (Safari keeps the click)', async () => {
    let resolveText!: (t: string) => void;
    const pending = copyPendingTextToClipboard(new Promise<string | null>((r) => { resolveText = r; }));
    expect(writeMock).toHaveBeenCalledTimes(1);
    resolveText('https://app.example.com/job/AbCdEf1234');
    expect(await pending).toBe(true);
    const blob = await (writeMock.mock.calls[0][0][0] as FakeClipboardItem).items['text/plain'];
    expect(await (blob as Blob).text()).toBe('https://app.example.com/job/AbCdEf1234');
    expect(writeText).not.toHaveBeenCalled();
  });

  it('copies nothing when there turns out to be no text', async () => {
    expect(await copyPendingTextToClipboard(Promise.resolve(null))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('falls back to writeText where ClipboardItem refuses a promise', async () => {
    writeMock.mockRejectedValue(new TypeError('promises not supported'));
    expect(await copyPendingTextToClipboard(Promise.resolve('hello'))).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('awaits and uses writeText where there is no ClipboardItem', async () => {
    delete (globalThis as any).ClipboardItem;
    expect(await copyPendingTextToClipboard(Promise.resolve('hello'))).toBe(true);
    expect(writeMock).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledWith('hello');
  });
});
