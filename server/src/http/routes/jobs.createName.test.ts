/**
 * POST /api/jobs: a name the caller gives is the job's name.
 *
 * The route used to overwrite `body.name` with a first-five-words seed of the
 * task (or command) and then swap in an AI label behind the response, so a
 * caller that knows exactly what the job is (Evolve's "Assess generation 3")
 * could not name it. An explicit non-empty name is now authoritative: no seed,
 * no refinement. Without one, the seed + refinement still name the job.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const refine = vi.hoisted(() => vi.fn(async () => 'refined label'));
vi.mock('../../utils/generateTitleFromDescription.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/generateTitleFromDescription.js')>()),
  generateTitleFromDescription: refine,
}));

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
import { JOB_NAME_MAX_LENGTH } from './jobs.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import type { CanonicalTask } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';
import type { TaskStore } from '../../edition/contracts.js';

const OWNER = 'u_owner';
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv', serverName: 't', dataDir: '/tmp/runhq-jobs-name-test', databasePath: ':memory:', shell: '/bin/sh', flags: { WORKFLOWS_V1: false } } as unknown as Config;
const auth = { mode: 'cloud', authenticate: async (): Promise<AuthResult> => ({ success: true, userId: OWNER, userName: 'owner', isOwner: true }) } as unknown as AuthService;
const LONG_COMMAND = 'read the latest data for this generation and submit an opinion on every variation';

describe('POST /api/jobs — job name', () => {
  let app: ReturnType<typeof createHttpServer>;
  let jobService: JobService;
  let projectId: string;
  let todoId: string;

  beforeEach(() => {
    refine.mockClear();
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
    const task = { id: 'ct_1', serverId: 'srv', title: 'Evolve: build generation 4', description: 'a body of more than five words for the seed', status: 'pending', visibility: 'private', isPublished: false, workspaceChannelId: 'ch_todo', workspaceProjectId: null, upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(1).toISOString(), updatedAt: new Date(1).toISOString(), createdByType: 'member', attachments: null, sourceType: 'workspace', moderationStatus: 'approved', metadata: null } as unknown as CanonicalTask;
    todoId = states.ensureCanonicalTaskExecutionState(task).todoId;
    const canonicalTaskApi: TaskStore = {
      ...unconfiguredTaskStore(),
      listTasks: async () => [task],
      getTask: async () => task,
      listComments: async () => [],
    };
    const taskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, states, jobService, eventBus);
    projectId = projectService.create({ name: 'P', serverId: config.serverId, startingFolder: '/tmp/runhq-jobs-name-test/repo' } as any).id;
    app = createHttpServer({ canonicalTaskApi, config, startTime: new Date(), db, auth, channelService, agentService: new AgentService(db, channelService), serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService, eventBus, jobService, agentEntityService, projectService, todoService: states, taskReadService });
  });
  afterEach(() => closeDb());

  const create = (body: Record<string, unknown>) => app.request('/api/jobs', {
    method: 'POST',
    headers: { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, createBranch: false, agentConfig: { name: 'Claude', character: 'bot', template: 'claude' }, ...body }),
  });
  /** Lets the fire-and-forget refinement (when there is one) settle. */
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it('uses a caller-supplied name, trimmed, and never seeds or refines it (command job)', async () => {
    const res = await create({ command: LONG_COMMAND, name: '  Assess generation 3  ' });
    expect(res.status).toBe(201);
    const { data: job } = await res.json();
    expect(job.name).toBe('Assess generation 3');
    await settle();
    expect(refine).not.toHaveBeenCalled();
    expect(jobService.get(job.id)?.name).toBe('Assess generation 3');
  });

  it('uses a caller-supplied name over the task title seed (task job)', async () => {
    const res = await create({ todoId, name: 'Evolve: build generation 4' });
    expect(res.status).toBe(201);
    const { data: job } = await res.json();
    expect(job.name).toBe('Evolve: build generation 4');
    await settle();
    expect(refine).not.toHaveBeenCalled();
    expect(jobService.get(job.id)?.name).toBe('Evolve: build generation 4');
  });

  it('without a name (or with a blank one) still seeds from the command and refines behind the response', async () => {
    for (const name of [undefined, '   ']) {
      refine.mockClear();
      const res = await create({ command: LONG_COMMAND, ...(name === undefined ? {} : { name }) });
      expect(res.status).toBe(201);
      const { data: job } = await res.json();
      expect(job.name).toBe('read the latest data for');
      await vi.waitFor(() => expect(jobService.get(job.id)?.name).toBe('refined label'));
      expect(refine).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses a non-string or over-long name instead of altering it', async () => {
    const wrongType = await create({ command: LONG_COMMAND, name: 42 });
    expect(wrongType.status).toBe(400);
    expect((await wrongType.json()).error).toBe('name must be a string');
    const tooLong = await create({ command: LONG_COMMAND, name: 'x'.repeat(JOB_NAME_MAX_LENGTH + 1) });
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error).toBe(`name must be at most ${JOB_NAME_MAX_LENGTH} characters`);
    expect(jobService.listByProject(projectId)).toHaveLength(0);
  });
});
