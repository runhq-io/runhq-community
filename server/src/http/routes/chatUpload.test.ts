/**
 * POST /api/chat/upload — images (the original contract) and DOCUMENTS
 * (`fileData` + `name`, typed by extension against an allowlist); GET
 * /api/chat/uploads/:channelId/:filename serves images inline and documents
 * as a download under their own name, never anything the browser would
 * render as a page.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { RoleService } from '../../services/RoleService.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

const OWNER = 'alice';

function createMockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (token !== OWNER) return { success: false, error: 'Invalid token' };
      return { success: true, userId: OWNER, userName: OWNER, userEmail: 'a@example.com', isOwner: true };
    },
  };
}
const headers = { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' };
const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('chat uploads', () => {
  let app: ReturnType<typeof createHttpServer>;
  let channelId: string;
  let dataDir: string;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-upload-'));
    const config = {
      port: 3001, host: '0.0.0.0', serverId: 'ws_test123', serverName: 'Test Server', authMode: 'cloud',
      staticToken: null, cloudApiUrl: null, serverToken: null, serverSessionPublicKey: null, databasePath: ':memory:',
      dataDir, apiUrl: null, anthropicApiKey: null, publicUrl: null, previewDomain: null, clientUrl: null,
      previewWidgetJsUrl: null, version: '0.1.0', flags: { WORKFLOWS_V1: false }, workflowsServiceAuthToken: null,
      workflowSecretsAllowlist: [],
    } as Config;
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    channelId = channelService.create({ name: 'general', serverId: config.serverId, enabledFeatures: ['chat'] }).id;
    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config, startTime: new Date(), db, auth: createMockAuth(), channelService,
      agentService: new AgentService(db, channelService), serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db), roleService, eventBus: new ServerEventBus(),
    });
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const upload = (body: Record<string, unknown>) =>
    app.request('/api/chat/upload', { method: 'POST', headers, body: JSON.stringify({ channelId, ...body }) });

  it('stores a document under a safe name that keeps the original, and serves it as a download', async () => {
    const res = await upload({ fileData: `data:text/plain;base64,${b64('hello')}`, name: 'my notes (v2).txt' });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.channelId).toBe(channelId);
    expect(data.filename).toMatch(/^file-\d+-[0-9a-f]{16}-my-notes-v2\.txt$/);
    const get = await app.request(`/api/chat/uploads/${channelId}/${data.filename}`, { headers });
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('text/plain');
    expect(get.headers.get('content-disposition')).toBe('attachment; filename="my-notes-v2.txt"');
    expect(await get.text()).toBe('hello');
  });

  it('types a document by its extension, and refuses one outside the allowlist', async () => {
    const pdf = await upload({ fileData: `data:application/octet-stream;base64,${b64('%PDF')}`, name: 'spec.PDF' });
    expect(pdf.status).toBe(200);
    expect((await pdf.json()).data.filename).toMatch(/\.pdf$/);
    const html = await upload({ fileData: `data:text/html;base64,${b64('<script>')}`, name: 'page.html' });
    expect(html.status).toBe(400);
    const none = await upload({ fileData: `data:text/plain;base64,${b64('x')}`, name: 'README' });
    expect(none.status).toBe(400);
    const empty = await upload({ fileData: 'data:text/plain;base64,', name: 'a.txt' });
    expect(empty.status).toBe(400);
  });

  it('still takes an image the original way and serves it inline', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    const res = await upload({ imageData: `data:image/png;base64,${png}` });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.filename).toMatch(/^img-\d+-[0-9a-f]{16}\.png$/);
    const get = await app.request(`/api/chat/uploads/${channelId}/${data.filename}`, { headers });
    expect(get.headers.get('content-type')).toBe('image/png');
    expect(get.headers.get('content-disposition')).toBe('inline');
  });
});
