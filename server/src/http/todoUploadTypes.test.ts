import { describe, it, expect } from 'vitest';
import { servedUploadType, storedUploadExtension } from './todoUploadTypes.js';

describe('storedUploadExtension', () => {
  it("keeps the client's own extension", () => {
    expect(storedUploadExtension('text/html', 'RunHQ App.html')).toBe('html');
    expect(storedUploadExtension('', 'notes.MD')).toBe('md');
    expect(storedUploadExtension('application/octet-stream', 'mockup.fig')).toBe('fig');
  });

  it("falls back to the MIME's extension when the name has none", () => {
    expect(storedUploadExtension('image/jpeg')).toBe('jpg');
    expect(storedUploadExtension('image/png', 'image')).toBe('png');
    expect(storedUploadExtension('image/heic', '.bashrc')).toBe('heic');
  });

  it('never puts an unsafe extension on disk', () => {
    expect(storedUploadExtension('application/x-unknown', 'a.p/../hp')).toBe('bin');
    expect(storedUploadExtension('application/x-unknown', 'evil.ph p')).toBe('bin');
    expect(storedUploadExtension('application/x-unknown')).toBe('bin');
  });
});

describe('servedUploadType', () => {
  it('serves raster images and media inline with their own MIME', () => {
    expect(servedUploadType('img-1-a.png')).toMatchObject({
      contentType: 'image/png',
      headers: { 'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff' },
    });
    expect(servedUploadType('file-1-a.MP4').contentType).toBe('video/mp4');
  });

  it.each(['html', 'htm', 'svg', 'js', 'css', 'xml', 'json', 'pdf', 'bin', ''])(
    'serves .%s as a sandboxed download that cannot run script from our origin',
    (ext) => {
      const served = servedUploadType(ext ? `file-1-a.${ext}` : 'file-1-a');
      expect(served.contentType).toBe('application/octet-stream');
      expect(served.headers).toMatchObject({
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
      });
    },
  );
});
