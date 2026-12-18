/**
 * Reassigning a job's owner (the sidebar's drag between owner groups).
 *
 * A job is all of its own people's whatever their roles (RoleService JOB_PEOPLE_FLAGS: reading it, typing into its
 * terminals, instructing its coder). So naming a job's owner hands that out: it is managing the job — its own
 * people's, or "Manage everyone's jobs" — never something any member may do to a teammate's job. Ungated, a plain
 * member made themselves the owner of a teammate's job and then typed into its terminal.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DEFAULT_EVERYONE_PERMISSIONS } from '@runhq/server-protocol';
import { closeDb } from '../../db/index.js';
import { privacyHarness, h, CHARLIE, DAVE, type PrivacyHarness } from '../../services/privacy/privacyHttpHarness.js';

let t: PrivacyHarness;

function everyone(extra: Record<string, boolean>) {
  const role = t.roleService.getEveryoneRole(t.config.serverId)!;
  t.roleService.updateRole(role.id, { permissions: { ...DEFAULT_EVERYONE_PERMISSIONS, view_jobs: false, ...extra } });
}

beforeEach(async () => {
  t = await privacyHarness();
  t.roleService.setJobPeople({
    ofChannel: (id) => t.jobService.jobPeopleOfChannel(id),
    ofChannels: (ids) => t.jobService.jobPeopleOfChannels(ids),
  });
});
afterEach(() => closeDb());

const reassign = (who: string, ownerUserId: string | null) =>
  t.app.request(`/api/jobs/${t.teamJob.id}/owner`, { method: 'POST', headers: h(who), body: JSON.stringify({ ownerUserId }) });
const instances = (who: string) => t.app.request(`/api/agents/${t.teamJob.channelId}/instances`, { headers: h(who) });

describe('POST /api/jobs/:id/owner', () => {
  it('refuses a plain member taking a teammate’s job, who gains nothing', async () => {
    everyone({});
    const before = t.jobService.get(t.teamJob.id)!.ownerUserId;
    expect((await instances(CHARLIE)).status).toBe(403);
    expect((await reassign(CHARLIE, 'charlie')).status).toBe(403);
    expect(t.jobService.get(t.teamJob.id)!.ownerUserId).toBe(before);
    expect((await instances(CHARLIE)).status).toBe(403);
  });

  it('lets the job’s own people reassign it', async () => {
    everyone({});
    expect(t.jobService.get(t.teamJob.id)!.startedByUserId).toBe('dave');
    expect((await reassign(DAVE, 'charlie')).status).toBe(200);
    expect(t.jobService.get(t.teamJob.id)!.ownerUserId).toBe('charlie');
  });

  it('lets a member with "Manage everyone’s jobs" reassign a teammate’s job', async () => {
    everyone({ manage_jobs: true });
    expect((await reassign(CHARLIE, null)).status).toBe(200);
    expect(t.jobService.get(t.teamJob.id)!.ownerUserId).toBeNull();
  });
});
