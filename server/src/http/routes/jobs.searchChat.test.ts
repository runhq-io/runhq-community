/**
 * GET /api/jobs/search-chat — the server half of the Jobs sidebar search.
 *
 * These run against the REAL `JobService` and `ChannelService` on an in-memory
 * database, not a stand-in. The route asks the service for the project's jobs
 * `{ includeArchived: true }` so the search reaches the archive; a mock that
 * merely honours that option proves the route passes it, and nothing at all
 * about whether the service acts on it. The two halves have to be wired
 * together for the endpoint to do its job, so they are tested together.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb } from '../../db/index.js';
import { ChannelService } from '../../services/ChannelService.js';
import { JobService } from '../../services/JobService.js';
import { createJobRoutes } from './jobs.js';

const SERVER_ID = 'ws_searchchat_test';
const PROJECT_ID = 'proj_1';

/** What an automatic sweep records when it takes a finished job off the board. */
const SWEEP_REASON = {
  kind: 'deploy_promotion',
  environmentId: 'denv_test',
  environmentName: 'production',
  deployId: 'dep_test',
  commitSha: 'abc1234',
  gitBranch: 'ticket-test',
  triggeredByUserId: null,
} as const;

/** Job ids, resolved per-test so assertions can name them. */
let jobWithMatch: string;
let jobWithoutMatch: string;
let jobWithoutChannel: string;
let archivedJobWithMatch: string;
let otherProjectJob: string;

function buildApp() {
  const db = initDb({ path: ':memory:' });
  const channelService = new ChannelService(db);
  const jobService = new JobService(db);

  /** A job with a channel whose conversation holds `said`. */
  const seed = (name: string, said: string | null) => {
    const job = jobService.create({ agentId: 'ae_test', projectId: PROJECT_ID, name }, SERVER_ID);
    if (said === null) return job.id;
    const channel = channelService.create({ name, serverId: SERVER_ID, enabledFeatures: ['chat', 'agent'] });
    channelService.addConversationMessage(channel.id, 'user', said);
    jobService.setChannelId(job.id, channel.id);
    return job.id;
  };

  jobWithMatch = seed('job-1', 'fix the widget collapse');
  jobWithoutMatch = seed('job-2', 'unrelated chatter');
  jobWithoutChannel = seed('job-3', null);
  archivedJobWithMatch = seed('job-4', 'the widget again, long ago');
  otherProjectJob = jobService.create(
    { agentId: 'ae_test', projectId: 'proj_2', name: 'job-5' },
    SERVER_ID,
  ).id;

  // job-4 goes the way most jobs go: a deploy ships its task and sweeps it.
  // Its chat is still the best record of what was done, so the search has to
  // reach it — `listByProject` hides archived rows unless asked not to.
  const archived = jobService.archive(archivedJobWithMatch, SWEEP_REASON);
  if (!archived) throw new Error('fixture: job-4 was not archived');

  // createJobRoutes only touches jobService + channelService for this route;
  // the rest of RouteDeps is unused here.
  const app = createJobRoutes({
    config: { serverId: 'srv' },
    roleService: {},
    jobService,
    channelService,
  } as any);
  return { app, jobService };
}

describe('GET /api/jobs/search-chat', () => {
  let app: ReturnType<typeof buildApp>['app'];
  let jobService: JobService;
  beforeEach(() => { ({ app, jobService } = buildApp()); });
  afterEach(() => closeDb());

  it('the fixture archive really is archived — the live list does not have it', () => {
    // Guards the test above from passing for the wrong reason: if `archive()`
    // silently no-opped, "archived jobs are searched" would prove nothing.
    const live = jobService.listByProject(PROJECT_ID).map((j) => j.id);
    expect(live).not.toContain(archivedJobWithMatch);
    expect(live).toContain(jobWithMatch);
  });

  it('returns job IDs whose chat content matches — archived jobs included', async () => {
    const res = await app.request(`/jobs/search-chat?tankId=${PROJECT_ID}&q=widget`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect([...body.data].sort()).toEqual([jobWithMatch, archivedJobWithMatch].sort());
  });

  it('leaves out jobs of the project whose chat does not match, and jobs with no chat at all', async () => {
    const res = await app.request(`/jobs/search-chat?tankId=${PROJECT_ID}&q=widget`);
    const body = await res.json();
    expect(body.data).not.toContain(jobWithoutMatch);
    expect(body.data).not.toContain(jobWithoutChannel);
  });

  it('stays inside the requested project', async () => {
    const res = await app.request(`/jobs/search-chat?tankId=${PROJECT_ID}&q=widget`);
    const body = await res.json();
    expect(body.data).not.toContain(otherProjectJob);
  });

  it('returns [] for a query shorter than 2 chars', async () => {
    const res = await app.request(`/jobs/search-chat?tankId=${PROJECT_ID}&q=w`);
    expect(await res.json()).toEqual({ success: true, data: [] });
  });

  it('400s when tankId is missing', async () => {
    const res = await app.request('/jobs/search-chat?q=widget');
    expect(res.status).toBe(400);
  });

  it('returns [] when nothing matches', async () => {
    const res = await app.request(`/jobs/search-chat?tankId=${PROJECT_ID}&q=nonexistent`);
    expect(await res.json()).toEqual({ success: true, data: [] });
  });
});
