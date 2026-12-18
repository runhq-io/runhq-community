/**
 * A private job's finished work has one way out: its branch is
 * published from its own tree into the project's shared repository (IsolationPolicy.publishPrivateBranch, whose
 * mechanics the root isolation tests prove), when the job hands its work back (`runhq ready-for-review`) or its member
 * publishes it (the job's ⋯ menu). It stays its member's there: recorded as the job's branch, so the branch rules
 * (services/repo/RepoPrivacy.ts) keep it from everyone else unless the member shares the job. Nothing of it goes to
 * GitHub or opens a pull request by itself, and no PR audit (RunHQ acting on it) runs.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { closeDb } from '../../db/index.js';
import { privacyHarness, h, CHARLIE, DAVE, OWNER } from './privacyHttpHarness.js';
import { RepoPrivacy } from '../repo/RepoPrivacy.js';

afterEach(() => closeDb());

describe('publishing a private job’s work', () => {
  it('publishes on its member’s request, records the branch as the job’s, and keeps it theirs', async () => {
    const published: string[] = [];
    let recordBranch: (jobId: string, branch: string) => void = () => undefined;
    const t = await privacyHarness({
      publishPrivateBranch: async (job) => {
        const branch = `ticket-${job.id.slice(-8)}`;
        recordBranch(job.id, branch); // what IsolationPolicy.publishPrivateBranch does first (recordPrivateBranch)
        published.push(branch);
        return { branch };
      },
    });
    recordBranch = (jobId, branch) => t.privacy.recordBranch(jobId, branch);
    // Nobody else publishes it (nor reaches the route at all).
    for (const who of [OWNER, DAVE]) expect((await t.app.request(`/api/jobs/${t.job.id}/publish`, { method: 'POST', headers: h(who) })).status).toBe(403);
    expect(published).toEqual([]);
    const res = await t.app.request(`/api/jobs/${t.job.id}/publish`, { method: 'POST', headers: h(CHARLIE) });
    expect(res.status).toBe(200);
    const { branch } = (await res.json()).data as { branch: string };
    expect(published).toEqual([branch]);
    // In the shared repository it is the job's: the member reads and acts on it; the team reads it, never acts on it.
    const repo = new RepoPrivacy({ privacy: t.privacy });
    expect(repo.mayBranch('charlie', branch, 'act')).toBe(true);
    for (const who of ['dave', 'alice']) {
      expect(repo.mayBranch(who, branch, 'read')).toBe(true);
      expect(repo.mayBranch(who, branch, 'act')).toBe(false);
    }
    // A team job has nothing to publish this way.
    expect((await t.app.request(`/api/jobs/${t.teamJob.id}/publish`, { method: 'POST', headers: h(DAVE) })).status).toBe(409);
  });

  it('publishes when the job hands its work back (ready-for-review), and fails the hand-back when it cannot', async () => {
    let fail = false;
    const published: string[] = [];
    const t = await privacyHarness({
      publishPrivateBranch: async (job) => {
        if (fail) throw new Error('no tree');
        published.push(job.id);
        return { branch: 'ticket-x' };
      },
    });
    const ready = await t.app.request(`/api/jobs/${t.job.id}/ready-for-review`, { method: 'POST', headers: h(CHARLIE), body: JSON.stringify({ summary: 'done' }) });
    expect(ready.status).toBe(200);
    expect((await ready.json()).published).toEqual({ branch: 'ticket-x' });
    expect(published).toEqual([t.job.id]);
    fail = true;
    const broken = await t.app.request(`/api/jobs/${t.job.id}/ready-for-review`, { method: 'POST', headers: h(CHARLIE), body: JSON.stringify({ summary: 'done' }) });
    expect(broken.status).toBe(409);
    // A teammate cannot hand it back for it.
    expect((await t.app.request(`/api/jobs/${t.job.id}/ready-for-review`, { method: 'POST', headers: h(DAVE), body: '{}' })).status).toBe(403);
  });

  it('hands back nothing, and succeeds, for a browser job with no tree of its own (Isolate jobs off)', async () => {
    // Regression: with Isolate jobs off a browser job works in the shared checkout like any job,
    // and its `runhq ready-for-review` failed with "This private job has no tree of its own to publish from."
    const t = await privacyHarness({ publishPrivateBranch: async () => null });
    const ready = await t.app.request(`/api/jobs/${t.job.id}/ready-for-review`, { method: 'POST', headers: h(CHARLIE), body: JSON.stringify({ summary: 'done' }) });
    expect(ready.status).toBe(200);
    expect((await ready.json()).published).toBeUndefined();
    // Its member's Publish has nothing to hand back either, and says so.
    const publish = await t.app.request(`/api/jobs/${t.job.id}/publish`, { method: 'POST', headers: h(CHARLIE) });
    expect(publish.status).toBe(409);
    expect((await publish.json()).error).toMatch(/no tree of its own/);
  });
});
