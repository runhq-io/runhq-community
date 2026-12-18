/**
 * /files/stat — what the Files path bar asks before deciding whether a typed
 * location is a folder to list or a file to open.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { FileService } from '../../services/FileService.js';
import { createAgentFileRoutes } from './agent-files.js';
import type { RouteDeps, Variables } from './deps.js';

describe('/files/stat', () => {
  let dir: string;
  const prevBase = process.env.PROJECT_BASE_DIR;
  let app: Hono<{ Variables: Variables }>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-stat-'));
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

  const stat = async (p?: string) => {
    const res = await app.request(p === undefined ? '/files/stat' : `/files/stat?path=${encodeURIComponent(p)}`);
    return { status: res.status, body: await res.json() };
  };

  it('reports a file as a file, with its size', async () => {
    const file = path.join(dir, 'shot.png');
    fs.writeFileSync(file, Buffer.from([1, 2, 3]));
    const { status, body } = await stat(file);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ path: file, isDirectory: false, size: 3 });
  });

  it('reports a directory as a directory', async () => {
    const { status, body } = await stat(dir);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ path: dir, isDirectory: true });
    expect(body.data.size).toBeUndefined();
  });

  it('404s a path that does not exist', async () => {
    const { status, body } = await stat(path.join(dir, 'nope.txt'));
    expect(status).toBe(404);
    expect(body).toEqual({ success: false, error: 'Path not found' });
  });

  it('400s a missing path', async () => {
    const { status } = await stat();
    expect(status).toBe(400);
  });
});
