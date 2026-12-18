/**
 * The two server-side guards that stop the Editor destroying a file.
 *
 * Both are ADDITIVE — every existing caller (agent tools, the Files tab) omits
 * them and keeps the old behaviour — so these tests pin the new behaviour AND
 * that the old one is unchanged.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { FileService } from '../../services/FileService.js';
import { createAgentFileRoutes } from './agent-files.js';
import type { RouteDeps, Variables } from './deps.js';

const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

describe('/files/read + /files/write guards', () => {
  let dir: string;
  const prevBase = process.env.PROJECT_BASE_DIR;
  let app: Hono<{ Variables: Variables }>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-write-'));
    process.env.PROJECT_BASE_DIR = fs.realpathSync(os.tmpdir());
    const deps = {
      // The server's own data dir is elsewhere: the files here are a member's work (services/files/PathAuthority.ts),
      // a project folder under the project base folder.
      config: { authMode: 'token', serverId: 'ws_t', dataDir: `${dir}-data` } as unknown as RouteDeps['config'],
      roleService: {
        resolveAgentPermissions: () => ({ manage_agent: true }),
        hasPermission: () => true,
        hasAgentPermission: () => true,
      } as unknown as RouteDeps['roleService'],
      fileService: new FileService({ dataDir: dir, projectDir: dir }),
      projectService: { get: () => ({ startingFolder: dir }), list: () => [{ startingFolder: dir }] },
    } as unknown as RouteDeps;
    app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', false);
      await next();
    });
    app.route('', createAgentFileRoutes(deps));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevBase === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBase;
  });

  const read = async (p: string) =>
    (await app.request(`/files/read?path=${encodeURIComponent(p)}`)).json();
  const write = async (body: Record<string, unknown>) => {
    const res = await app.request('/files/write', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  describe('reading', () => {
    it('flags a BINARY file, so an editor can refuse to mangle it', async () => {
      const file = path.join(dir, 'logo.png');
      fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
      const body = await read(file);
      expect(body.success).toBe(true);
      expect(body.isBinary).toBe(true);
    });

    it('returns the hash an editor sends back as expectedHash', async () => {
      const file = path.join(dir, 'a.ts');
      fs.writeFileSync(file, 'hello\n');
      const body = await read(file);
      expect(body.hash).toBe(sha(Buffer.from('hello\n')));
    });

    it('does not flag ordinary text, including UTF-8', async () => {
      const file = path.join(dir, 'a.ts');
      fs.writeFileSync(file, 'const s = "café — ✓";\n');
      const body = await read(file);
      expect(body.isBinary).toBe(false);
      // Content is returned exactly as before — the flag is purely additive.
      expect(body.content).toBe('const s = "café — ✓";\n');
    });
  });

  describe('writing', () => {
    it('writes normally when no expectation is given (every existing caller)', async () => {
      const file = path.join(dir, 'a.ts');
      fs.writeFileSync(file, 'old\n');
      const { status, body } = await write({ path: file, content: 'new\n' });
      expect(status).toBe(200);
      expect(fs.readFileSync(file, 'utf-8')).toBe('new\n');
      // The write hands back the new token so the caller can save again
      // without re-reading.
      expect(body.hash).toBe(sha(Buffer.from('new\n')));
    });

    it('writes when the file still holds what the caller last saw', async () => {
      const file = path.join(dir, 'a.ts');
      fs.writeFileSync(file, 'old\n');
      const { status } = await write({
        path: file,
        content: 'mine\n',
        expectedHash: sha(Buffer.from('old\n')),
      });
      expect(status).toBe(200);
      expect(fs.readFileSync(file, 'utf-8')).toBe('mine\n');
    });

    it('REFUSES when someone else changed the file since it was read', async () => {
      // The realistic case here: an agent edits the working tree while a human
      // has the file open. Writing would destroy the agent's work silently.
      const file = path.join(dir, 'a.ts');
      fs.writeFileSync(file, 'what the user opened\n');
      const opened = sha(Buffer.from('what the user opened\n'));
      fs.writeFileSync(file, 'what the agent wrote\n');

      const { status, body } = await write({ path: file, content: 'mine\n', expectedHash: opened });
      expect(status).toBe(409);
      expect(body.code).toBe('stale_write');
      // The agent's work is untouched.
      expect(fs.readFileSync(file, 'utf-8')).toBe('what the agent wrote\n');
    });

    it('REFUSES when the caller expects a file that no longer exists', async () => {
      const file = path.join(dir, 'gone.ts');
      const { status, body } = await write({
        path: file,
        content: 'x\n',
        expectedHash: sha(Buffer.from('anything\n')),
      });
      expect(status).toBe(409);
      expect(body.currentHash).toBeNull();
      expect(fs.existsSync(file)).toBe(false);
    });

    it('lets a caller OVERWRITE deliberately by omitting the expectation', async () => {
      // After a refusal the user must have a way forward; the client offers
      // "Overwrite", which simply drops expectedHash.
      const file = path.join(dir, 'a.ts');
      fs.writeFileSync(file, 'theirs\n');
      const { status } = await write({ path: file, content: 'mine\n' });
      expect(status).toBe(200);
      expect(fs.readFileSync(file, 'utf-8')).toBe('mine\n');
    });

    it('hashes BYTES, so a binary compares exactly', async () => {
      const file = path.join(dir, 'blob.bin');
      const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x01]);
      fs.writeFileSync(file, bytes);
      const { status } = await write({ path: file, content: 'text\n', expectedHash: sha(bytes) });
      expect(status).toBe(200);
    });
  });
  describe('hashing a file too large for the editor', () => {
    it('never READS a file too large for the editor to have hashed', async () => {
      // The reader caps at 1MB, so no editor can ever hold a hash of a bigger
      // file. Without a matching cap here a caller could write a gigabyte with
      // no expectedHash, then send one and stall the whole workspace while the
      // server read it back. The refusal alone does not prove that: a hash of
      // the huge file would mismatch and 409 too. What matters is that the read
      // never happens.
      const file = path.join(dir, 'huge.bin');
      fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x61));
      const readSpy = vi.spyOn(fs.promises, 'readFile');

      const { status, body } = await write({
        path: file,
        content: 'tiny\n',
        expectedHash: sha(Buffer.from('whatever\n')),
      });

      expect(readSpy).not.toHaveBeenCalledWith(file);
      // Fail closed: the expectation cannot describe this file, so the write is
      // refused rather than allowed through.
      expect(status).toBe(409);
      expect(body.code).toBe('stale_write');
      expect(fs.statSync(file).size).toBe(1024 * 1024 + 1);
      readSpy.mockRestore();
    });

    it('still saves a large file when the caller drops the expectation', async () => {
      // Without expectedHash there is nothing to hash, so size is irrelevant —
      // the cap must not turn into a size limit on writing.
      const file = path.join(dir, 'big.txt');
      fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x61));
      const { status } = await write({ path: file, content: 'replaced\n' });
      expect(status).toBe(200);
      expect(fs.readFileSync(file, 'utf-8')).toBe('replaced\n');
    });
  });
});
