/**
 * GET /todos/:id/attachments/:attachmentId/content — a stored attachment's
 * bytes from the workspace's origin. Its own `url` is a presigned storage link
 * the bucket sends no CORS headers for, so the app cannot read it (Copy image
 * failed on every widget-reported screenshot); this route reads it server-side,
 * through the materialized local copy, for anyone who may read the task.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { RouteDeps, Variables } from './deps.js';
import { initDb, closeDb, getDb } from '../../db/index.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
let storageUrl = '';
let storageHits = 0;

const taskAttachment = () => ({
  filename: 'px-1.png', mimeType: 'image/png', originalName: 'screenshot.png',
  storageProvider: 'r2', storageKey: 'servers/ws_test/workspace-tasks/px-1.png',
  canonicalAttachmentId: 'att_task', url: `${storageUrl}/px-1.png?X-Amz-Signature=sig`,
});

const listComments = vi.fn(async () => [{
  id: 'cmt_1', taskId: 'task_1', content: 'here it is', createdById: 'dave', createdAt: new Date().toISOString(),
  attachments: [{
    id: 'att_comment', taskId: 'task_1', ownerType: 'comment', ownerId: 'cmt_1', storageProvider: 'r2',
    storageKey: 'servers/ws_test/workspace-tasks/px-2.png', mimeType: 'image/png', originalName: 'second.png',
    url: `${storageUrl}/px-2.png?X-Amz-Signature=sig`, createdAt: new Date().toISOString(),
  }],
}]);

vi.mock('../../services/WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: class {
    async get(id: string) {
      if (id !== 'todo_1') return null;
      return { id: 'todo_1', canonicalTaskId: 'task_1', title: 'Bug', status: 'open', visibility: 'private', attachments: [taskAttachment()] };
    }
  },
}));

const { createTodoRoutes } = await import('./todos.js');

describe('GET /todos/:id/attachments/:attachmentId/content', () => {
  let storage: http.Server;
  let dataDir: string;
  let app: Hono<{ Variables: Variables }>;

  beforeAll(async () => {
    // Stands in for the presigned bucket link: serves bytes, no CORS headers.
    storage = http.createServer((req, res) => {
      storageHits += 1;
      if (!req.url?.includes('X-Amz-Signature=sig')) { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG);
    });
    await new Promise<void>((resolve) => storage.listen(0, '127.0.0.1', resolve));
    storageUrl = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => storage.close(() => resolve())));

  beforeEach(() => {
    storageHits = 0;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-attachment-content-'));
    initDb({ path: ':memory:' });
    const deps = {
      config: { authMode: 'token', serverId: 'ws_test', dataDir, cloudApiUrl: null, serverToken: null },
      db: getDb(),
      roleService: { resolveAgentPermissions: () => ({}) },
      canonicalTaskApi: { listComments, listActivity: async () => [] },
      todoService: {},
      channelService: {},
      serverSettingsService: {},
    } as unknown as RouteDeps;
    app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => { c.set('userId', 'member_1'); await next(); });
    app.route('/api', createTodoRoutes(deps));
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("serves the task's own stored attachment, fetched once from storage", async () => {
    const res = await app.request('/api/todos/todo_1/attachments/att_task/content');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);

    const again = await app.request('/api/todos/todo_1/attachments/att_task/content');
    expect(Buffer.from(await again.arrayBuffer())).toEqual(PNG);
    expect(storageHits).toBe(1);
  });

  it("serves an attachment on one of the task's comments", async () => {
    const res = await app.request('/api/todos/todo_1/attachments/att_comment/content');
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG);
  });

  it('404s for an attachment that is not on the task, without touching storage', async () => {
    const res = await app.request('/api/todos/todo_1/attachments/att_elsewhere/content');
    expect(res.status).toBe(404);
    expect(storageHits).toBe(0);
  });

  it('404s for a task the caller cannot read', async () => {
    const res = await app.request('/api/todos/todo_2/attachments/att_task/content');
    expect(res.status).toBe(404);
  });
});
