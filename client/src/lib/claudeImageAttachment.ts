/**
 * Turning a file the user picked into the image block the composer sends.
 *
 * ## Why the picture is downscaled first
 *
 * What the composer sends is what everything downstream has to carry: the CLI
 * writes it into its `.jsonl` transcript verbatim, the server holds it in the
 * replay buffer, and every reconnect ships it again — to a phone, over the
 * public internet. A modern screenshot is 3–8 MB, and none of that size buys
 * anything: the Anthropic API resizes anything past ~1568px on its long edge
 * before the model ever sees it, and this UI draws the result at 280px.
 *
 * So the size is bounded at the source, where the original still exists and a
 * proper resample is possible. The alternative — sending it whole and dealing
 * with the size later — cannot end well: base64 has no meaningful truncation,
 * so a transcript that is over budget can only drop the picture entirely.
 *
 * A picture already small enough is passed through untouched: re-encoding a
 * 90 KB PNG of a code snippet would only make it blurrier.
 */

/** The long edge the API itself works at; past this, detail is discarded anyway. */
export const MAX_IMAGE_EDGE = 1568;

/**
 * Base64 ceiling for a passed-through image. Comfortably under the server's
 * per-image replay cap (1.5 M chars), so anything sent from here survives a
 * reload intact.
 */
export const MAX_PASSTHROUGH_BASE64_CHARS = 1_000_000;

/** What the server accepts (`sanitizeUserContent`), and what a canvas can emit. */
const ENCODABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);
const SENDABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export interface PreparedImage {
  mediaType: string;
  /** Base64, no data-URI prefix — the shape an Anthropic image block wants. */
  data: string;
}

/**
 * The size a picture should be resampled to: the same aspect ratio, with the
 * long edge capped. Never enlarges — upscaling adds bytes and no detail.
 */
export function targetSize(
  width: number,
  height: number,
  maxEdge: number = MAX_IMAGE_EDGE,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge || longest === 0) return { width, height };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** True when a picture can go as-is: small enough on both counts, and a type we may send. */
export function canSendAsIs(args: { width: number; height: number; base64Chars: number; mediaType: string }): boolean {
  return (
    SENDABLE.has(args.mediaType) &&
    Math.max(args.width, args.height) <= MAX_IMAGE_EDGE &&
    args.base64Chars <= MAX_PASSTHROUGH_BASE64_CHARS
  );
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the image'));
    reader.readAsDataURL(blob);
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Re-encode at the target size. WebP first (much smaller than PNG for a
 * screenshot, and sharper than JPEG on text); a browser that cannot write it
 * silently hands back a PNG, which is checked for rather than assumed.
 */
async function encode(bitmap: ImageBitmap, size: { width: number; height: number }): Promise<PreparedImage | null> {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0, size.width, size.height);
  for (const [type, quality] of [['image/webp', 0.92], ['image/jpeg', 0.9]] as const) {
    const blob = await canvasToBlob(canvas, type, quality);
    if (!blob || !ENCODABLE.has(blob.type)) continue;
    return { mediaType: blob.type, data: await blobToBase64(blob) };
  }
  return null;
}

/**
 * Read a picked file into a sendable image block, downscaling when it would
 * otherwise be larger than anything can use.
 *
 * Every failure mode falls back to the original bytes rather than refusing the
 * attachment: a browser without `createImageBitmap`, a canvas that will not
 * encode, an animated GIF small enough to keep whole. The composer's own size
 * limit is the backstop.
 */
export async function prepareImageAttachment(file: File): Promise<PreparedImage> {
  const original: PreparedImage = { mediaType: file.type, data: await blobToBase64(file) };
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return original;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return original;
  }
  try {
    if (canSendAsIs({ width: bitmap.width, height: bitmap.height, base64Chars: original.data.length, mediaType: file.type })) {
      return original;
    }
    const encoded = await encode(bitmap, targetSize(bitmap.width, bitmap.height));
    // Re-encoding a small PNG can come out bigger than it went in; keep whichever
    // is actually smaller, as long as the original is a type we may send.
    if (!encoded) return original;
    if (SENDABLE.has(file.type) && original.data.length <= encoded.data.length) return original;
    return encoded;
  } finally {
    bitmap.close?.();
  }
}
