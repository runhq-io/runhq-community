/**
 * POST /api/jobs answers as soon as the job exists.
 *
 * Measured on the rig with a production-like 600 ms BE round trip: 3.4 s
 * before the response, for a job with no worktree — five serial reads of the
 * same task from the BE (title seed, the assignment, a re-read for the event,
 * the launch template, the task prompt), then worktree provisioning (`git
 * fetch` + `worktree add`: 1.3–4 s on the monorepo) and the agent launch,
 * all before the client could close its modal. The row and its backing
 * channel are local and take milliseconds; everything after them reaches
 * every client as `job:change` events anyway. So: one authoritative task
 * read, the row, the channel, the assignment, the response — and the
 * worktree, the prompt and the launch continue behind it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv', serverName: 't', dataDir: '/tmp/runhq-jobs-test', databasePath: ':memory:', shell: '/bin/sh', flags: { WORKFLOWS_V1: false } } as unknown as Config;
const auth = { mode: 'cloud', authenticate: async (): Promise<AuthResult> => ({ success: true, userId: OWNER, userName: 'owner', isOwner: true }) } as unknown as AuthService;
const BE_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('POST /api/jobs — time to response', () => {
  let app: ReturnType<typeof createHttpServer>;
  let eventBus: ServerEventBus;
  let beReads: number;
  let worktreeCreated: number;
  let projectId: string;
  let agentId: string;
  let todoId: string;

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
    eventBus = new ServerEventBus();
    const task = { id: 'ct_1', serverId: 'srv', title: 'Ship the thing', description: 'a body of more than five words for the seed', status: 'pending', visibility: 'private', isPublished: false, workspaceChannelId: 'ch_todo', workspaceProjectId: null, upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(), createdByType: 'member', attachments: null, sourceType: 'workspace', moderationStatus: 'approved', metadata: null } as unknown as CanonicalTask;
    todoId = states.ensureCanonicalTaskExecutionState(task).todoId;
    const canonicalTaskApi: TaskStore = {
      ...unconfiguredTaskStore(),
      listTasks: async () => { beReads++; await sleep(BE_MS); return [task]; },
      getTask: async () => { beReads++; await sleep(BE_MS); return task; },
      listComments: async () => { await sleep(BE_MS); return []; },
    };
    const taskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, states, jobService, eventBus);
    beReads = 0;
    const project = projectService.create({ name: 'P', serverId: config.serverId, startingFolder: '/tmp/runhq-jobs-test/repo' } as any);
    projectId = project.id;
    agentId = agentEntityService.create({ serverId: config.serverId, name: 'coder' }).id;
    worktreeCreated = 0;
    const worktreeManager = { create: async () => { await sleep(1000); worktreeCreated++; return { branch: 'job/x', worktreePath: '/tmp/runhq-jobs-test/wt', commitHash: 'abc' }; } } as any;
    app = createHttpServer({ canonicalTaskApi, config, startTime: new Date(), db, auth, channelService, agentService: new AgentService(db, channelService), serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService, eventBus, jobService, agentEntityService, projectService, todoService: states, taskReadService, worktreeManager });
  });
  afterEach(() => closeDb());

  it('responds after one task read and the local writes; the worktree lands behind it as a job update', async () => {
    const jobEvents: string[] = [];
    eventBus.on('job:change', (job, action) => jobEvents.push(`${action}${job.gitBranch ? ':' + job.gitBranch : ''}`));
    const t0 = performance.now();
    const res = await app.request('/api/jobs', { method: 'POST', headers: { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId, projectId, todoId, createBranch: true }) });
    const ms = performance.now() - t0;
    expect(res.status).toBe(201);
    const { data: job } = await res.json();
    expect(job.channelId).toBeTruthy();
    expect(job.objective).toBe('Ship the thing');
    // One BE read (the task; the viewer had no snapshot yet), never the worktree's second.
    expect(beReads).toBe(1);
    expect(worktreeCreated).toBe(0);
    expect(ms).toBeLessThan(BE_MS + 700);
    expect(jobEvents).toEqual(['created']);
    // The client already sees the job; the branch arrives as an update.
    await vi.waitFor(() => expect(worktreeCreated).toBe(1), { timeout: 4000 });
    await vi.waitFor(() => expect(jobEvents).toContain('updated:job/x'), { timeout: 2000 });
  });

  it('a viewer who has just hydrated waits on no ticket-store read: the task comes from their snapshot', async () => {
    await app.request('/api/init?shape=lean', { headers: { Authorization: `Bearer ${OWNER}` } });
    beReads = 0;
    const t0 = performance.now();
    const res = await app.request('/api/jobs', { method: 'POST', headers: { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId, projectId, todoId, createBranch: false }) });
    const ms = performance.now() - t0;
    expect(res.status).toBe(201);
    expect((await res.json()).data.objective).toBe('Ship the thing');
    // Faster than one store round trip: no read was on the response path.
    expect(ms).toBeLessThan(BE_MS);
    // Behind the response, the launch reads the task's full context (its comments and attachments) for the coder's
    // prompt (TaskExecutionContextService) — the one read, and it is the launch's, not the response's.
    await vi.waitFor(() => expect(beReads).toBe(1), { timeout: 2000 });
  });
});
