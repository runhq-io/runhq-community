/**
 * BUG REPRODUCTION: `#__editor:ae_…` (and `wf-…`) channels appear in the sidebar
 *
 * User report: "why do i keep on seeing these weird channels appearing?
 * #__editor:ae_ whatever" — a private per-agent template-editor thread shows up
 * as a navigable channel pill under a project.
 *
 * Root cause (multi-layer):
 *   1. `getOrCreateAgentEditChannel` lazily mints `__editor:<agentEntityId>`
 *      channels (type 'agent-edit', enabled_features ['chat'], project_id NULL).
 *   2. migrateToTypedChannels Step 4 selected channels with project_id NULL and
 *      `enabled_features NOT LIKE '%agent%'` — which MATCHES agent-edit channels
 *      (chat-only) — and assigned them the default project on every boot.
 *      (Workflow channels escaped only because their enabled_features is NULL,
 *      making the `NOT LIKE` predicate NULL.)
 *   3. `ChannelService.list` (feeding GET /init + GET /channels) returned them.
 *   4. The web sidebar rendered any project-scoped channel with no internal-type
 *      filter.
 *
 * This test pins the server-side fixes: the migration must never bucket
 * machinery channels into a project (and must repair already-bucketed ones), and
 * `ChannelService.list` must exclude them from the user-facing list.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from './index.js';
import { chatChannels } from './schema.js';
import { eq, sql } from 'drizzle-orm';
import { ChannelService } from '../services/ChannelService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { AgentEntityService } from '../services/AgentEntityService.js';
import { ProjectService } from '../services/TankService.js';
import { WorkflowService } from '../workflow/service.js';
import { createWorkflowChannel } from '../workflow/channelBackfill.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const SERVER_ID = 'ws_test_editor_leak';

describe('Internal machinery channels should NOT appear in sidebar', () => {
  let tmpDbPath = '';

  afterEach(() => {
    closeDb();
    if (tmpDbPath) {
      for (const ext of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(tmpDbPath + ext); } catch { /* ignore */ }
      }
      tmpDbPath = '';
    }
  });

  it('BUG REPRO: a restart must not bucket agent-edit/workflow channels into a project, and must repair ones that already were', () => {
    tmpDbPath = path.join(os.tmpdir(), `runhq-editor-leak-${process.pid}-${process.hrtime.bigint()}.db`);

    // --- FIRST BOOT ---
    const db1 = initDb({ path: tmpDbPath });
    const projectService1 = new ProjectService(db1);
    const agentEntityService1 = new AgentEntityService(db1, new WorkflowService(db1));
    const chatChannelService1 = new ChatChannelService(db1);

    const project = projectService1.create({ serverId: SERVER_ID, name: 'RunHQ' });
    const agent = agentEntityService1.create({ serverId: SERVER_ID, name: 'helper', runtime: 'peonbot' });

    // Open the agent editor → lazily mints the `__editor:<id>` channel.
    const editorChannel = chatChannelService1.getOrCreateAgentEditChannel(agent.id);
    expect(editorChannel.name).toBe(`__editor:${agent.id}`);
    expect(editorChannel.type).toBe('agent-edit');

    // A per-job workflow channel.
    const workflowChannelId = createWorkflowChannel(db1, 'job_test', SERVER_ID);

    // Simulate the corrupt state an earlier (pre-fix) boot left behind: the
    // backfill had assigned both machinery channels the default project/category.
    db1.update(chatChannels)
      .set({ projectId: project.id, categoryId: 'cat_general' })
      .where(eq(chatChannels.id, editorChannel.id)).run();
    db1.update(chatChannels)
      .set({ projectId: project.id })
      .where(eq(chatChannels.id, workflowChannelId)).run();

    // --- SIMULATE RESTART: migrateToTypedChannels Step 8 repair runs ---
    closeDb();
    const db2 = initDb({ path: tmpDbPath });

    // Repair: machinery channels must be unbucketed again.
    const editorAfter = db2.select().from(chatChannels).where(eq(chatChannels.id, editorChannel.id)).get();
    const workflowAfter = db2.select().from(chatChannels).where(eq(chatChannels.id, workflowChannelId)).get();
    expect(editorAfter?.projectId ?? null).toBeNull();
    expect(editorAfter?.categoryId ?? null).toBeNull();
    expect(workflowAfter?.projectId ?? null).toBeNull();

    // Listing boundary: the user-facing list must exclude both.
    const channelService2 = new ChannelService(db2);
    const listed = channelService2.list(SERVER_ID);
    expect(listed.some(c => (c.type as string) === 'agent-edit')).toBe(false);
    expect(listed.some(c => (c.type as string) === 'workflow')).toBe(false);

    // The editor channel is still resolvable when explicitly requested by type
    // (the editor-chat routes need it).
    const editors = channelService2.list(SERVER_ID, { type: 'agent-edit' });
    expect(editors.map(c => c.id)).toContain(editorChannel.id);

    // useChannelsByProject simulation: no project should surface them.
    const allChannels = db2.all(sql`SELECT id, name, project_id, category_id FROM chat_channels`) as Array<{ id: string; name: string; project_id: string | null; category_id: string | null }>;
    const projRows = db2.all(sql`SELECT id FROM projects`) as Array<{ id: string }>;
    for (const proj of projRows) {
      const matching = allChannels.filter(ch => ch.project_id === proj.id || ch.category_id === proj.id);
      expect(matching.some(ch => ch.name.startsWith('__editor:'))).toBe(false);
      expect(matching.some(ch => ch.name.startsWith('wf-'))).toBe(false);
    }
  });
});
