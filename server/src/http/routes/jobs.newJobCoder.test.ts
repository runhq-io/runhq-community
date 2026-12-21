/**
 * New job's coder + model pick through `POST /api/jobs` and `GET /api/coders/new-job`:
 * the job runs the coder picked, its first conversation the model picked
 * (`Job.coderModel`), and the pick is what the dialog opens on next time.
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
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { UserUiPreferencesService } from '../../services/UserUiPreferencesService.js';
import { NewJobCoders } from '../../services/coder/newJobCoders.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';

const OWNER = 'u_owner';
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv', serverName: 't', dataDir: '/tmp/runhq-new-job-coder-test', databasePath: ':memory:', shell: '/bin/sh', flags: { WORKFLOWS_V1: false } } as unknown as Config;
const auth = { mode: 'cloud', authenticate: async (): Promise<AuthResult> => ({ success: true, userId: OWNER, userName: 'owner', isOwner: true }) } as unknown as AuthService;
const option = (value: string) => ({ value, resolvedModel: value, displayName: value, description: '' });

describe('New job coder pick', () => {
  let app: ReturnType<typeof createHttpServer>;
  let jobService: JobService;
  let channelService: ChannelService;
  let projectId: string;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    jobService = new JobService(db);
    const prefs = new UserUiPreferencesService((db as any).$client);
    const newJobCoders = new NewJobCoders({
      coderKinds: () => [{ kind: 'claude', label: 'Claude Code', loggedIn: true }, { kind: 'codex', label: 'Codex', loggedIn: true }],
      claudeModels: async () => [option('default'), option('opus')],
      codexModels: () => [option('default'), option('gpt-6-astra')],
      preferences: {
        get: (userId, key) => prefs.get(config.serverId, userId, key),
        set: (userId, key, value) => { prefs.set(config.serverId, userId, key, value); },
      },
    });
    projectId = new ProjectService(db).create({ name: 'P', serverId: config.serverId } as any).id;
    app = createHttpServer({
      config, startTime: new Date(), db, auth, channelService, agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService,
      eventBus: new ServerEventBus(), jobService, agentEntityService: new AgentEntityService(db, new WorkflowService(db)),
      projectService: new ProjectService(db), newJobCoders, canonicalTaskApi: unconfiguredTaskStore(),
    });
  });
  afterEach(() => closeDb());

  const call = (method: string, path: string, body?: Record<string, unknown>) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const createJob = (body: Record<string, unknown> = {}) => call('POST', '/api/jobs', { projectId, command: 'fix the build', ...body });
  const options = async () => (await (await call('GET', '/api/coders/new-job')).json()).data;

  it('runs the coder picked, records the model picked, and opens on that pick next time', async () => {
    expect((await options()).last).toBeNull();

    const res = await createJob({ coder: { kind: 'codex', model: 'gpt-6-astra' } });
    expect(res.status).toBe(201);
    const job = (await res.json()).data;
    expect(job.coderModel).toBe('gpt-6-astra');
    expect(channelService.get(job.channelId)?.name).toBe('Codex Coder');

    expect((await options()).last).toEqual({ kind: 'codex', model: 'gpt-6-astra' });
  });

  it('the coder’s default model is no model', async () => {
    const res = await createJob({ coder: { kind: 'claude', model: 'default' } });
    const job = (await res.json()).data;
    expect(job.coderModel).toBeNull();
    expect(channelService.get(job.channelId)?.name).toBe('Claude Coder');
    expect((await options()).last).toEqual({ kind: 'claude', model: null });
  });

  it('refuses a model the coder does not list, and makes no job', async () => {
    const res = await createJob({ coder: { kind: 'claude', model: 'gpt-6-astra' } });
    expect(res.status).toBe(400);
    expect(jobService.listByProject(projectId)).toHaveLength(0);
    expect((await options()).last).toBeNull();
  });

  it('a coder pick cannot ride along with an agent of its own', async () => {
    const res = await createJob({ coder: { kind: 'codex', model: null }, agentConfig: { name: 'x' } });
    expect(res.status).toBe(400);
  });

  it('a caller cannot set the model directly — only a checked pick does', async () => {
    const res = await createJob({ coderModel: '--dangerously-skip-permissions' });
    expect((await res.json()).data.coderModel).toBeNull();
  });

  it('no pick: Claude Code on its default, as before', async () => {
    const job = (await (await createJob()).json()).data;
    expect(job.coderModel).toBeNull();
    expect(channelService.get(job.channelId)?.name).toBe('Claude Coder');
    expect((await options()).last).toBeNull();
  });
});
