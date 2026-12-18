/**
 * `GET /api/todos?limit&offset[&settled=1][&q=]` — the continuation of the lean
 * init: list-shaped rows, newest first, searched server-side over the body
 * the rows no longer carry. Without `limit`/`q` the route answers as before.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { RoleService } from '../../services/RoleService.js';
import { CanonicalTaskExecutionStateService } from '../../services/CanonicalTaskExecutionStateService.js';
import { WorkspaceTaskReadService } from '../../services/WorkspaceTaskReadService.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import type { CanonicalTask } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';
import type { TaskStore } from '../../edition/contracts.js';

const OWNER = 'user_owner';
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv_test', serverName: 'test', dataDir: '/tmp/runhq-test', databasePath: ':memory:', shell: '/bin/sh' } as unknown as Config;
const auth = { authenticate: async (token?: string): Promise<AuthResult> => ({ success: true, userId: token ?? OWNER, userName: 'owner', serverId: 'srv_test', isOwner: true }) } as unknown as AuthService;
const task = (i: number, status: string, description: string): CanonicalTask => ({
  id: `ct_${i}`, serverId: 'srv_test', title: `Task ${i}`, description, status, visibility: 'private', isPublished: false,
  workspaceChannelId: 'ch_todo', workspaceProjectId: 'proj_1', upvoteCount: 0, commentsDisabled: false, type: 'regular',
  createdAt: new Date(1000 + i).toISOString(), updatedAt: new Date(1000 + i).toISOString(), createdByType: 'member', attachments: null, sourceType: 'workspace', moderationStatus: 'approved', metadata: null,
} as unknown as CanonicalTask);

describe('GET /api/todos — pages and search', () => {
  let app: ReturnType<typeof createHttpServer>;
  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    const states = new CanonicalTaskExecutionStateService(db);
    const tasks = [task(1, 'pending', 'open work'), task(2, 'done', 'shipped the widget'), task(3, 'done', 'nothing special'), task(4, 'cancelled', 'the WIDGET again'), task(5, 'in_progress', 'widget in flight')];
    const canonicalTaskApi: TaskStore = { ...unconfiguredTaskStore(), listTasks: async () => tasks };
    const taskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, states);
    app = createHttpServer({ canonicalTaskApi, config, startTime: new Date(), db, auth, channelService, agentService: new AgentService(db, channelService), serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService, todoService: states, taskReadService });
  });
  afterEach(() => closeDb());
  const get = async (qs: string) => { const res = await app.request(`/api/todos?channelId=ch_todo${qs}`, { headers: { Authorization: `Bearer ${OWNER}` } }); expect(res.status).toBe(200); return res.json(); };

  it('pages settled todos newest first as list-shaped rows, with the total for "load more"', async () => {
    const page1 = await get('&settled=1&limit=2&offset=0');
    expect(page1.total).toBe(3);
    expect(page1.data.map((t: any) => t.canonicalTaskId)).toEqual(['ct_4', 'ct_3']);
    expect(page1.data[0].description).toBeUndefined();
    expect(page1.data[0].descriptionPreview).toBe('the WIDGET again');
    const page2 = await get('&settled=1&limit=2&offset=2');
    expect(page2.data.map((t: any) => t.canonicalTaskId)).toEqual(['ct_2']);
  });

  it('searches title and body server-side, case-insensitively', async () => {
    const hits = await get('&q=widget&limit=50');
    expect(hits.total).toBe(3);
    expect(hits.data.map((t: any) => t.canonicalTaskId).sort()).toEqual(['ct_2', 'ct_4', 'ct_5']);
    const byTitle = await get('&q=task%203');
    expect(byTitle.data.map((t: any) => t.canonicalTaskId)).toEqual(['ct_3']);
  });

  it('without limit or q, answers the full rows as before', async () => {
    const all = await get('');
    expect(all.total).toBeUndefined();
    expect(all.data).toHaveLength(5);
    expect(all.data[0].description).toBeDefined();
  });
});
