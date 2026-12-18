/**
 * Save a picture to the user's disk — the app's own "Save image as…", for the
 * surfaces where the browser's context menu is suppressed (App.tsx cancels it
 * everywhere that isn't selectable text, and images never are).
 */

/** File extensions for the image types the chat surfaces carry. */
const EXTENSION_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
};

/**
 * The name a picture is saved under: its own name when it has one (given an
 * extension matching its type if it lacks one), otherwise a timestamped
 * `image-…` name so two saves never overwrite each other.
 */
export function imageFileName(name: string | null | undefined, mediaType: string | null | undefined, now: Date = new Date()): string {
  const ext = (mediaType && EXTENSION_BY_TYPE[mediaType.toLowerCase()]) || 'png';
  const trimmed = name?.trim();
  if (trimmed) return /\.[a-z0-9]{2,5}$/i.test(trimmed) ? trimmed : `${trimmed}.${ext}`;
  const stamp = now.toISOString().replace(/\.\d+Z$/, '').replace(/[:T]/g, '-');
  return `image-${stamp}.${ext}`;
}

/** How long a temporary object URL outlives the click that downloads it. */
const REVOKE_DELAY_MS = 40_000;

function clickDownload(href: string, fileName: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  a.rel = 'noreferrer';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * Download the picture at `src` under `name`.
 *
 * A `blob:` or `data:` URL is already local bytes the page owns, so it is
 * handed to the download as-is — and is NOT revoked here, because the view
 * that made it still shows it. Anything else is fetched into a Blob first:
 * the `download` attribute is ignored for cross-origin hrefs (the browser
 * would navigate instead of saving), and it's how the type is learned for
 * the extension. That temporary object URL is revoked after a delay rather
 * than on the next line — some browsers start reading it asynchronously
 * after `click()` returns (the same reason FileSaver.js defers it).
 *
 * Returns true once the download has been started, false if the bytes could
 * not be fetched.
 */
export async function saveImage(src: string, name?: string | null): Promise<boolean> {
  try {
    if (src.startsWith('blob:') || src.startsWith('data:')) {
      const mediaType = src.startsWith('data:')
        ? src.slice(5, src.indexOf(';'))
        : (await (await fetch(src)).blob()).type;
      clickDownload(src, imageFileName(name, mediaType));
      return true;
    }
    const response = await fetch(src);
    if (!response.ok) return false;
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    clickDownload(url, imageFileName(name, blob.type));
    window.setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
    return true;
  } catch {
    return false;
  }
}
