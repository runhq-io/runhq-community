/**
 * Copy plain text to the system clipboard.
 *
 * Returns true on success, false on any failure (unsupported API, insecure
 * context, permission denied) so callers can surface feedback without
 * try/catch.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy text that is still being worked out — a link the cloud has yet to mint.
 *
 * Safari only lets a page write the clipboard synchronously inside the click
 * that asked for it, so the text is handed to ClipboardItem as an unresolved
 * promise (the same reason copyImageToClipboard does). Where ClipboardItem
 * can't take it, the text is awaited and written with writeText. A null text
 * means there is nothing to copy: false, and the clipboard is left alone.
 */
export async function copyPendingTextToClipboard(text: Promise<string | null>): Promise<boolean> {
  const settled = text.catch(() => null);
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    const blob = settled.then((t) => {
      if (t === null) throw new Error('nothing to copy');
      return new Blob([t], { type: 'text/plain' });
    });
    blob.catch(() => { /* reported below */ });
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      return true;
    } catch {
      // Nothing to copy, or a browser whose ClipboardItem refuses a promise —
      // the latter still gets the text through writeText below.
    }
  }
  const resolved = await settled;
  return resolved === null ? false : copyTextToClipboard(resolved);
}

/**
 * Copy an image (referenced by URL — an in-memory `blob:` URL, a data URL, or
 * a same/cross-origin server URL the page can already read) to the system
 * clipboard as an actual image, so it can be pasted into other apps without
 * opening the original first.
 *
 * A URL the page can display but not read (a presigned storage link without
 * CORS headers) cannot be copied this way — fetch its bytes from somewhere the
 * page may read and use copyImageBlobToClipboard.
 *
 * Returns true on success, false on any failure (unsupported API, fetch error,
 * permission denied) so callers can surface feedback without try/catch.
 */
export async function copyImageToClipboard(src: string): Promise<boolean> {
  if (!canWriteImages()) return false;
  return copyImageBlobToClipboard(fetch(src).then((res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
  }));
}

/**
 * Copy an image whose bytes are still on their way to the system clipboard.
 *
 * The async Clipboard API only accepts `image/png` for images across shipping
 * browsers, so non-PNG sources are transcoded through a canvas. The blob is
 * handed to ClipboardItem as an unresolved promise — required on Safari, where
 * `clipboard.write()` must be called synchronously within the user gesture, so
 * call this from the click itself and pass the fetch, not its awaited result.
 *
 * Returns true on success, false on any failure (unsupported API, a rejected
 * `image`, permission denied).
 */
export async function copyImageBlobToClipboard(image: Promise<Blob>): Promise<boolean> {
  // Settle the caller's promise either way so a rejection never goes unhandled.
  image.catch(() => { /* reported via write() */ });
  if (!canWriteImages()) return false;
  const pngBlob = image.then((blob) => (blob.type === 'image/png' ? blob : transcodeToPng(blob)));
  // Swallow the inner rejection so a fetch/transcode failure surfaces only
  // through clipboard.write() below, never as an unhandled promise rejection.
  pngBlob.catch(() => { /* reported via write() */ });
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return true;
  } catch {
    return false;
  }
}

function canWriteImages(): boolean {
  return typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write;
}

async function transcodeToPng(blob: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas unavailable');
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(b => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png')
    );
  } finally {
    bitmap.close();
  }
}
