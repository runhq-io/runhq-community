/**
 * The real HTTP stack with a private browser job in it, for the privacy attack tests: the routes, RoleService,
 * JobPrivacy and the /jobs/:id guard as `server.ts` wires them, with members' tokens of the shape
 * "user_<id>_<role>" (role "owner" is the workspace owner, god mode in RoleService).
 *
 * Charlie has a browser connected and starts the browser job; Alice owns the workspace; Dave is another member.
 * Every member may run jobs and talk to agents: the rule (the team reads it, only Charlie instructs it) must hold even
 * when the roles allow it all.
 *
 * Test support only (no route or service imports it).
 */
import { createHttpServer } from '../../http/server.js';
import { initDb, getDb } from '../../db/index.js';
import { ChannelService } from '../ChannelService.js';
import { AgentService } from '../AgentService.js';
import { ServerSettingsService } from '../ServerSettingsService.js';
import { ChatChannelService } from '../ChatChannelService.js';
import { RoleService } from '../RoleService.js';
import { JobService } from '../JobService.js';
import { AgentEntityService } from '../AgentEntityService.js';
import { ProjectService } from '../TankService.js';
import { WorkflowService } from '../../workflow/service.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';
import { JobPrivacy } from './JobPrivacy.js';
import { keepPrivateAgentsOutOfRooms } from './privateAgents.js';
import { publishPrivateJobWork } from './publishPrivateJobWork.js';
import type { BrowserJobs } from '../../edition/jobBrowsers.js';
import type { Database } from 'better-sqlite3';

export const OWNER = 'user_alice_owner';
export const CHARLIE = 'user_charlie_member';
export const DAVE = 'user_dave_member';

export const h = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001, host: '0.0.0.0', serverId: 'ws_test', serverName: 'Test', authMode: 'cloud', staticToken: null, cloudApiUrl: null,
    serverToken: null, serverSessionPublicKey: null, databasePath: ':memory:', dataDir: './data', apiUrl: null, anthropicApiKey: null,
    publicUrl: null, previewDomain: null, clientUrl: null, previewWidgetJsUrl: null, version: '0.1.0', flags: { WORKFLOWS_V1: false },
    workflowsServiceAuthToken: null, workflowSecretsAllowlist: [],
    ...overrides,
  };
}

export const memberAuth: AuthService = {
  mode: 'cloud',
  networkRefusal: () => null,
  async authenticate(token: string | undefined): Promise<AuthResult> {
    const parts = (token ?? '').split('_');
    if (parts.length < 3 || parts[0] !== 'user') return { success: false, error: 'bad token' };
    return { success: true, userId: parts[1], userName: parts[1], userEmail: `${parts[1]}@t.test`, isOwner: parts[2] === 'owner' };
  },
};

export type HttpDeps = Parameters<typeof createHttpServer>[0];

export interface PrivacyHarness {
  app: ReturnType<typeof createHttpServer>;
  config: Config;
  privacy: JobPrivacy;
  jobService: JobService;
  channelService: ChannelService;
  agentService: AgentService;
  roleService: RoleService;
  projectService: ProjectService;
  agentEntityService: AgentEntityService;
  eventBus: ServerEventBus;
  /** Charlie's browser job. */
  job: { id: string; channelId: string; projectId: string };
  /** A job of the team's, started by Dave (his own channel, as an attacker would use). */
  teamJob: { id: string; channelId: string };
  start: (who: string, body: Record<string, unknown>) => Promise<Response>;
}

/**
 * Build the stack. `extra` adds or replaces route dependencies (a terminal manager, a file service…); `lookups`
 * replaces how JobPrivacy joins terminal sessions to jobs (the real server asks the terminal manager).
 */
export async function privacyHarness(opts: {
  config?: Partial<Config>;
  extra?: (services: { jobService: JobService; channelService: ChannelService; privacy: JobPrivacy; eventBus: ServerEventBus; projectService: ProjectService }) => Partial<HttpDeps>;
  jobOfTerminal?: (sessionId: string) => string | null;
  /** How a private job's work is published (publishPrivateJobWork's `publishPrivateBranch`). Absent: not wired. */
  publishPrivateBranch?: (job: { id: string; projectId: string | null }) => Promise<{ branch: string } | null>;
} = {}): Promise<PrivacyHarness> {
  const config = testConfig(opts.config);
  initDb({ path: ':memory:' });
  const db = getDb();
  const channelService = new ChannelService(db);
  const roleService = new RoleService(db);
  roleService.ensureDefaultRoles(config.serverId);
  const everyone = roleService.getEveryoneRole(config.serverId)!;
  roleService.updateRole(everyone.id, { permissions: { ...everyone.permissions, manage_jobs: true, view_agent: true, interact_agent: true, view_channel: true, send_messages: true, manage_todos: true, manage_agent: true } });
  const jobService = new JobService(db);
  const agentEntityService = new AgentEntityService(db, new WorkflowService(db));
  const projectService = new ProjectService(db);
  const eventBus = new ServerEventBus();
  const privacy = new JobPrivacy((db as unknown as { $client: Database }).$client);
  privacy.attach({
    channelOf: (id) => jobService.get(id)?.channelId ?? null,
    jobOfTerminal: (sessionId) => opts.jobOfTerminal?.(sessionId) ?? null,
    jobOfChannel: (ch) => jobService.jobIdOfChannel(ch),
    channelOfMessage: (messageId) => channelService.getChatMessageMeta(messageId)?.channelId ?? null,
  });
  roleService.setPrivateAccess((id, userId) => privacy.accessOf(id, userId));
  roleService.setMessageChannel((messageId) => channelService.getChatMessageMeta(messageId)?.channelId ?? null);
  keepPrivateAgentsOutOfRooms(channelService, privacy, (id) => jobService.get(id)?.channelId);
  jobService.setBranchPrivacy({ owners: (branch) => privacy.privateJobsOnBranch(branch), record: (jobId, branch) => privacy.recordBranch(jobId, branch) });
  jobService.setTaskPrivacy(privacy);
  // Charlie has a browser connected; Dave has none.
  const browserJobs: BrowserJobs = {
    canStartBrowserJob: (memberId) => memberId === 'charlie',
    startBrowserJob: async (j, memberId) => { privacy.makePrivate(j.id, memberId!, 'browser'); },
    // The shared rule (services/privacy/publishPrivateJobWork.ts), over the harness's privacy and publisher.
    publishJobWork: (job, userId, asJob) => publishPrivateJobWork({ privacy, ...(opts.publishPrivateBranch ? { publishPrivateBranch: opts.publishPrivateBranch } : {}) }, job, userId, asJob),
  };
  const agentService = new AgentService(db, channelService);
  const app = createHttpServer({
    config, startTime: new Date(), db, auth: memberAuth, channelService, agentService,
    serverSettingsService: new ServerSettingsService(db), chatChannelService: new ChatChannelService(db), roleService,
    eventBus, jobService, agentEntityService, projectService, jobPrivacy: privacy,
    canonicalTaskApi: unconfiguredTaskStore(),
    browserJobs,
    ...(opts.extra?.({ jobService, channelService, privacy, eventBus, projectService }) ?? {}),
  } as HttpDeps);
  const project = projectService.create({ name: 'P', serverId: config.serverId });
  const agent = agentEntityService.create({ serverId: config.serverId, name: 'coder' });
  const start = async (who: string, body: Record<string, unknown>) =>
    app.request('/api/jobs', { method: 'POST', headers: h(who), body: JSON.stringify({ agentId: agent.id, projectId: project.id, ...body }) });
  const res = await start(CHARLIE, { command: 'sign in to the admin panel and export the users', remoteBrowser: true });
  if (res.status !== 201) throw new Error(`browser job not created: ${res.status} ${await res.text()}`);
  const job = (await res.json()).data as { id: string; channelId: string };
  const teamRes = await start(DAVE, { command: 'fix the signup form' });
  if (teamRes.status !== 201) throw new Error(`team job not created: ${teamRes.status}`);
  const teamJob = (await teamRes.json()).data as { id: string; channelId: string };
  return { app, config, privacy, jobService, channelService, agentService, roleService, projectService, agentEntityService, eventBus, job: { ...job, projectId: project.id }, teamJob, start };
}
