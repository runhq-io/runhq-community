/**
 * `GET /api/init?shape=lean` — what the web client hydrates from.
 *
 * The full shape sends every todo the workspace ever had with its body,
 * attachments and metadata (2.7 MB of a 5 MB init on the dogfood workspace,
 * 87 % of them settled), and every agent's config three times over
 * (`agents`, `channels`, `unifiedChannels`, `systemPrompt` in each). The
 * lean shape carries list-shaped rows for the active todos plus the most
 * recently settled ones, an index of everything for counts, no legacy
 * `channels`, and no system prompts — those are fetched on open.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { RoleService } from '../services/RoleService.js';
import { JobService } from '../services/JobService.js';
import { jobs as jobsTable } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { CanonicalTaskExecutionStateService } from '../services/CanonicalTaskExecutionStateService.js';
import { WorkspaceTaskReadService, RECENT_SETTLED_TODOS } from '../services/WorkspaceTaskReadService.js';
import { TabLayoutService } from '../services/TabLayoutService.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import type { Config } from '../config.js';
import type { CanonicalTask } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';
import type { TaskStore } from '../edition/contracts.js';

const OWNER = 'user_owner';
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv_test', serverName: 'test', dataDir: '/tmp/runhq-test', databasePath: ':memory:', shell: '/bin/sh' } as unknown as Config;
const auth = { authenticate: async (token?: string): Promise<AuthResult> => ({ success: true, userId: token ?? OWNER, userName: 'owner', serverId: 'srv_test', isOwner: (token ?? OWNER) === OWNER }) } as unknown as AuthService;

function task(i: number, status: string, updatedAt: number): CanonicalTask {
  return {
    id: `ct_${i}`, serverId: 'srv_test', title: `Task ${i}`, description: `body ${i}\n` + 'x'.repeat(300), status,
    visibility: 'private', isPublished: false, workspaceChannelId: 'ch_todo', workspaceProjectId: 'proj_1',
    upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(updatedAt).toISOString(), updatedAt: new Date(updatedAt).toISOString(),
    createdByType: 'member', attachments: [{ id: `att_${i}`, storageKey: `k/${i}`, mimeType: 'image/png' }], sourceType: 'workspace', moderationStatus: 'approved', metadata: { big: 'y'.repeat(100) },
  } as unknown as CanonicalTask;
}

describe('GET /api/init?shape=lean', () => {
  let app: ReturnType<typeof createHttpServer>;
  let channelService: ChannelService;
  let jobService: JobService;
  let roleService: RoleService;
  let tasks: CanonicalTask[];

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    channelService = new ChannelService(db);
    const agentService = new AgentService(db, channelService);
    roleService = new RoleService(db);
    jobService = new JobService(db);
    roleService.ensureDefaultRoles(config.serverId);
    const states = new CanonicalTaskExecutionStateService(db);
    const canonicalTaskApi: TaskStore = { ...unconfiguredTaskStore(), listTasks: async () => tasks };
    const taskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, states);
    // 5 active + more settled than the window keeps, with distinct recency
    tasks = [
      ...Array.from({ length: 5 }, (_, i) => task(i, i % 2 ? 'pending' : 'in_progress', 1_000 + i)),
      ...Array.from({ length: RECENT_SETTLED_TODOS + 20 }, (_, i) => task(100 + i, i % 3 ? 'done' : 'deployed:denv_1', 10_000 + i)),
    ];
    app = createHttpServer({
      canonicalTaskApi,
      config, startTime: new Date(), db, auth, channelService, agentService,
      serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService,
      todoService: states, taskReadService, jobService,
    });
  });
  afterEach(() => closeDb());

  const init = async (shape?: string, as: string = OWNER) => {
    const res = await app.request(`/api/init${shape ? `?shape=${shape}` : ''}`, { headers: { Authorization: `Bearer ${as}` } });
    expect(res.status).toBe(200);
    return (await res.json()).data;
  };

  it('ships list-shaped rows for the active todos and the most recently settled ones, and an index of all', async () => {
    const data = await init('lean');
    expect(data.todos).toHaveLength(5 + RECENT_SETTLED_TODOS);
    const settled = data.todos.filter((t: any) => t.status !== 'pending' && t.status !== 'in_progress');
    // the most recent settled ones, newest first
    expect(settled.map((t: any) => t.updatedAt)).toEqual(settled.map((t: any) => t.updatedAt).slice().sort((a: number, b: number) => b - a));
    // …and exactly the top of the settled population by that recency (the merged
    // updatedAt also reflects local execution state, so compare against the index)
    const settledInIndex = data.todoIndex.filter((e: any) => e.status !== 'pending' && e.status !== 'in_progress').sort((a: any, b: any) => b.updatedAt - a.updatedAt);
    expect(settled.map((t: any) => t.id)).toEqual(settledInIndex.slice(0, RECENT_SETTLED_TODOS).map((e: any) => e.id));
    for (const t of data.todos) {
      expect(t.description).toBeUndefined();
      expect(t.attachments).toBeUndefined();
      expect(t.metadata).toBeUndefined();
      expect(t.descriptionPreview).toMatch(/^body \d+ x+…?$/);
    }
    expect(data.todoIndex).toHaveLength(tasks.length);
    expect(data.todoIndex[0]).toEqual({ id: expect.any(String), channelId: 'ch_todo', status: expect.any(String), isArchived: false, updatedAt: expect.any(Number), gitBranch: null, sourceType: 'native' });
  });

  it('drops the legacy channels array and every system prompt; the full shape is untouched', async () => {
    channelService.create({ serverId: 'srv_test', name: 'coder', enabledFeatures: ['agent'], agentConfig: { systemPrompt: 'You are a coder', model: 'opus' } } as any);
    const lean = await init('lean');
    expect(lean.channels).toBeUndefined();
    expect(lean.agents).toHaveLength(1);
    expect(lean.agents[0].systemPrompt).toBeUndefined();
    expect(lean.agents[0].model).toBe('opus');
    const agentChannel = lean.unifiedChannels.find((c: any) => c.name === 'coder');
    expect(agentChannel.agentConfig.systemPrompt).toBeUndefined();
    expect(agentChannel.agentConfig.model).toBe('opus');

    const full = await init();
    expect(full.channels).toHaveLength(full.unifiedChannels.length);
    expect(full.agents[0].systemPrompt).toBe('You are a coder');
    expect(full.todos).toHaveLength(tasks.length);
    expect(full.todos[0].description).toMatch(/^body/);
    expect(full.todoIndex).toBeUndefined();
  });

  it("carries the member's own saved pane layouts, so entering a project needs no request", async () => {
    const layouts = new TabLayoutService((getDb() as any).$client);
    layouts.put('srv_test', 'proj_1', OWNER, { openTabs: ['jobs'], activeTab: 'jobs' });
    layouts.put('srv_test', 'proj_1', 'user_other', { openTabs: ['files'], activeTab: 'files' });
    const data = await init('lean');
    expect(Object.keys(data.tabLayouts)).toEqual(['proj_1']);
    expect(data.tabLayouts.proj_1.activeTab).toBe('jobs');
    expect((await init('lean', 'user_other')).tabLayouts.proj_1.activeTab).toBe('files');
  });

  describe('agents=ids & channels=live', () => {
    /** A job with its backing agent channel, as JobCreator makes one. */
    const jobWithChannel = (name: string) => {
      const channel = channelService.createFromAgentInput({ serverId: 'srv_test', name: 'claude coder', model: 'opus' } as any);
      const job = jobService.create({ projectId: 'proj_1', name } as any, 'srv_test', null);
      jobService.setChannelId(job.id, channel.id);
      return { job, channel };
    };

    it('names agents by id instead of repeating each channel as an agent', async () => {
      const { channel } = jobWithChannel('live job');
      const data = await init('lean&agents=ids');
      expect(data.agentIds).toEqual([channel.id]);
      expect(data.agents).toEqual([]);
      expect(data.unifiedChannels.map((c: any) => c.id)).toContain(channel.id);
      // The lean shape a client that did not ask still gets: every agent, whole.
      expect((await init('lean')).agents.map((a: any) => a.id)).toEqual([channel.id]);
    });

    it('still sends whole the agents whose channel this viewer is not sent', async () => {
      const hidden = channelService.createFromAgentInput({ serverId: 'srv_test', name: 'secret coder' } as any);
      channelService.update(hidden.id, { isPrivate: true } as any);
      // Agent visibility is its own grant: everyone may view this agent,
      // though its channel stays private.
      const everyone = roleService.getEveryoneRole(config.serverId)!;
      roleService.setAgentOverride(hidden.id, { roleId: everyone.id, allow: { view_agent: true } as any });

      const data = await init('lean&agents=ids', 'user_member');
      expect(data.unifiedChannels.map((c: any) => c.id)).not.toContain(hidden.id);
      expect(data.agentIds).toContain(hidden.id);
      expect(data.agents.map((a: any) => a.id)).toEqual([hidden.id]);
    });

    it('leaves out the channels and agents of archived jobs', async () => {
      const live = jobWithChannel('live job');
      const archived = jobWithChannel('archived job');
      expect(jobService.archive(archived.job.id, 'deploy_promotion' as any)).toBe(true);

      const data = await init('lean&agents=ids&channels=live');
      const channelIds = data.unifiedChannels.map((c: any) => c.id);
      expect(channelIds).toContain(live.channel.id);
      expect(channelIds).not.toContain(archived.channel.id);
      expect(data.agentIds).toEqual([live.channel.id]);
      expect(Object.keys(data.chatMessageCounts)).not.toContain(archived.channel.id);

      // A chat room is not a job's own channel just because a job points at
      // it: before per-job channels (and on today's fallback) a job spawned
      // from a room recorded the ROOM. Archiving that job must not hide it.
      const room = channelService.create({ serverId: 'srv_test', name: 'general' } as any);
      const fromRoom = jobService.create({ projectId: 'proj_1', name: 'spawned in room' } as any, 'srv_test', null);
      jobService.setChannelId(fromRoom.id, room.id);
      const sharedLive = jobService.create({ projectId: 'proj_1', name: 'also in room' } as any, 'srv_test', null);
      jobService.setChannelId(sharedLive.id, room.id);
      jobService.archive(fromRoom.id, 'deploy_promotion' as any);
      const lone = channelService.create({ serverId: 'srv_test', name: 'old-room' } as any);
      // The room existed before the job it spawned.
      const fromLone = jobService.create({ projectId: 'proj_1', name: 'spawned later' } as any, 'srv_test', null);
      (getDb() as any).update(jobsTable).set({ createdAt: Date.now() + 5_000 }).where(eq(jobsTable.id, fromLone.id)).run();
      jobService.setChannelId(fromLone.id, lone.id);
      jobService.archive(fromLone.id, 'deploy_promotion' as any);
      const rooms = (await init('lean&agents=ids&channels=live')).unifiedChannels.map((c: any) => c.id);
      expect(rooms).toContain(room.id);
      expect(rooms).toContain(lone.id);

      // Not asked for: the archived job's channel is still there.
      expect((await init('lean')).unifiedChannels.map((c: any) => c.id)).toContain(archived.channel.id);
    });
  });
});
