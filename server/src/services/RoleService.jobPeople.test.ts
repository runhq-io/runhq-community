/**
 * A job is its own people's, and "See everyone's jobs" opens everyone else's.
 *
 * The reported bug: a member opened HER OWN job and got a blank pane — no
 * conversation, no Resume, nothing saying why. Every check on a job's content
 * (its terminals, transcript, graph) asked her ROLE for `view_agent` /
 * `manage_jobs` on the job's channel and never asked whose job it was, and
 * @everyone has neither. Now the job's owner and whoever started it hold all
 * of it whatever their roles, and `view_jobs` lets teammates open (not act on)
 * everyone else's.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { RoleService } from './RoleService.js';
import { JobService } from './JobService.js';

const SERVER = 'ws_jobpeople';

describe('RoleService — a job is its own people’s', () => {
  let roles: RoleService;
  let jobs: JobService;
  let channelId: string;

  const everyoneSeesJobs = (on: boolean) => {
    const everyone = roles.getEveryoneRole(SERVER)!;
    roles.updateRole(everyone.id, { permissions: { ...everyone.permissions, view_jobs: on } });
  };
  const can = (userId: string, flag: Parameters<RoleService['hasAgentPermission']>[3]) =>
    roles.hasAgentPermission(SERVER, userId, channelId, flag);

  beforeEach(() => {
    initDb({ path: ':memory:' });
    roles = new RoleService(getDb());
    jobs = new JobService(getDb());
    roles.setJobPeople({
      ofChannel: (id) => jobs.jobPeopleOfChannel(id),
      ofChannels: (ids) => jobs.jobPeopleOfChannels(ids),
    });
    roles.ensureDefaultRoles(SERVER);
    const job = jobs.create({ agentId: 'ae_1', projectId: 'proj_1', name: 'H-2. 메인 BEST 패키지' }, SERVER, 'joyce');
    channelId = `ch_${job.id}`;
    jobs.setChannelId(job.id, channelId);
  });
  afterEach(() => closeDb());

  it('gives the member who started it all of it, with @everyone granting none of it', () => {
    everyoneSeesJobs(false);
    for (const flag of ['view_agent', 'interact_agent', 'manage_jobs', 'view_channel'] as const) {
      expect(can('joyce', flag)).toBe(true);
    }
    expect(can('teammate', 'view_agent')).toBe(false);
  });

  it('gives its owner all of it too, when it was reassigned to them', () => {
    everyoneSeesJobs(false);
    const job = jobs.listByChannel(channelId)[0]!;
    jobs.setOwner(job.id, 'noah');
    expect(can('noah', 'manage_jobs')).toBe(true);
    // Reassigning does not take it from who started it.
    expect(can('joyce', 'manage_jobs')).toBe(true);
  });

  it('stays theirs once archived', () => {
    everyoneSeesJobs(false);
    const job = jobs.listByChannel(channelId)[0]!;
    jobs.archiveByUser(job.id, 'admin');
    expect(can('joyce', 'view_agent')).toBe(true);
    expect(can('joyce', 'manage_jobs')).toBe(true);
  });

  it('lets a teammate open it with "See everyone’s jobs", but not act on it', () => {
    everyoneSeesJobs(true);
    expect(can('teammate', 'view_agent')).toBe(true);
    expect(can('teammate', 'interact_agent')).toBe(false);
    expect(can('teammate', 'manage_jobs')).toBe(false);
  });

  it('lists the job’s agent for its people and for teammates who may see everyone’s jobs', () => {
    everyoneSeesJobs(false);
    const agent = { id: channelId, categoryId: null } as never;
    expect(roles.filterVisibleAgents(SERVER, 'joyce', [agent])).toHaveLength(1);
    expect(roles.filterVisibleAgents(SERVER, 'teammate', [agent])).toHaveLength(0);
    everyoneSeesJobs(true);
    expect(roles.filterVisibleAgents(SERVER, 'teammate', [agent])).toHaveLength(1);
  });

  it('gives nothing extra on a channel that backs no job', () => {
    everyoneSeesJobs(true);
    expect(roles.hasAgentPermission(SERVER, 'teammate', 'ch_plain', 'view_agent')).toBe(false);
  });

  it('still lets a teammate’s browser-job privacy win over ownership grants', () => {
    // Privacy is applied outside the job grants: another member's browser job
    // a viewer may not read stays closed, whatever "See everyone's jobs" says.
    everyoneSeesJobs(true);
    roles.setPrivateAccess((id, userId) => (id === channelId && userId !== 'joyce' ? 'none' : 'all'));
    expect(can('teammate', 'view_agent')).toBe(false);
    expect(can('joyce', 'interact_agent')).toBe(true);
  });
});
