/**
 * BUG REPRODUCTION: Session-backing channels appear as #dev-runhq in sidebar
 *
 * User report: When the server restarts with active sessions assigned by the
 * dev-runhq agent, duplicate #dev-runhq chat channels appear in the sidebar
 * under the tank.
 *
 * Hypothesis: The migrateToTypedChannels migration (Step 4) assigns session-backing
 * channels to a tank when it re-runs on restart, because they have tank_id=NULL.
 * The migration SHOULD exclude them via `enabled_features NOT LIKE '%agent%'`,
 * but we need to verify this works correctly.
 *
 * Alternative hypothesis: The server startup cleanup (session repair) creates new
 * backing channels that somehow end up with a tank_id.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from './index.js';
import { chatChannels, jobs, projects } from './schema.js';
import { eq, sql } from 'drizzle-orm';
import { ChannelService } from '../services/ChannelService.js';
import { JobService } from '../services/JobService.js';
import { ProjectService } from '../services/TankService.js';
import { AgentEntityService } from '../services/AgentEntityService.js';
import { WorkflowService } from '../workflow/service.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const SERVER_ID = 'ws_test_sidebar_leak';

describe('Session-backing channels should NOT appear in sidebar', () => {
  let tmpDbPath: string;

  afterEach(() => {
    closeDb();
    // Clean up temp DB files
    if (tmpDbPath) {
      try { fs.unlinkSync(tmpDbPath); } catch {}
      try { fs.unlinkSync(tmpDbPath + '-wal'); } catch {}
      try { fs.unlinkSync(tmpDbPath + '-shm'); } catch {}
    }
  });

  it('BUG REPRO: migrateToTypedChannels Step 4 should NOT assign tank_id to session-backing agent channels', () => {
    // Use file-based DB so we can close and re-open to simulate restart
    tmpDbPath = path.join(os.tmpdir(), `runhq-test-${Date.now()}.db`);

    // --- FIRST BOOT: create data ---
    const db1 = initDb({ path: tmpDbPath });
    const channelService1 = new ChannelService(db1);
    const jobService1 = new JobService(db1);
    const projectService1 = new ProjectService(db1);
    const agentEntityService1 = new AgentEntityService(db1, new WorkflowService(db1));

    // Create a tank
    const tank = projectService1.create({ serverId: SERVER_ID, name: 'RunHQ' });

    // Create a regular chat channel in the tank
    channelService1.create({
      serverId: SERVER_ID,
      name: 'general-discussion',
      type: 'chat',
      enabledFeatures: ['chat', 'agents'],
      projectId: tank.id,
    }, 'system', 'System');

    // Create an agent entity
    const agentEntity = agentEntityService1.create({
      serverId: SERVER_ID,
      name: 'dev-runhq',
      runtime: 'peonbot',
    });

    // Create 4 sessions, each with a backing channel (the shape that leaked into the sidebar)
    const sessionChannelIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const session = jobService1.create({
        agentId: agentEntity.id,
        projectId: tank.id,
        name: `Session ${i + 1}`,
      }, SERVER_ID);

      // Create backing channel (same as sessions.ts route does)
      const channel = channelService1.createFromAgentInput({
        serverId: SERVER_ID,
        name: agentEntity.name,
        runtime: 'peonbot',
      });
      jobService1.setChannelId(session.id, channel.id);
      sessionChannelIds.push(channel.id);
    }

    // Verify: backing channels should have enabledFeatures: ['agent'], no tankId, no categoryId
    for (const chId of sessionChannelIds) {
      const ch = channelService1.get(chId)!;
      expect(ch).not.toBeNull();
      expect(ch.enabledFeatures).toContain('agent');
      expect(ch.projectId).toBeNull();
      expect(ch.categoryId).toBeNull();
      expect(ch.name).toBe('dev-runhq');
    }

    // Verify: the sessions reference these channels
    const allSessions = jobService1.listByServer(SERVER_ID);
    expect(allSessions.length).toBe(4);
    for (const sess of allSessions) {
      expect(sessionChannelIds).toContain(sess.channelId);
    }

    // --- SIMULATE RESTART: close and re-open DB ---
    closeDb();
    const db2 = initDb({ path: tmpDbPath });
    const channelService2 = new ChannelService(db2);

    // After restart, check: session-backing channels should STILL have no tankId
    for (const chId of sessionChannelIds) {
      const ch = channelService2.get(chId);
      expect(ch).not.toBeNull();
      expect(ch!.projectId).toBeNull();  // BUG: if this fails, migrateToTypedChannels is assigning tankId!
      expect(ch!.categoryId).toBeNull();
    }

    // Also check: the migration's Step 4 query should NOT select session-backing channels
    // This is the exact query from migrateToTypedChannels Step 4
    const unassigned = db2.all(sql`
      SELECT id, server_id FROM chat_channels
      WHERE (project_id IS NULL OR project_id = '')
      AND enabled_features NOT LIKE '%agent%'
    `);

    // Session-backing channels should NOT be in this list
    const unassignedIds = (unassigned as any[]).map((r: any) => r.id);
    for (const chId of sessionChannelIds) {
      expect(unassignedIds).not.toContain(chId);
    }

    // FULL DB DUMP: Check ALL channels, their projectId, categoryId, and features
    const allChannels = db2.all(sql`
      SELECT id, name, project_id, category_id, enabled_features, is_private
      FROM chat_channels ORDER BY name
    `) as any[];

    // Log for debugging
    console.log('=== ALL CHANNELS AFTER RESTART ===');
    for (const ch of allChannels) {
      console.log(`  ${ch.name}: projectId=${ch.project_id}, categoryId=${ch.category_id}, features=${ch.enabled_features}, private=${ch.is_private}`);
    }
    console.log('=================================');

    // Simulate useChannelsByProject: no session-backing channel should match any project
    const projRows = db2.all(sql`SELECT id FROM projects`) as any[];
    const jobService2 = new JobService(db2);
    const allSessions2 = jobService2.listByServer(SERVER_ID);
    const sessChIds2 = new Set(allSessions2.map(s => s.channelId).filter(Boolean));

    for (const projRow of projRows) {
      const matching = allChannels.filter((ch: any) =>
        (ch.project_id === projRow.id || ch.category_id === projRow.id) &&
        !sessChIds2.has(ch.id)
      );
      const devRunhqMatches = matching.filter((ch: any) => ch.name === 'dev-runhq');
      expect(devRunhqMatches.length).toBe(0);
    }
  });

  it('server startup cleanup should strip tankId from session-backing channels', () => {
    // Test the cleanup code path from server.ts lines 303-342
    const db = initDb({ path: ':memory:' });
    const channelService = new ChannelService(db);
    const jobService = new JobService(db);
    const projectService = new ProjectService(db);

    const tank = projectService.create({ serverId: SERVER_ID, name: 'RunHQ' });

    // Create a session-backing channel that somehow got a tankId (the bug scenario)
    const channel = channelService.createFromAgentInput({
      serverId: SERVER_ID,
      name: 'dev-runhq',
      runtime: 'peonbot',
    });
    // Manually set tankId to simulate incorrect state
    channelService.update(channel.id, { projectId: tank.id });

    const session = jobService.create({
      agentId: 'ae_test',
      projectId: tank.id,
      name: 'Test Session',
    }, SERVER_ID);
    jobService.setChannelId(session.id, channel.id);

    // Verify the channel now has tankId (simulating the bug state)
    const before = channelService.get(channel.id)!;
    expect(before.projectId).toBe(tank.id);

    // Now run the cleanup logic (from server.ts lines 303-342)
    const allCh = channelService.list(SERVER_ID);
    const allSessions = jobService.listByServer(SERVER_ID);
    const sessionChannelIds = new Set(allSessions.map(s => s.channelId).filter(Boolean));

    for (const ch of allCh) {
      if (!ch.enabledFeatures.includes('agent')) continue;
      const isSessionBacking = sessionChannelIds.has(ch.id);
      if (isSessionBacking) {
        if (ch.projectId || ch.categoryId) {
          channelService.update(ch.id, { projectId: null as any, categoryId: null as any });
        }
      }
    }

    // After cleanup, session-backing channel should have no tankId
    const after = channelService.get(channel.id)!;
    expect(after.projectId).toBeNull();
    expect(after.categoryId).toBeNull();
  });

  it('channels returned by /api/init should NOT include session-backing channels with tankId', () => {
    // Test the full flow: init data → simulate what useChannelsByTank does
    const db = initDb({ path: ':memory:' });
    const channelService = new ChannelService(db);
    const jobService = new JobService(db);
    const projectService = new ProjectService(db);

    const tank = projectService.create({ serverId: SERVER_ID, name: 'RunHQ' });

    // Create normal tank channels
    channelService.create({
      serverId: SERVER_ID,
      name: 'general-discussion',
      type: 'chat',
      enabledFeatures: ['chat', 'agents'],
      projectId: tank.id,
    });

    // Create session-backing channels
    const sessionChannelIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const channel = channelService.createFromAgentInput({
        serverId: SERVER_ID,
        name: 'dev-runhq',
        runtime: 'peonbot',
      });
      const session = jobService.create({
        agentId: 'ae_test',
        projectId: tank.id,
        name: `Session ${i}`,
      }, SERVER_ID);
      jobService.setChannelId(session.id, channel.id);
      sessionChannelIds.push(channel.id);
    }

    // Simulate what the init endpoint returns
    const allChannels = channelService.list(SERVER_ID);

    // Simulate what useChannelsByTank does on the client
    const allSessions = jobService.listByServer(SERVER_ID);
    const sessChIds = new Set(allSessions.map(s => s.channelId).filter(Boolean));

    const channelsInTank = allChannels.filter(ch =>
      (ch.projectId === tank.id || ch.categoryId === tank.id) &&
      !sessChIds.has(ch.id)
    );

    // Only the general-discussion channel should appear in the tank
    expect(channelsInTank.length).toBe(1);
    expect(channelsInTank[0].name).toBe('general-discussion');

    // Session-backing channels should NOT be in the tank's channel list
    for (const ch of channelsInTank) {
      expect(ch.name).not.toBe('dev-runhq');
    }
  });
});
