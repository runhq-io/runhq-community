import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeUploadMarkers, parseUploadMarkers, resolveUploadImage } from './chatUploads.js';

describe('parseUploadMarkers', () => {
  it('reads kind, room and file from each marker, in order', () => {
    expect(parseUploadMarkers('see [chat-image:room1/img-1-ab.png] and [chat-file:room1/file-2-cd-notes.pdf] ok')).toEqual([
      { kind: 'image', channelId: 'room1', filename: 'img-1-ab.png' },
      { kind: 'file', channelId: 'room1', filename: 'file-2-cd-notes.pdf' },
    ]);
  });

  it('a legacy flat ref has no room', () => {
    expect(parseUploadMarkers('[chat-image:img-1.png]')).toEqual([{ kind: 'image', channelId: null, filename: 'img-1.png' }]);
  });

  it('plain text has none', () => {
    expect(parseUploadMarkers('no uploads here [chat-video:x]')).toEqual([]);
  });
});

describe('describeUploadMarkers', () => {
  it('replaces an image with [image] and a file with its uploaded name', () => {
    expect(describeUploadMarkers('look [chat-image:room1/img-1-ab.png] and [chat-file:room1/file-1700000000000-0badf00d-Q3 plan.pdf]'))
      .toBe('look [image] and [file: Q3 plan.pdf]');
  });

  it('leaves text without markers alone', () => {
    expect(describeUploadMarkers('hello <@u1>')).toBe('hello <@u1>');
  });
});

describe('resolveUploadImage', () => {
  it('resolves an existing image under the room\'s upload dir, typed by extension; nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-uploads-'));
    try {
      mkdirSync(join(dir, 'chat', 'uploads', 'room1'), { recursive: true });
      for (const f of ['a.png', 'b.JPG', 'c.jpeg', 'd.gif', 'e.webp', 'notes.pdf']) writeFileSync(join(dir, 'chat', 'uploads', 'room1', f), 'x');
      const at = (f: string) => join(dir, 'chat', 'uploads', 'room1', f);
      expect(resolveUploadImage(dir, 'room1', 'a.png')).toEqual({ path: at('a.png'), mediaType: 'image/png' });
      expect(resolveUploadImage(dir, 'room1', 'b.JPG')).toEqual({ path: at('b.JPG'), mediaType: 'image/jpeg' });
      expect(resolveUploadImage(dir, 'room1', 'c.jpeg')).toEqual({ path: at('c.jpeg'), mediaType: 'image/jpeg' });
      expect(resolveUploadImage(dir, 'room1', 'd.gif')).toEqual({ path: at('d.gif'), mediaType: 'image/gif' });
      expect(resolveUploadImage(dir, 'room1', 'e.webp')).toEqual({ path: at('e.webp'), mediaType: 'image/webp' });
      // Not an image the model takes; not there; not this room.
      expect(resolveUploadImage(dir, 'room1', 'notes.pdf')).toBeNull();
      expect(resolveUploadImage(dir, 'room1', 'gone.png')).toBeNull();
      expect(resolveUploadImage(dir, 'room2', 'a.png')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a filename that could leave the room\'s directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-uploads-'));
    try {
      mkdirSync(join(dir, 'chat', 'uploads', 'room1'), { recursive: true });
      writeFileSync(join(dir, 'secret.png'), 'x');
      expect(resolveUploadImage(dir, 'room1', '../../secret.png')).toBeNull();
      expect(resolveUploadImage(dir, 'room1', 'sub/secret.png')).toBeNull();
      expect(resolveUploadImage(dir, 'room1', 'sub\\secret.png')).toBeNull();
      expect(resolveUploadImage(dir, 'room1', '')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
