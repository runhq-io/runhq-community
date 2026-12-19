/**
 * Downloading a file whose NAME is not ASCII.
 *
 * `Content-Disposition: attachment; filename="<name>"` is a header value, and a
 * header value is a ByteString: every character must fit in one byte. A Korean
 * (or accented, or emoji) filename interpolated raw into it makes the `Response`
 * constructor throw before a single byte is sent —
 *
 *   TypeError: Cannot convert argument to a ByteString because the character at
 *   index 24 has a value of 51069 which is greater than 255.
 *
 * — which the route's catch turned into a 500, so the file simply could not be
 * downloaded. RFC 6266 is the answer: an ASCII `filename` fallback plus a
 * `filename*` in the RFC 5987 encoding carrying the real name.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Hono } from 'hono';
import { FileService } from '../../services/FileService.js';
import { createAgentFileRoutes } from './agent-files.js';
import type { RouteDeps, Variables } from './deps.js';

/** The name from the bug report: an .xlsx whose stem is Korean. */
const KOREAN = 'DB읽기전용_전환대상_조사결과.xlsx';

/**
 * Every entry of a zip, read through its central directory (sizes live there: the archive is streamed, so local
 * headers defer them to data descriptors). Stored and deflated entries, each checked against its CRC; names decoded
 * as UTF-8.
 */
function unzip(zip: Buffer): Map<string, Buffer> {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const compressedSize = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localHeader = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf-8');
    const dataStart = localHeader + 30 + zip.readUInt16LE(localHeader + 26) + zip.readUInt16LE(localHeader + 28);
    const data = zip.subarray(dataStart, dataStart + compressedSize);
    const bytes = method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    expect(zlib.crc32(bytes), name).toBe(crc);
    entries.set(name, bytes);
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

describe('file downloads with a non-ASCII filename', () => {
  let dir: string;
  const prevBase = process.env.PROJECT_BASE_DIR;
  let app: Hono<{ Variables: Variables }>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-download-'));
    process.env.PROJECT_BASE_DIR = fs.realpathSync(os.tmpdir());
    const deps = {
      // The server's own data dir is elsewhere: the files here are a member's work (services/files/PathAuthority.ts),
      // a project folder under the project base folder.
      config: { authMode: 'token', serverId: 'ws_t', dataDir: `${dir}-data` } as unknown as RouteDeps['config'],
      roleService: {
        resolveAgentPermissions: () => ({ manage_agent: true, interact_agent: true }),
        hasPermission: () => true,
        hasAgentPermission: () => true,
      } as unknown as RouteDeps['roleService'],
      fileService: new FileService({ dataDir: dir, projectDir: dir }),
      projectService: { get: () => ({ startingFolder: dir }), list: () => [{ startingFolder: dir }] },
    } as unknown as RouteDeps;
    app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', true);
      await next();
    });
    app.route('', createAgentFileRoutes(deps));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(`${dir}-data`, { recursive: true, force: true });
    if (prevBase === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBase;
  });

  describe('/files/download (the server filesystem)', () => {
    it('serves a Korean-named file instead of failing on the header', async () => {
      const file = path.join(dir, KOREAN);
      fs.writeFileSync(file, 'sheet-bytes');

      const res = await app.request(`/files/download?path=${encodeURIComponent(file)}`);

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('sheet-bytes');
      const cd = res.headers.get('content-disposition')!;
      // The real name travels in `filename*` — percent-encoded UTF-8, which is
      // all a header value can carry.
      expect(cd).toContain("filename*=UTF-8''");
      expect(cd).toContain(encodeURIComponent(KOREAN));
      // …and an ASCII fallback stays for anything that ignores `filename*`.
      expect(cd).toMatch(/^attachment; filename="[\x20-\x7e]*"/);
    });

    it('still sends a plain `filename` for an ASCII name (no needless filename*)', async () => {
      const file = path.join(dir, 'report.csv');
      fs.writeFileSync(file, 'a,b\n');

      const res = await app.request(`/files/download?path=${encodeURIComponent(file)}`);

      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toBe('attachment; filename="report.csv"');
    });

    it('does not let a quote in a name break out of the header', async () => {
      const file = path.join(dir, 'we"ird.txt');
      fs.writeFileSync(file, 'x');

      const res = await app.request(`/files/download?path=${encodeURIComponent(file)}`);

      expect(res.status).toBe(200);
      const cd = res.headers.get('content-disposition')!;
      expect(cd).toBe(`attachment; filename="we_ird.txt"; filename*=UTF-8''we%22ird.txt`);
    });
  });

  describe('/agents/:id/files/download (an agent workspace)', () => {
    it('serves a Korean-named file instead of failing on the header', async () => {
      const agentDir = path.join(`${dir}-data`, 'sessions', 'a1');
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, KOREAN), 'sheet-bytes');

      const res = await app.request(`/agents/a1/files/download?path=${encodeURIComponent(KOREAN)}`);

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('sheet-bytes');
      expect(res.headers.get('content-disposition')).toContain(encodeURIComponent(KOREAN));
    });
  });

  describe('reading a Korean-named file', () => {
    it('reads its contents (the path round-trips through the query string)', async () => {
      const file = path.join(dir, KOREAN);
      fs.writeFileSync(file, 'hello');
      const body = await (await app.request(`/files/read?path=${encodeURIComponent(file)}`)).json();
      expect(body).toMatchObject({ success: true, content: 'hello' });
    });
  });

  describe('zipping', () => {
    it('zips a Korean-named file and keeps the name inside the archive', async () => {
      const file = path.join(dir, KOREAN);
      fs.writeFileSync(file, 'sheet-bytes');

      const res = await app.request('/files/download-zip', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: [file] }),
      });

      expect(res.status).toBe(200);
      const zip = Buffer.from(await res.arrayBuffer());
      // The central directory holds the entry name as UTF-8 bytes (with the
      // "language encoding" flag set), so the name survives unzipping.
      expect(zip.includes(Buffer.from(KOREAN, 'utf-8'))).toBe(true);
    });

    it('unzips to the same names and bytes, empty and compressible files included', async () => {
      const folder = path.join(dir, 'docs');
      fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
      const files: Record<string, Buffer> = {
        'docs/a.txt': Buffer.from('alpha\n'.repeat(5000)),
        'docs/sub/random.bin': crypto.randomBytes(200_000),
        'docs/empty': Buffer.alloc(0),
        [`docs/${KOREAN}`]: Buffer.from('sheet-bytes'),
      };
      for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), bytes);

      const res = await app.request('/files/download-zip', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: [folder] }),
      });

      expect(res.status).toBe(200);
      expect(unzip(Buffer.from(await res.arrayBuffer()))).toEqual(new Map(Object.entries(files)));
    });

    it('closes the open file when the client cancels a zip download', async () => {
      const file = path.join(dir, 'cancelled.bin');
      fs.writeFileSync(file, '');
      fs.truncateSync(file, 64 * 1024 * 1024);
      const before = fs.readdirSync('/proc/self/fd').length;

      const res = await app.request('/files/download-zip', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: [file] }),
      });
      const reader = res.body!.getReader();
      await reader.read();
      await reader.cancel();
      await new Promise((r) => setTimeout(r, 50));

      expect(fs.readdirSync('/proc/self/fd').length).toBeLessThanOrEqual(before);
    });
  });

  /**
   * The bug: a 165 MB installer answered `{"success":false,"error":"File too large (max 100MB)"}` — downloads read
   * the whole file into memory and so refused anything over 100 MB. They stream now, with no size limit.
   */
  describe('large files', () => {
    /** Bytes in a body, counted as it streams (never held whole). */
    const countBytes = async (body: ReadableStream<Uint8Array>): Promise<number> => {
      let total = 0;
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) total += chunk.length;
      return total;
    };
    /** Sparse: as large as the bug report's file, at no disk cost. */
    const LARGE = 165 * 1024 * 1024;

    it('downloads a file over 100 MB, every byte, with its size as Content-Length', async () => {
      const file = path.join(dir, 'Setup.exe');
      fs.writeFileSync(file, '');
      fs.truncateSync(file, LARGE);

      const res = await app.request(`/files/download?path=${encodeURIComponent(file)}`);

      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe(String(LARGE));
      expect(await countBytes(res.body!)).toBe(LARGE);
    });

    it('downloads a file over 100 MB from an agent workspace', async () => {
      const agentDir = path.join(`${dir}-data`, 'sessions', 'a1');
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'big.bin'), '');
      fs.truncateSync(path.join(agentDir, 'big.bin'), LARGE);

      const res = await app.request('/agents/a1/files/download?path=big.bin');

      expect(res.status).toBe(200);
      expect(await countBytes(res.body!)).toBe(LARGE);
    });

    it('never sends more than the Content-Length it promised, even if the file grows meanwhile', async () => {
      const file = path.join(dir, 'growing.log');
      fs.writeFileSync(file, 'abc');

      const res = await app.request(`/files/download?path=${encodeURIComponent(file)}`);
      fs.appendFileSync(file, 'defgh');

      expect(res.headers.get('content-length')).toBe('3');
      expect(await res.text()).toBe('abc');
    });

    it('downloads an empty file', async () => {
      const file = path.join(dir, 'empty.txt');
      fs.writeFileSync(file, '');

      const res = await app.request(`/files/download?path=${encodeURIComponent(file)}`);

      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe('0');
      expect(await res.text()).toBe('');
    });

    it('zips a folder holding a file over 100 MB, alongside small and empty files', async () => {
      const folder = path.join(dir, 'export');
      fs.mkdirSync(path.join(folder, 'windows'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'windows', 'Setup.exe'), '');
      fs.truncateSync(path.join(folder, 'windows', 'Setup.exe'), LARGE);
      fs.writeFileSync(path.join(folder, 'README.txt'), 'read me');
      fs.writeFileSync(path.join(folder, 'empty'), '');

      const res = await app.request('/files/download-zip', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: [folder] }),
      });

      expect(res.status).toBe(200);
      const zip = Buffer.from(await res.arrayBuffer());
      expect(zip.subarray(0, 4).toString('latin1')).toBe('PK\x03\x04');
      for (const name of ['export/windows/Setup.exe', 'export/README.txt', 'export/empty']) {
        expect(zip.includes(Buffer.from(name))).toBe(true);
      }
      // The end-of-central-directory record: three entries, the archive is complete.
      const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      expect(eocd).toBeGreaterThan(0);
      expect(zip.readUInt16LE(eocd + 10)).toBe(3);
    });

    it('stops reading the file when the client cancels the download', async () => {
      const file = path.join(dir, 'cancelled.bin');
      fs.writeFileSync(file, '');
      fs.truncateSync(file, LARGE);
      const before = fs.readdirSync('/proc/self/fd').length;

      const res = await app.request(`/files/download?path=${encodeURIComponent(file)}`);
      const reader = res.body!.getReader();
      await reader.read();
      await reader.cancel();
      await new Promise((r) => setTimeout(r, 50));

      // The descriptor the download opened is closed again.
      expect(fs.readdirSync('/proc/self/fd').length).toBeLessThanOrEqual(before);
    });
  });
});
