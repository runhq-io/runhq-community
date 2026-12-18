/**
 * A member's own job, over HTTP, as a plain member.
 *
 * The reported bug: a team member opened HER OWN job (ended and archived by
 * the deployed-jobs sweep) and got a blank pane with no way back. Every door to
 * a job's content asked her role — `view_agent` on the job's channel, the
 * server-wide `manage_jobs` — and @everyone has neither; whose job it was never
 * counted. These run the real routes with @everyone at its plain-member
 * defaults ("See everyone's jobs" off) and the job lookup wired as in
 * server.ts: the job's own people get all of it, a teammate gets it only with
 * "See everyone's jobs", and acting on it stays with its people and Manage jobs.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS } from '@runhq/server-protocol';
import { closeDb } from '../../db/index.js';
import { privacyHarness, h, CHARLIE, DAVE, type PrivacyHarness } from '../../services/privacy/privacyHttpHarness.js';

let t: PrivacyHarness;

/** @everyone as a plain member's: the defaults, with "See everyone's jobs" as given. */
function everyoneSeesJobs(on: boolean) {
  const everyone = t.roleService.getEveryoneRole(t.config.serverId)!;
  t.roleService.updateRole(everyone.id, { permissions: { ...DEFAULT_EVERYONE_PERMISSIONS, view_jobs: on } });
}

beforeEach(async () => {
  t = await privacyHarness();
  t.roleService.setJobPeople({
    ofChannel: (id) => t.jobService.jobPeopleOfChannel(id),
    ofChannels: (ids) => t.jobService.jobPeopleOfChannels(ids),
  });
  // Dave's team job, ended and archived by the deployed-jobs sweep.
  t.jobService.archive(t.teamJob.id, { kind: 'deployed_threshold', canonicalTaskId: 'ct_1', taskStatus: 'deployed', environmentId: null, environmentName: null, thresholdMs: 1 } as never, Date.now(), Date.now());
});
afterEach(() => closeDb());

const instances = (who: string) => t.app.request(`/api/agents/${t.teamJob.channelId}/instances`, { headers: h(who) });
const unarchive = (who: string) =>
  t.app.request(`/api/jobs/${t.teamJob.id}/archive`, { method: 'POST', headers: h(who), body: JSON.stringify({ archived: false }) });

describe('a job is its own people’s, over HTTP', () => {
  it('lets the member who started it read it and bring it back, with no role granting either', async () => {
    everyoneSeesJobs(false);
    expect(t.jobService.get(t.teamJob.id)!.startedByUserId).toBe('dave');

    expect((await instances(DAVE)).status).toBe(200);
    const res = await unarchive(DAVE);
    expect(res.status).toBe(200);
    expect(t.jobService.get(t.teamJob.id)!.archivedAt).toBeNull();
  });

  it('refuses a teammate both without "See everyone’s jobs"', async () => {
    everyoneSeesJobs(false);
    expect((await instances(CHARLIE)).status).toBe(403);
    expect((await unarchive(CHARLIE)).status).toBe(403);
  });

  it('lets a teammate read it with "See everyone’s jobs", but not act on it', async () => {
    everyoneSeesJobs(true);
    expect((await instances(CHARLIE)).status).toBe(200);
    expect((await unarchive(CHARLIE)).status).toBe(403);
  });
});
