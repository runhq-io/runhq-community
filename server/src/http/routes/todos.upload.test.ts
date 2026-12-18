import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTodoRoutes } from './todos.js';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';
import { LocalAttachmentStore } from '../../edition/community/tasks/LocalAttachmentStore.js';

function testConfig(dataDir: string): Config {
  return {
    authMode: 'token',
    serverId: 'ws_test_todo_upload',
    dataDir,
    cloudApiUrl: null,
    serverToken: null,
  } as unknown as Config;
}

function buildApp(dataDir: string, userId: string | null, opts: { attachmentStore?: boolean } = {}): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', userId);
    c.set('userName', userId ? 'Regular Member' : null);
    c.set('userEmail', userId ? `${userId}@test.local` : null);
    c.set('isOwner', false);
    await next();
  });

  const deps = {
    config: testConfig(dataDir),
    db: {},
    roleService: {
      resolveAgentPermissions: () => ({ manage_todos: false, administrator: false }),
    },
    channelService: {},
    agentService: {},
    serverSettingsService: {},
    chatChannelService: {},
    channelOrchestrator: {},
    ...(opts.attachmentStore === false ? {} : { attachmentStore: new LocalAttachmentStore(dataDir) }),
  } as unknown as RouteDeps;

  app.route('/api', createTodoRoutes(deps));
  return app;
}

describe('POST /todos/upload', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-upload-route-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('allows authenticated non-admin members to upload task attachments', async () => {
    const app = buildApp(tmpDir, 'member_1');
    const res = await app.request('/api/todos/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileData: `data:image/png;base64,${Buffer.from('png').toString('base64')}` }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.mimeType).toBe('image/png');
    expect(body.data.storageProvider).toBe('workspace-local');
    expect(fs.existsSync(path.join(tmpDir, 'todo', 'uploads', body.data.filename))).toBe(true);
  });

  it('a server composed with no attachment store refuses the upload, writing nothing', async () => {
    const app = buildApp(tmpDir, 'member_1', { attachmentStore: false });
    const res = await app.request('/api/todos/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileData: `data:image/png;base64,${Buffer.from('png').toString('base64')}` }),
    });

    expect(res.status).toBe(503);
    expect(fs.existsSync(path.join(tmpDir, 'todo', 'uploads'))).toBe(false);
  });

  it('accepts iOS HEIC images from mobile uploads', async () => {
    const app = buildApp(tmpDir, 'member_1');
    const res = await app.request('/api/todos/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileData: `data:image/heic;base64,${Buffer.from('heic').toString('base64')}` }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.data.mimeType).toBe('image/heic');
    expect(body.data.filename).toMatch(/\.heic$/);
    expect(fs.existsSync(path.join(tmpDir, 'todo', 'uploads', body.data.filename))).toBe(true);
  });

  it('accepts an HTML document (a design export) as a multipart upload', async () => {
    const app = buildApp(tmpDir, 'member_1');
    const form = new FormData();
    form.append('file', new File(['<!doctype html><h1>Design</h1>'], 'RunHQ App.html', { type: 'text/html' }));
    form.append('originalName', 'RunHQ App.html');
    const res = await app.request('/api/todos/upload', { method: 'POST', body: form });

    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.data.mimeType).toBe('text/html');
    expect(body.data.originalName).toBe('RunHQ App.html');
    // The agent reads the stored file by path — it keeps the document's own extension.
    expect(body.data.filename).toMatch(/^file-\d+-[0-9a-f]+\.html$/);
    expect(fs.readFileSync(path.join(tmpDir, 'todo', 'uploads', body.data.filename), 'utf8')).toContain('<h1>Design</h1>');
  });

  it('rejects unauthenticated uploads when auth is enabled', async () => {
    const app = buildApp(tmpDir, null);
    const res = await app.request('/api/todos/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fileData: `data:image/png;base64,${Buffer.from('png').toString('base64')}` }),
    });

    expect(res.status).toBe(403);
  });
});
