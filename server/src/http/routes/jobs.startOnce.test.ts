/**
 * Starting a task's job is idempotent while that job is open. Regression:
 * the desktop client froze for ~6 s on the Jobs page,
 * the Start presses queued behind the freeze reached POST /api/jobs together,
 * and each made its own job — five coders on one widget ticket, all "started"
 * by the member who pressed Start.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { RoleService } from '../../services/RoleService.js';
import { JobService } from '../../services/JobService.js';
import { AgentEntityService } from '../../services/AgentEntityService.js';
import { ProjectService } from '../../services/TankService.js';
import { WorkflowService } from '../../workflow/service.js';
import { CanonicalTaskExecutionStateService } from '../../services/CanonicalTaskExecutionStateService.js';
import { WorkspaceTaskReadService } from '../../services/WorkspaceTaskReadService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import type { CanonicalTask } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';
import type { TaskStore } from '../../edition/contracts.js';

const OWNER = 'u_owner';
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv', serverName: 't', dataDir: '/tmp/runhq-jobs-start-once-test', databasePath: ':memory:', shell: '/bin/sh', flags: { WORKFLOWS_V1: false } } as unknown as Config;
const auth = { mode: 'cloud', authenticate: async (): Promise<AuthResult> => ({ success: true, userId: OWNER, userName: 'owner', isOwner: true }) } as unknown as AuthService;

const widgetTask = (id: string): CanonicalTask => ({ id, serverId: 'srv', title: 'Credits balance not displayed on Account page', description: 'The credits section shows a dash', status: 'pending', visibility: 'private', isPublished: false, workspaceChannelId: 'ch_todo', workspaceProjectId: null, upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(), createdByType: 'external', attachments: null, sourceType: 'widget', moderationStatus: 'approved', metadata: null, origin: null } as unknown as CanonicalTask);

describe('POST /api/jobs — a task has one open job', () => {
  let app: ReturnType<typeof createHttpServer>;
  let jobService: JobService;
  let projectId: string;
  let agentId: string;
  let todoId: string;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    jobService = new JobService(db);
    const agentEntityService = new AgentEntityService(db, new WorkflowService(db));
    const projectService = new ProjectService(db);
    const states = new CanonicalTaskExecutionStateService(db);
    const eventBus = new ServerEventBus();
    const tasks = [widgetTask('ct_widget')];
    todoId = states.ensureCanonicalTaskExecutionState(tasks[0]).todoId;
    // The BE read can be slow (0.4–0.9 s): every concurrent start
    // awaits it before reaching jobService.create, which is the race window.
    const canonicalTaskApi: TaskStore = {
      ...unconfiguredTaskStore(),
      listTasks: async () => tasks,
      getTask: async (id: string) => { await new Promise((r) => setTimeout(r, 20)); return tasks.find((t) => t.id === id) ?? null; },
      listComments: async () => [],
    };
    const taskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, states, jobService, eventBus);
    projectId = projectService.create({ name: 'P', serverId: config.serverId, startingFolder: '/tmp/runhq-jobs-start-once-test/repo' } as any).id;
    agentId = agentEntityService.create({ serverId: config.serverId, name: 'coder' }).id;
    app = createHttpServer({ canonicalTaskApi, config, startTime: new Date(), db, auth, channelService, agentService: new AgentService(db, channelService), serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService, eventBus, jobService, agentEntityService, projectService, todoService: states, taskReadService });
  });
  afterEach(() => closeDb());

  const start = (body: Record<string, unknown> = {}) =>
    app.request('/api/jobs', { method: 'POST', headers: { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId, projectId, todoId, createBranch: false, ...body }) });

  it('five Start presses at once (a frozen client flushing its queued clicks) make one job', async () => {
    const responses = await Promise.all(Array.from({ length: 5 }, () => start()));
    const ids = await Promise.all(responses.map(async (r) => (await r.json()).data.id as string));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(ids).size).toBe(1);
    expect(jobService.listByTodoId(todoId)).toHaveLength(1);
  });

  it('a later Start on the task opens the job it already has', async () => {
    const first = await (await start()).json();
    const again = await start();
    expect(again.status).toBe(200);
    expect((await again.json()).data.id).toBe(first.data.id);
    expect(jobService.listByTodoId(todoId)).toHaveLength(1);
  });

  it('a task whose job failed opens that job to resume, not a second one', async () => {
    const first = (await (await start()).json()).data;
    // Failure is not a status: the job keeps its error and rests, resumable.
    jobService.updateStatus(first.id, 'idle', { error: 'Claude exited with code 1' });
    const again = await start();
    expect(again.status).toBe(200);
    const body = (await again.json()).data;
    expect(body.id).toBe(first.id);
    expect(body.error).toBe('Claude exited with code 1');
    expect(jobService.listByTodoId(todoId)).toHaveLength(1);
  });

  it('a task whose job is closing can be started again', async () => {
    const first = (await (await start()).json()).data;
    jobService.updateStatus(first.id, 'closing');
    const again = await start();
    expect(again.status).toBe(201);
    expect((await again.json()).data.id).not.toBe(first.id);
  });

  it('a task whose job has finished can be started again', async () => {
    const first = (await (await start()).json()).data;
    jobService.updateStatus(first.id, 'completed');
    const again = await start();
    expect(again.status).toBe(201);
    expect((await again.json()).data.id).not.toBe(first.id);
  });

  it('a task whose job was archived can be started again', async () => {
    const first = (await (await start()).json()).data;
    jobService.updateStatus(first.id, 'completed');
    jobService.archiveByUser(first.id, OWNER);
    const again = await start();
    expect(again.status).toBe(201);
    expect((await again.json()).data.id).not.toBe(first.id);
  });
});
