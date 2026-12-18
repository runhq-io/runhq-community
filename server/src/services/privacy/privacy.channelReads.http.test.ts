/**
 * A browser job's channel through `GET /api/channels` and `GET /api/channels/:id`: filtered as `/api/init` is
 * (view_channel; JobPrivacy through RoleService): the team lists and reads it, and cloning it is its member's alone.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb } from '../../db/index.js';
import { privacyHarness, h, OWNER, CHARLIE, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

describe('a browser job’s channel through the channel reads', () => {
  let t: PrivacyHarness;

  beforeEach(async () => {
    t = await privacyHarness();
    const everyone = t.roleService.getEveryoneRole(t.config.serverId)!;
    t.roleService.updateRole(everyone.id, { permissions: { ...everyone.permissions, manage_channel: true } });
  });

  afterEach(() => closeDb());

  it('lists and answers it to the team; cloning it stays its member’s', async () => {
    for (const who of [OWNER, DAVE]) {
      const list = await (await t.app.request('/api/channels', { headers: h(who) })).json();
      const ids = list.data.map((c: { id: string }) => c.id);
      expect(ids).toContain(t.job.channelId);
      expect(ids).toContain(t.teamJob.channelId);
      expect((await t.app.request(`/api/channels/${t.job.channelId}`, { headers: h(who) })).status).toBe(200);
      expect((await t.app.request(`/api/channels/${t.job.channelId}/clone`, { method: 'POST', headers: h(who), body: '{}' })).status).toBe(403);
      expect((await t.app.request(`/api/channels/${t.teamJob.channelId}`, { headers: h(who) })).status).toBe(200);
    }
    const mine = await (await t.app.request('/api/channels', { headers: h(CHARLIE) })).json();
    expect(mine.data.map((c: { id: string }) => c.id)).toContain(t.job.channelId);
    expect((await t.app.request(`/api/channels/${t.job.channelId}`, { headers: h(CHARLIE) })).status).toBe(200);
  });

  it('refuses a request with no member at all', async () => {
    expect((await t.app.request('/api/channels')).status).toBe(401);
  });
});
