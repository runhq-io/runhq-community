import { describe, it, expect } from 'vitest';
import {
  contentDispositionAttachment,
  filenameFromContentDisposition,
} from './contentDisposition.js';

/** The name from the bug report that started this: an .xlsx with a Korean stem. */
const KOREAN = 'DB읽기전용_전환대상_조사결과.xlsx';

describe('contentDispositionAttachment', () => {
  it('leaves a plain ASCII name in the familiar form', () => {
    expect(contentDispositionAttachment('report.csv')).toBe('attachment; filename="report.csv"');
  });

  it('keeps an ASCII name EXACTLY, underscores and all', () => {
    // Folding nothing must change nothing — otherwise every underscored name
    // would grow a needless `filename*`.
    expect(contentDispositionAttachment('a__b -(1).tar.gz')).toBe(
      'attachment; filename="a__b -(1).tar.gz"',
    );
  });

  it('carries a Korean name in filename*, with an ASCII fallback beside it', () => {
    expect(contentDispositionAttachment(KOREAN)).toBe(
      `attachment; filename="DB_.xlsx"; filename*=UTF-8''${encodeURIComponent(KOREAN)}`,
    );
  });

  it('produces a header value that is pure ASCII — what a header can hold', () => {
    for (const name of [KOREAN, 'café ☕.txt', '日本語のファイル.pdf', '🎉.zip']) {
      const header = contentDispositionAttachment(name);
      expect(header).toMatch(/^[\x20-\x7e]*$/);
      // …and a real Headers object accepts it (the check that actually failed).
      expect(() => new Headers({ 'Content-Disposition': header })).not.toThrow();
    }
  });

  it('never lets a quote break out of the quoted string', () => {
    expect(contentDispositionAttachment('we"ird.txt')).toBe(
      `attachment; filename="we_ird.txt"; filename*=UTF-8''we%22ird.txt`,
    );
  });

  it('treats a backslash as a path separator (local-server runs on Windows)', () => {
    expect(contentDispositionAttachment('C:\\Users\\me\\report.csv')).toBe(
      'attachment; filename="report.csv"',
    );
  });

  it('strips control characters, so a name can never inject a header', () => {
    const header = contentDispositionAttachment('evil\r\nX-Injected: 1.txt');
    expect(header).toBe(
      `attachment; filename="evil_X-Injected: 1.txt"; filename*=UTF-8''evil%0D%0AX-Injected%3A%201.txt`,
    );
    expect(header).not.toContain('\n');
  });

  it('percent-encodes the characters encodeURIComponent spares but RFC 5987 forbids', () => {
    // `!'()*` are not attr-chars; leaving them raw makes the ext-value invalid.
    const header = contentDispositionAttachment("의견'(1)*!.txt");
    expect(header).toContain("filename*=UTF-8''");
    expect(header.split("UTF-8''")[1]).toBe('%EC%9D%98%EA%B2%AC%27%281%29%2A%21.txt');
  });

  it('serves only the last path segment', () => {
    expect(contentDispositionAttachment('/srv/docs/report.csv')).toBe(
      'attachment; filename="report.csv"',
    );
  });

  it('falls back to a usable name when there is nothing to use', () => {
    expect(contentDispositionAttachment('')).toBe('attachment; filename="download"');
    expect(contentDispositionAttachment('..')).toBe('attachment; filename="download"');
  });
});

describe('filenameFromContentDisposition', () => {
  it('round-trips every name through the header it built', () => {
    for (const name of [KOREAN, 'report.csv', 'café ☕.txt', 'we"ird.txt', "a'b(1).zip"]) {
      expect(filenameFromContentDisposition(contentDispositionAttachment(name))).toBe(name);
    }
  });

  it('prefers filename* over the lossy ASCII fallback', () => {
    const header = `attachment; filename="DB_.xlsx"; filename*=UTF-8''${encodeURIComponent(KOREAN)}`;
    expect(filenameFromContentDisposition(header)).toBe(KOREAN);
  });

  it('reads a plain quoted filename', () => {
    expect(filenameFromContentDisposition('attachment; filename="notes v2.txt"')).toBe(
      'notes v2.txt',
    );
  });

  it('reads an unquoted token', () => {
    expect(filenameFromContentDisposition('attachment; filename=notes.txt')).toBe('notes.txt');
  });

  it('unescapes a backslash-escaped quote', () => {
    expect(filenameFromContentDisposition('attachment; filename="a\\"b.txt"')).toBe('a"b.txt');
  });

  it('reads ISO-8859-1 ext-values too', () => {
    expect(filenameFromContentDisposition("attachment; filename*=iso-8859-1''caf%E9.txt")).toBe(
      'café.txt',
    );
  });

  it('falls back to `filename` when filename* is unusable', () => {
    // A charset nothing can decode, and a truncated escape.
    expect(
      filenameFromContentDisposition(`attachment; filename="a.txt"; filename*=Shift_JIS''%82%A0`),
    ).toBe('a.txt');
    expect(filenameFromContentDisposition(`attachment; filename="a.txt"; filename*=UTF-8''%E3%81`)).toBe(
      'a.txt',
    );
  });

  it('drops any directory part, so a name can never point out of the folder', () => {
    expect(filenameFromContentDisposition('attachment; filename="../../etc/passwd"')).toBe(
      'passwd',
    );
    expect(filenameFromContentDisposition(`attachment; filename*=UTF-8''..%2F..%2Fx.txt`)).toBe(
      'x.txt',
    );
  });

  it('returns null when there is no name to read', () => {
    expect(filenameFromContentDisposition(null)).toBeNull();
    expect(filenameFromContentDisposition(undefined)).toBeNull();
    expect(filenameFromContentDisposition('inline')).toBeNull();
    expect(filenameFromContentDisposition('attachment')).toBeNull();
    expect(filenameFromContentDisposition('attachment; filename=".."')).toBeNull();
  });
});
