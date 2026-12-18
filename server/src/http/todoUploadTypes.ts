/**
 * What a task attachment is stored as, and how it is served back.
 *
 * Any file may be attached — a design export (`.html`), a spec (`.md`), a
 * config (`.json`), an archive. The XSS risk is not in accepting a file: it is
 * in a browser RENDERING it from the workspace's own origin.
 * `/api/todos/uploads/:filename` is unauthenticated (bare `<img src>`), so
 * serving is where the policy lives:
 *
 *  - INLINE types (raster images, audio, video) are served with their own MIME
 *    so `<img>` / `<audio>` / `<video>` can show them;
 *  - every other type is served as an opaque `application/octet-stream`
 *    download inside a CSP sandbox — an `.html` or `.svg` saves to disk and
 *    can never run script from our origin, even opened directly.
 *
 * `X-Content-Type-Options: nosniff` on every response stops the browser from
 * second-guessing either verdict.
 */

/** Extensions safe to render inline, with the MIME they are served as. */
const INLINE_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

/**
 * The extension to store an upload under when its name carries none (a pasted
 * screenshot, a data-URL upload): the conventional one for its MIME, `bin`
 * otherwise.
 */
const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/heic': 'heic', 'image/heif': 'heif',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg',
  'video/mp4': 'mp4', 'video/webm': 'webm',
  'application/pdf': 'pdf',
  'text/plain': 'txt', 'text/csv': 'csv', 'text/markdown': 'md', 'text/html': 'html',
  'application/json': 'json',
  'application/zip': 'zip', 'application/gzip': 'gz', 'application/x-tar': 'tar',
  'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

/** A filename extension we will put on disk: short, lowercase alphanumerics only. */
const SAFE_EXTENSION = /^[a-z0-9]{1,16}$/;

/**
 * The extension an upload is stored under. The client's own name wins — the
 * agent reads the stored file by path, and `RunHQ App.html` must stay an
 * `.html` (browsers report `''` or a guess as the MIME for many documents) —
 * then the MIME's conventional extension, then `bin`.
 */
export function storedUploadExtension(mimeType: string, originalName?: string): string {
  const dot = originalName?.lastIndexOf('.') ?? -1;
  const fromName = originalName && dot > 0 ? originalName.slice(dot + 1).toLowerCase() : '';
  if (SAFE_EXTENSION.test(fromName)) return fromName;
  return MIME_EXTENSIONS[mimeType.toLowerCase()] ?? 'bin';
}

export interface ServedUploadType {
  contentType: string;
  /** Extra headers beyond Content-Type / Content-Length / caching. */
  headers: Record<string, string>;
}

/** How a stored upload is served, decided by its stored extension alone. */
export function servedUploadType(filename: string): ServedUploadType {
  const dot = filename.lastIndexOf('.');
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  const inline = INLINE_MIMES[ext];
  if (inline) {
    return {
      contentType: inline,
      headers: { 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' },
    };
  }
  return {
    contentType: 'application/octet-stream',
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'attachment',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    },
  };
}
