/**
 * Every job creates a `wf-<jobId>` channel of type 'workflow' — internal
 * machinery, never listed, never navigable, never posted to (0 messages in
 * 979 of them on the dogfood workspace). It is inserted with NULL
 * `enabled_features`, which `parseFeatures` reads as the DEFAULT ['chat',
 * 'agents'] — so the agent auto-link treated every one of them as a chat
 * surface: 265,198 of the workspace's 277,051 `channel_agents` rows (95.7%)
 * pointed at workflow channels, and each new job's agent was linked into
 * ~1,000 channels instead of ~30.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { channelAgents } from '../db/schema.js';
import { ChannelService, INTERNAL_CHANNEL_TYPES } from './ChannelService.js';
import { createWorkflowChannel } from '../workflow/channelBackfill.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

describe('ChannelService — internal machinery channels are not agent-link targets', () => {
  let tmpDbPath: string | undefined;
  afterEach(() => {
    closeDb();
    if (tmpDbPath) for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmpDbPath + s); } catch { /* absent */ } }
  });

  it('does not link a new agent into workflow / agent-edit channels, only into real chat surfaces', () => {
    const db = initDb({ path: ':memory:' });
    const svc = new ChannelService(db);
    const general = svc.create({ serverId: 'srv', name: 'general', enabledFeatures: ['chat'] });
    for (let i = 0; i < 25; i++) createWorkflowChannel(db, `job_${i}`, 'srv');
    svc.create({ serverId: 'srv', name: '__editor:x', type: 'agent-edit' as any, enabledFeatures: ['chat'] });

    const agent = svc.create({ serverId: 'srv', name: 'coder', enabledFeatures: ['agent'] });
    expect(svc.getChannelsForAgent(agent.id)).toEqual([general.id]);

    // The mirror direction: a new chat channel links every agent; an internal channel links none.
    const chat = svc.create({ serverId: 'srv', name: 'random', enabledFeatures: ['chat'] });
    expect(svc.getAgentIdsInChannel(chat.id)).toEqual([agent.id]);
    const wf = createWorkflowChannel(db, 'job_new', 'srv');
    expect(svc.getAgentIdsInChannel(wf)).toEqual([]);
    expect(INTERNAL_CHANNEL_TYPES.has('workflow')).toBe(true);
  });

  it('a restart drops the links earlier boots made into internal channels, and only those', () => {
    tmpDbPath = path.join(os.tmpdir(), `runhq-internal-links-${process.pid}-${Date.now()}.db`);
    const db1 = initDb({ path: tmpDbPath });
    const svc1 = new ChannelService(db1);
    const general = svc1.create({ serverId: 'srv', name: 'general', enabledFeatures: ['chat'] });
    const wf = createWorkflowChannel(db1, 'job_old', 'srv');
    const agent = svc1.create({ serverId: 'srv', name: 'coder', enabledFeatures: ['agent'] });
    // What the old auto-link did for years: a row per internal channel too.
    db1.insert(channelAgents).values({ channelId: wf, agentChannelId: agent.id, joinedAt: 1 }).onConflictDoNothing().run();
    expect(db1.select().from(channelAgents).all()).toHaveLength(2);
    closeDb();

    initDb({ path: tmpDbPath }); // second boot runs the idempotent repairs
    const rows = getDb().select().from(channelAgents).all();
    expect(rows.map((r) => r.channelId)).toEqual([general.id]);
  });
});
