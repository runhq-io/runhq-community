/**
 * A browser job's agent through the agent routes that checked nothing: `POST /agents/:id/compress` (rewrites its
 * memory), `POST /agents/:id/heartbeat` and `/agents/:id/channels*` (its external messaging bridges and their
 * history). Any member could act on the agent. Each now needs the agent permission and privacy: the team reads, only
 * its member acts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb } from '../../db/index.js';
import { privacyHarness, h, OWNER, CHARLIE, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

describe('a browser job’s agent through the unchecked agent routes', () => {
  let t: PrivacyHarness;
  const reached: string[] = [];

  beforeEach(async () => {
    reached.length = 0;
    t = await privacyHarness({
      extra: () => ({
        agentRunner: {
          clear: (id: string) => { reached.push(`clear:${id}`); },
          compressConversation: async (id: string) => { reached.push(`compress:${id}`); return { success: true }; },
        } as never,
      }),
    });
  });

  afterEach(() => closeDb());

  it('lets the team read them and refuses every act to everyone but its member, the owner included', async () => {
    const a = t.job.channelId;
    for (const who of [OWNER, DAVE]) {
      for (const url of [`/api/agents/${a}/channels`, `/api/agents/${a}/channels/messages`]) {
        const res = await t.app.request(url, { headers: h(who) });
        expect([who, url, res.status]).not.toEqual([who, url, 403]);
      }
      for (const [method, url] of [
        ['POST', `/api/agents/${a}/compress`],
        ['POST', `/api/agents/${a}/heartbeat`],
        ['POST', `/api/agents/${a}/channels/stop`],
        ['POST', `/api/agents/${a}/channels/start`],
      ] as const) {
        const res = await t.app.request(url, { method, headers: h(who), ...(method === 'POST' ? { body: '{}' } : {}) });
        expect([who, url, res.status]).toEqual([who, url, 403]);
      }
    }
    expect(reached).toEqual([]);
    expect((await t.app.request(`/api/agents/${a}/compress`, { method: 'POST', headers: h(CHARLIE) })).status).toBe(200);
    expect(reached).toEqual([`compress:${a}`]);
  });
});
