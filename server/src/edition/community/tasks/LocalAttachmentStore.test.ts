/**
 * LocalAttachmentStore: ticket attachment bytes on this server's own disk —
 * content-addressed, owner-only, and never resolved outside todo/uploads.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalTaskAttachment } from '@runhq/server-protocol';
import { InvalidUploadNameError } from '../../../services/todoUploadPath.js';
import { LocalAttachmentError, LocalAttachmentStore } from './LocalAttachmentStore.js';

let dataDir: string;
let store: LocalAttachmentStore;
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const hash = createHash('sha256').update(png).digest('hex');
const mode = (p: string) => fs.statSync(p).mode & 0o777;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'community-attachments-'));
  store = new LocalAttachmentStore(dataDir);
});
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function canonical(storageKey: string, extra: Partial<CanonicalTaskAttachment> = {}): CanonicalTaskAttachment {
  return {
    id: 'att-1', taskId: 'task-1', ownerType: 'task', ownerId: 'task-1',
    storageProvider: 'workspace-local', storageKey, mimeType: 'image/png', originalName: 'shot.png',
    ...extra,
  } as CanonicalTaskAttachment;
}

describe('put', () => {
  it('stores the bytes under their hash, owner-only, and answers the local record', async () => {
    const att = await store.put(png, { mimeType: 'image/png', originalName: 'screen shot.png' });
    expect(att).toEqual({
      filename: `sha256-${hash}.png`, mimeType: 'image/png', originalName: 'screen shot.png',
      storageProvider: 'workspace-local', storageKey: `todo/uploads/sha256-${hash}.png`, url: null,
    });
    const file = store.pathOf(att.storageKey!);
    expect(file).toBe(path.join(dataDir, 'todo', 'uploads', att.filename));
    expect(fs.readFileSync(file)).toEqual(Buffer.from(png));
    expect(mode(file)).toBe(0o600);
    expect(mode(path.join(dataDir, 'todo'))).toBe(0o700);
    expect(mode(path.join(dataDir, 'todo', 'uploads'))).toBe(0o700);
  });

  it('the same bytes again write nothing new and leave no temp files', async () => {
    const a = await store.put(png, { mimeType: 'image/png' });
    const before = fs.statSync(store.pathOf(a.storageKey!)).ino;
    const b = await store.put(png, { mimeType: 'image/png' });
    expect(b.storageKey).toBe(a.storageKey);
    expect(fs.statSync(store.pathOf(b.storageKey!)).ino).toBe(before);
    expect(fs.readdirSync(path.join(dataDir, 'todo', 'uploads'))).toEqual([a.filename]);
  });

  it('tightens loose upload directories it finds', async () => {
    fs.mkdirSync(path.join(dataDir, 'todo', 'uploads'), { recursive: true, mode: 0o755 });
    fs.chmodSync(path.join(dataDir, 'todo'), 0o755);
    await store.put(png, { mimeType: 'image/png' });
    expect(mode(path.join(dataDir, 'todo'))).toBe(0o700);
    expect(mode(path.join(dataDir, 'todo', 'uploads'))).toBe(0o700);
  });

  it('replaces a damaged copy or a symlink squatting on the name with the real bytes', async () => {
    const { storageKey } = await store.put(png, { mimeType: 'image/png' });
    const file = store.pathOf(storageKey!);
    fs.writeFileSync(file, 'tampered');
    await store.put(png, { mimeType: 'image/png' });
    expect(fs.readFileSync(file)).toEqual(Buffer.from(png));

    const outside = path.join(dataDir, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    fs.rmSync(file);
    fs.symlinkSync(outside, file);
    await store.put(png, { mimeType: 'image/png' });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(file)).toEqual(Buffer.from(png));
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret');
  });

  it('keeps the shared upload naming: the client’s extension, else the MIME’s, else .bin', async () => {
    // Same rule as the workspace upload route (http/todoUploadTypes.ts): an `.html` stays `.html` for the agent to
    // read; serving (octet-stream + CSP sandbox) is what keeps it from rendering.
    expect((await store.put(png, { mimeType: '', originalName: 'App.html' })).filename).toMatch(/\.html$/);
    expect((await store.put(png, { mimeType: 'application/pdf' })).filename).toMatch(/\.pdf$/);
    expect((await store.put(png, { mimeType: 'application/x-unknown', originalName: 'x.not/safe' })).filename).toMatch(/\.bin$/);
  });
});

describe('pathOf', () => {
  it('refuses keys outside todo/uploads and names that climb out of it', () => {
    expect(() => store.pathOf('etc/passwd')).toThrow(LocalAttachmentError);
    expect(() => store.pathOf('todo/uploads/../../secret')).toThrow(InvalidUploadNameError);
    expect(() => store.pathOf('todo/uploads/..')).toThrow(InvalidUploadNameError);
    expect(() => store.pathOf('todo/uploads/')).toThrow(InvalidUploadNameError);
  });
});

describe('promoteCanonicalAttachment', () => {
  it('answers the bytes already here as the local record, tightening the file to 0600', async () => {
    const { storageKey } = await store.put(png, { mimeType: 'image/png' });
    fs.chmodSync(store.pathOf(storageKey!), 0o644);
    expect(await store.promoteCanonicalAttachment(canonical(storageKey!))).toEqual({
      filename: `sha256-${hash}.png`, mimeType: 'image/png', originalName: 'shot.png',
      storageProvider: 'workspace-local', storageKey, canonicalAttachmentId: 'att-1', url: null,
    });
    expect(mode(store.pathOf(storageKey!))).toBe(0o600);
  });

  it('accepts a non-content-addressed upload name (written by the workspace upload route)', async () => {
    fs.mkdirSync(path.join(dataDir, 'todo', 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'todo', 'uploads', '1765000000000-abc.png'), png);
    const att = await store.promoteCanonicalAttachment(canonical('todo/uploads/1765000000000-abc.png'));
    expect(att.filename).toBe('1765000000000-abc.png');
  });

  it('refuses remote storage, a missing id, a missing file, a symlink, a directory, and damaged bytes', async () => {
    const { storageKey } = await store.put(png, { mimeType: 'image/png' });
    const file = store.pathOf(storageKey!);
    await expect(store.promoteCanonicalAttachment(canonical('tasks/x.png', { storageProvider: 'r2' }))).rejects.toThrow(/r2 attachments are not available/);
    await expect(store.promoteCanonicalAttachment(canonical(storageKey!, { id: '' }))).rejects.toThrow(LocalAttachmentError);
    await expect(store.promoteCanonicalAttachment(canonical('todo/uploads/missing.png'))).rejects.toThrow(/not found/);
    await expect(store.promoteCanonicalAttachment(canonical('todo/uploads/../../etc/passwd'))).rejects.toThrow(InvalidUploadNameError);

    const link = path.join(dataDir, 'todo', 'uploads', 'link.png');
    fs.symlinkSync(file, link);
    await expect(store.promoteCanonicalAttachment(canonical('todo/uploads/link.png'))).rejects.toThrow(/not a regular file/);
    fs.mkdirSync(path.join(dataDir, 'todo', 'uploads', 'dir.png'));
    await expect(store.promoteCanonicalAttachment(canonical('todo/uploads/dir.png'))).rejects.toThrow(/not a regular file/);

    fs.writeFileSync(file, 'tampered');
    await expect(store.promoteCanonicalAttachment(canonical(storageKey!))).rejects.toThrow(/damaged/);
  });
});

describe('storeUpload', () => {
  it('keeps an upload where the route wrote it, public ticket or not: Community has no other storage', async () => {
    const upload = { filename: 'img-1700000000000-abc123.png', mimeType: 'image/png', originalName: 'shot.png' };
    for (const publish of [false, true]) {
      expect(await store.storeUpload({ ...upload, storageProvider: 'r2', storageKey: 'elsewhere' } as never, { publish })).toEqual({
        ...upload, storageProvider: 'workspace-local', storageKey: `todo/uploads/${upload.filename}`, url: null,
      });
    }
  });

  it('refuses a name that is not a bare upload name', async () => {
    await expect(store.storeUpload({ filename: '../escape.png', mimeType: 'image/png' }, { publish: false }))
      .rejects.toBeInstanceOf(InvalidUploadNameError);
  });
});

describe('demoteCanonicalAttachment', () => {
  it('refuses an attachment kept elsewhere: Community never stored one remotely', async () => {
    await expect(store.demoteCanonicalAttachment(canonical('tasks/x.png', { storageProvider: 'r2' }), { filename: 'x.png', mimeType: 'image/png' }))
      .rejects.toBeInstanceOf(LocalAttachmentError);
  });
});
