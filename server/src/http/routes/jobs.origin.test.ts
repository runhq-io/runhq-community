/**
 * POST /api/jobs records which tool started the job (`Job.origin`), the mark
 * the Jobs list draws a system job with: the tool the caller names (Evolve,
 * Analytics), else the tool that filed the job's task (Settings › SDK's
 * hand-off, whose job a person starts from the task later), else none.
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
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv', serverName: 't', dataDir: '/tmp/runhq-jobs-origin-test', databasePath: ':memory:', shell: '/bin/sh', flags: { WORKFLOWS_V1: false } } as unknown as Config;
const auth = { mode: 'cloud', authenticate: async (): Promise<AuthResult> => ({ success: true, userId: OWNER, userName: 'owner', isOwner: true }) } as unknown as AuthService;

const canonicalTask = (id: string, origin: string | null): CanonicalTask => ({ id, serverId: 'srv', title: 'Set up RunHQ in this app', description: 'Add the script to every page', status: 'pending', visibility: 'private', isPublished: false, workspaceChannelId: 'ch_todo', workspaceProjectId: null, upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(), createdByType: 'member', attachments: null, sourceType: 'workspace', moderationStatus: 'approved', metadata: null, origin } as unknown as CanonicalTask);

describe('POST /api/jobs — origin', () => {
  let app: ReturnType<typeof createHttpServer>;
  let projectId: string;
  let agentId: string;
  const todoIds: Record<string, string> = {};

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    const jobService = new JobService(db);
    const agentEntityService = new AgentEntityService(db, new WorkflowService(db));
    const projectService = new ProjectService(db);
    const states = new CanonicalTaskExecutionStateService(db);
    const eventBus = new ServerEventBus();
    const tasks = [canonicalTask('ct_sdk', 'settings'), canonicalTask('ct_own', null)];
    todoIds.sdk = states.ensureCanonicalTaskExecutionState(tasks[0]).todoId;
    todoIds.own = states.ensureCanonicalTaskExecutionState(tasks[1]).todoId;
    const canonicalTaskApi: TaskStore = {
      ...unconfiguredTaskStore(),
      listTasks: async () => tasks,
      getTask: async (id: string) => tasks.find((t) => t.id === id) ?? null,
      listComments: async () => [],
    };
    const taskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, states, jobService, eventBus);
    projectId = projectService.create({ name: 'P', serverId: config.serverId, startingFolder: '/tmp/runhq-jobs-origin-test/repo' } as any).id;
    agentId = agentEntityService.create({ serverId: config.serverId, name: 'coder' }).id;
    app = createHttpServer({ canonicalTaskApi, config, startTime: new Date(), db, auth, channelService, agentService: new AgentService(db, channelService), serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService, eventBus, jobService, agentEntityService, projectService, todoService: states, taskReadService });
  });
  afterEach(() => closeDb());

  const create = async (body: Record<string, unknown>) => {
    const res = await app.request('/api/jobs', { method: 'POST', headers: { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId, projectId, createBranch: false, ...body }) });
    expect(res.status).toBe(201);
    return (await res.json()).data;
  };

  it('keeps the tool the caller names', async () => {
    expect((await create({ name: 'Ship it', command: 'deploy it', origin: 'deploy' })).origin).toBe('deploy');
  });

  it('inherits the tool that filed the task, though a person started the job', async () => {
    const job = await create({ todoId: todoIds.sdk });
    expect(job.origin).toBe('settings');
    expect(job.startedByUserId).toBe(OWNER);
  });

  it('a person\'s own job has none, and an unknown tool id is not stored', async () => {
    expect((await create({ todoId: todoIds.own })).origin).toBeNull();
    expect((await create({ command: 'fix the header' })).origin).toBeNull();
    expect((await create({ command: 'fix the footer', origin: 'not-a-tool' })).origin).toBeNull();
  });
});
