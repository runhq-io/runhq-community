/**
 * The composer's accept/reject decisions, away from the DOM.
 *
 * These limits are not ours to choose: they mirror what
 * `server/src/http/routes/chat.ts` will actually accept. A client list that
 * drifts WIDER than the server's does not make anything work — it just moves
 * the rejection to after the upload round-trip, by which point the user's file
 * is gone and all they get is a console error.
 */
import { describe, it, expect } from 'vitest';
import {
  acceptFiles,
  attachmentKindFor,
  filesFrom,
  ACCEPTED_FILE_EXTENSIONS,
  ACCEPTED_IMAGE_MIMES,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  type PendingAttachment,
} from './pendingAttachments';

const file = (name: string, type: string, size: number): File =>
  Object.defineProperty(new File([''], name, { type }), 'size', { value: size });

const ok = () => file('a.png', 'image/png', 1000);

const pending = (n: number): PendingAttachment[] =>
  Array.from({ length: n }, (_, i) => ({
    id: String(i), dataUrl: '', name: 'x', mimeType: 'image/png', size: 1, kind: 'image',
  }));

describe('the mirrored server limits', () => {
  it('matches server/src/http/routes/chat.ts exactly', () => {
    // ALLOWED_IMAGE_MIMES keys there are png/jpeg/jpg/gif/webp; the 10MB
    // ceiling is `buffer.length > 10 * 1024 * 1024`.
    expect([...ACCEPTED_IMAGE_MIMES].sort()).toEqual(
      ['image/gif', 'image/jpeg', 'image/jpg', 'image/png', 'image/webp'],
    );
    expect(MAX_ATTACHMENT_BYTES).toBe(10 * 1024 * 1024);
    // ALLOWED_FILE_MIMES keys there.
    expect([...ACCEPTED_FILE_EXTENSIONS].sort()).toEqual(
      ['csv', 'docx', 'json', 'log', 'md', 'pdf', 'pptx', 'txt', 'xlsx', 'yaml', 'yml', 'zip'],
    );
  });
});

describe('attachmentKindFor', () => {
  it('is an image by MIME type, a document by extension (whatever the browser says the type is), else nothing', () => {
    expect(attachmentKindFor({ name: 'shot.png', type: 'image/png' })).toBe('image');
    expect(attachmentKindFor({ name: 'notes.md', type: '' })).toBe('file');
    expect(attachmentKindFor({ name: 'Spec.PDF', type: 'application/octet-stream' })).toBe('file');
    expect(attachmentKindFor({ name: 'page.html', type: 'text/html' })).toBeNull();
    expect(attachmentKindFor({ name: 'README', type: 'text/plain' })).toBeNull();
  });
});

describe('acceptFiles', () => {
  it('accepts the image types the server actually allows', () => {
    const incoming = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].map((t) => file('x', t, 10));
    expect(acceptFiles([], incoming).accepted).toHaveLength(4);
  });

  it('tolerates the casing and parameters a browser may put on a MIME type', () => {
    const incoming = [file('a.png', 'IMAGE/PNG', 10), file('b.jpg', 'image/jpeg; charset=binary', 10)];
    expect(acceptFiles([], incoming).accepted).toHaveLength(2);
  });

  it('accepts a document the server allows, by its extension', () => {
    const { accepted, rejected } = acceptFiles([], [file('doc.pdf', 'application/pdf', 10), file('notes.md', '', 10)]);
    expect(accepted).toHaveLength(2);
    expect(rejected).toEqual([]);
  });

  it('rejects a type the server would 400 on, naming it', () => {
    const { accepted, rejected } = acceptFiles([], [file('page.html', 'text/html', 10)]);
    expect(accepted).toHaveLength(0);
    expect(rejected).toEqual([{ name: 'page.html', reason: 'type' }]);
  });

  it('rejects an image type the server does NOT allow, such as svg or bmp', () => {
    const { rejected } = acceptFiles([], [file('logo.svg', 'image/svg+xml', 10)]);
    expect(rejected).toEqual([{ name: 'logo.svg', reason: 'type' }]);
  });

  it('rejects a file with no type and no usable extension', () => {
    const { rejected } = acceptFiles([], [file('mystery', '', 10)]);
    expect(rejected).toEqual([{ name: 'mystery', reason: 'type' }]);
  });

  it('rejects over the server 10MB limit BEFORE uploading', () => {
    const { rejected } = acceptFiles([], [file('big.png', 'image/png', MAX_ATTACHMENT_BYTES + 1)]);
    expect(rejected).toEqual([{ name: 'big.png', reason: 'size' }]);
  });

  it('accepts exactly at the limit', () => {
    expect(acceptFiles([], [file('edge.png', 'image/png', MAX_ATTACHMENT_BYTES)]).accepted).toHaveLength(1);
  });

  it('rejects an empty file, which the server calls an empty image', () => {
    expect(acceptFiles([], [file('zero.png', 'image/png', 0)]).rejected)
      .toEqual([{ name: 'zero.png', reason: 'size' }]);
  });

  it('caps the total count across a batch, counting what is already attached', () => {
    const { accepted, rejected } = acceptFiles(pending(MAX_ATTACHMENTS - 1), [ok(), ok(), ok()]);
    expect(accepted).toHaveLength(1);
    expect(rejected.every((r) => r.reason === 'count')).toBe(true);
    expect(rejected).toHaveLength(2);
  });

  it('rejects everything once the message is already full', () => {
    const { accepted, rejected } = acceptFiles(pending(MAX_ATTACHMENTS), [ok()]);
    expect(accepted).toHaveLength(0);
    expect(rejected).toEqual([{ name: 'a.png', reason: 'count' }]);
  });

  it('does not let an unusable file eat a slot in the count budget', () => {
    // The bad file is rejected on type, so the good one still fits.
    const { accepted } = acceptFiles(pending(MAX_ATTACHMENTS - 1), [file('x.pdf', 'application/pdf', 1), ok()]);
    expect(accepted).toHaveLength(1);
  });

  it('keeps the good files from a mixed drop rather than rejecting the whole batch', () => {
    const { accepted, rejected } = acceptFiles([], [ok(), file('x.exe', 'application/octet-stream', 1)]);
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });

  it('is pure — it never mutates the list it was handed', () => {
    const existing = pending(2);
    acceptFiles(existing, [ok()]);
    expect(existing).toHaveLength(2);
  });
});

describe('filesFrom', () => {
  it('takes EVERY image, not just the first — the old paste handler broke after one', () => {
    const dt = { files: [ok(), ok(), ok()], items: [] } as unknown as DataTransfer;
    expect(filesFrom(dt)).toHaveLength(3);
  });

  it('ignores non-file drag payloads such as dragged text', () => {
    const dt = { files: [], items: [] } as unknown as DataTransfer;
    expect(filesFrom(dt)).toEqual([]);
  });

  it('falls back to the item list a paste event carries', () => {
    const f = ok();
    const dt = {
      files: [],
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'file', type: 'image/png', getAsFile: () => f },
      ],
    } as unknown as DataTransfer;
    expect(filesFrom(dt)).toEqual([f]);
  });

  it('does not double-count when the same drop exposes both files and items', () => {
    const f = ok();
    const dt = {
      files: [f],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => f }],
    } as unknown as DataTransfer;
    expect(filesFrom(dt)).toHaveLength(1);
  });

  it('survives a null dataTransfer', () => {
    expect(filesFrom(null)).toEqual([]);
  });

  it('does not filter by type — an unsupported drop must reach acceptFiles so the user is TOLD why', () => {
    const pdf = file('notes.pdf', 'application/pdf', 10);
    const dt = { files: [pdf], items: [] } as unknown as DataTransfer;
    expect(filesFrom(dt)).toEqual([pdf]);
  });
});
