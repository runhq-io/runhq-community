import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { InvalidUploadNameError, isUploadName, todoUploadPath } from './todoUploadPath.js';
import { TaskAttachmentStorageService } from './TaskAttachmentStorageService.js';
import { createTodoRoutes } from '../http/routes/todos.js';
import type { RouteDeps, Variables } from '../http/routes/deps.js';
import type { Config } from '../config.js';

const TRAVERSALS = ['../../.env', '../.runhq-cred-token', '/etc/shadow', 'a/b.png', '..\\x', '..', '.', '', 'x\0.png'];

describe('todoUploadPath', () => {
  it('resolves a bare file name inside <dataDir>/todo/uploads', () => {
    expect(todoUploadPath('/data', 'img-1-ab.png')).toBe(path.join('/data', 'todo', 'uploads', 'img-1-ab.png'));
    expect(isUploadName('mat-abc-1.pdf')).toBe(true);
  });

  it.each(TRAVERSALS)('refuses %j', (name) => {
    expect(isUploadName(name)).toBe(false);
    expect(() => todoUploadPath('/data', name)).toThrow(InvalidUploadNameError);
  });
});

describe('task attachments never name a file outside the uploads directory', () => {
  let dataDir: string;
  afterEach(() => {
    vi.unstubAllGlobals();
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function setup() {
    // <root>/secret.env sits two levels above <root>/data/todo/uploads.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-upload-path-'));
    dataDir = root;
    fs.mkdirSync(path.join(root, 'data', 'todo', 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'secret.env'), 'SERVER_TOKEN=top-secret');
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ success: true, data: {} })));
    vi.stubGlobal('fetch', fetchSpy);
    const config = {
      authMode: 'token',
      serverId: 'ws_test',
      dataDir: path.join(root, 'data'),
      cloudApiUrl: 'https://api.example.test',
      serverToken: 'server-token',
    } as unknown as Config;
    return { config, fetchSpy };
  }

  it('the storage service does not read or upload a path-shaped attachment name', async () => {
    const { config, fetchSpy } = setup();
    const storage = new TaskAttachmentStorageService(config);
    await expect(storage.ensureStoredAttachment(
      { filename: '../../secret.env', mimeType: 'text/plain' },
      { mode: 'upload', preferRemote: true },
    )).rejects.toThrow(InvalidUploadNameError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('POST /todos refuses an attachment naming a path (400), before anything is read', async () => {
    const { config, fetchSpy } = setup();
    const app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'member_1');
      c.set('userName', 'Member');
      c.set('userEmail', 'member@example.com');
      c.set('isOwner', false);
      await next();
    });
    app.route('/api', createTodoRoutes({
      config,
      db: {},
      todoService: {},
      roleService: { resolveAgentPermissions: () => ({ manage_todos: false, administrator: false }) },
      channelService: { get: () => null },
      agentService: {},
      serverSettingsService: {},
      chatChannelService: {},
      channelOrchestrator: {},
    } as unknown as RouteDeps));

    const res = await app.request('/api/todos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Bug',
        projectId: 'p1',
        visibility: 'public',
        attachments: [{ filename: '../../secret.env', mimeType: 'text/plain' }],
      }),
    });
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
