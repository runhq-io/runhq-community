/**
 * `Content-Disposition` for a download, and the name back out of it.
 *
 * An HTTP header value is a ByteString: one byte per character. Interpolating a
 * filename into `attachment; filename="…"` therefore works only while the name
 * is ASCII — the moment it holds Korean, an accent or an emoji, the server
 * throws before a byte is sent:
 *
 *   TypeError: Cannot convert argument to a ByteString because the character at
 *   index 24 has a value of 51069 which is greater than 255.
 *
 * (undici, i.e. `new Response(…)`; Node's `res.setHeader` throws
 * `ERR_INVALID_CHAR` at the same point.) A raw name is also how a `"` in a
 * filename closes the quoted string early and puts the rest of the name where
 * header parameters go.
 *
 * RFC 6266 §4.1 answers both: send an ASCII `filename` for clients that only
 * understand that, and a `filename*` holding the real name in the RFC 5987
 * encoding — `UTF-8''` plus percent-encoded bytes, which are all ASCII. Every
 * current browser, and {@link filenameFromContentDisposition} here, prefers
 * `filename*`.
 *
 * Shared because both servers serve downloads (`server/` in the cloud
 * workspace, `@runhq/local-server` on a local machine) and the client reads the
 * name back to save the blob under — three places that must agree on the
 * encoding.
 */

/** The characters `encodeURIComponent` leaves raw although RFC 5987's
 * `attr-char` does not include them. */
const NOT_ATTR_CHAR = /['()*!]/g;

/**
 * The name as an RFC 5987 ext-value body: percent-encoded UTF-8.
 *
 * `encodeURIComponent` is the right base but leaves `!'()*` unescaped, and none
 * of those is an `attr-char`, so they are encoded here too.
 */
function rfc5987Encode(name: string): string {
  return encodeURIComponent(name).replace(
    NOT_ATTR_CHAR,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The ASCII stand-in a client without `filename*` support gets: printable ASCII
 * only, with every run of anything else — non-ASCII, control characters, and
 * the `"` and `\` that a quoted string cannot hold — folded into one `_`.
 *
 * It is deliberately an approximation. It is never the only name sent: when it
 * differs from the real one, `filename*` carries the real one alongside it.
 */
function asciiFallback(name: string): string {
  // One `_` per RUN, so a name that is mostly Korean does not come back as a
  // row of underscores. Runs of `_` the name already held are left alone —
  // folding nothing must leave the name identical, which is what tells
  // {@link contentDispositionAttachment} that no `filename*` is needed.
  const folded = name.replace(/(?:["\\]|[^\x20-\x7e])+/g, '_');
  if (folded === name) return name;
  const collapsed = folded.replace(/_+/g, '_');
  return collapsed === '_' ? 'download' : collapsed;
}

/**
 * `Content-Disposition` for serving `filename` as a download.
 *
 * A name that ASCII already holds exactly gets the plain, familiar form; any
 * other name gets the fallback plus `filename*`.
 */
export function contentDispositionAttachment(filename: string): string {
  const name = basename(filename);
  if (!name) return 'attachment; filename="download"';
  const fallback = asciiFallback(name);
  const header = `attachment; filename="${fallback}"`;
  return fallback === name ? header : `${header}; filename*=UTF-8''${rfc5987Encode(name)}`;
}

/** Decode one percent-encoded ext-value body, or null if it is malformed. */
function decodeExtValue(value: string, charset: string): string | null {
  const lower = charset.toLowerCase();
  if (lower !== 'utf-8' && lower !== 'iso-8859-1') return null;
  try {
    // ISO-8859-1 is byte-per-character, so the same percent decoding applies
    // once each escape is read as a single Latin-1 code point.
    return lower === 'utf-8'
      ? decodeURIComponent(value)
      : value.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  } catch {
    return null;
  }
}

/**
 * The filename a `Content-Disposition` header names, preferring `filename*`
 * (the only parameter that can carry a non-ASCII name) over `filename`.
 *
 * Returns null when the header is absent or names nothing usable, so a caller
 * can fall back to a name it already knows. Any directory part is dropped: the
 * result is used as a download name, and `../` in one is never wanted.
 */
export function filenameFromContentDisposition(header: string | null | undefined): string | null {
  if (!header) return null;

  const extended = /;\s*filename\*\s*=\s*([^']*)'([^']*)'([^;\s]+)/i.exec(header);
  if (extended) {
    const decoded = decodeExtValue(extended[3], extended[1]);
    const name = decoded && basename(decoded);
    if (name) return name;
  }

  // `filename="…"` — a quoted string, in which `\` escapes the next character.
  const quoted = /;\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header);
  if (quoted) {
    const name = basename(quoted[1].replace(/\\(.)/g, '$1'));
    if (name) return name;
  }

  // `filename=token` — unquoted, so it ends at the first separator.
  const token = /;\s*filename\s*=\s*([^";\s]+)/i.exec(header);
  if (token) {
    const name = basename(token[1]);
    if (name) return name;
  }

  return null;
}

/** The last path segment, with `.`/`..` refused outright. */
function basename(name: string): string | null {
  const last = name.split(/[/\\]/).pop() ?? '';
  return last === '' || last === '.' || last === '..' ? null : last;
}
