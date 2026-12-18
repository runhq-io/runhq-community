/**
 * Drag & Drop / Reorder Bug Reproduction Tests
 *
 * These tests demonstrate that the drag-and-drop reorder functionality is broken
 * for channels and agents within and across categories.
 *
 * Root causes identified:
 *
 * 1. AgentService.update() does NOT handle `sortOrder` changes - the field is
 *    simply missing from the update method. Even if the client sent a sortOrder
 *    update, the server would silently ignore it.
 *
 * 2. The client-side `categoryStore.setEntityCategory()` for channels is a no-op.
 *    The channel branch calls `window.server.agents.update(entityId, {})` which is
 *    literally a no-op on the wrong entity type entirely.
 *
 * 3. The client-side agent drag handler (`handleMouseDown` in Layout.tsx) only
 *    handles grouping and localStorage-based ordering. It never calls
 *    `setEntityCategory()` to move an agent between categories on the server.
 *
 * 4. Channels have no drag handlers at all in the JSX - they render as plain
 *    <button> elements with no onMouseDown for dragging.
 *
 * 5. UpdateAgentInput protocol type does not include `sortOrder`, making it
 *    impossible to persist agent ordering through the API.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { AgentService } from './AgentService.js';
import { ChannelService } from './ChannelService.js';
import { ChatChannelService } from './ChatChannelService.js';

describe('Drag & Drop Reorder Bugs', () => {
  let agentService: AgentService;
  let channelService: ChatChannelService;
  const serverId = 'ws_test_dnd';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const chanService = new ChannelService(db);
    agentService = new AgentService(db, chanService);
    channelService = new ChatChannelService(db);
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // Bug 1: Agent sortOrder cannot be updated via the update() API
  // =========================================================================

  describe('Bug: Agent sortOrder is not updatable', () => {
    it('should update agent sortOrder when reordering within a category', () => {
      // Create a category and two agents in it
      const category = agentService.createCategory({ name: 'Dev Team', serverId });
      const agent1 = agentService.create({ name: 'Agent 1', serverId, categoryId: category.id });
      const agent2 = agentService.create({ name: 'Agent 2', serverId, categoryId: category.id });

      // Initial sortOrders should be 0
      expect(agent1.sortOrder).toBe(0);
      expect(agent2.sortOrder).toBe(0);

      // Try to update sortOrder via the agent update API
      // This simulates what drag-and-drop SHOULD do when reordering
      const updated1 = agentService.update(agent1.id, { sortOrder: 1 } as any);
      const updated2 = agentService.update(agent2.id, { sortOrder: 0 } as any);

      // BUG: sortOrder is NOT updated because AgentService.update() does not
      // handle the sortOrder field. The update is silently ignored.
      // This test SHOULD pass (sortOrder should be updated) but FAILS.
      expect(updated1!.sortOrder).toBe(1);
      expect(updated2!.sortOrder).toBe(0);
    });

    it('should persist agent sortOrder changes to the database', () => {
      const category = agentService.createCategory({ name: 'Team', serverId });
      const agent = agentService.create({ name: 'Agent', serverId, categoryId: category.id });

      // Attempt to set sortOrder
      agentService.update(agent.id, { sortOrder: 5 } as any);

      // Re-fetch from database
      const fetched = agentService.get(agent.id);

      // BUG: sortOrder remains 0 because the update was silently ignored
      expect(fetched!.sortOrder).toBe(5);
    });
  });

  // =========================================================================
  // Bug 2: Moving agents between categories via drag-and-drop
  // =========================================================================

  describe('Bug: Moving agents between categories', () => {
    it('should allow an agent to be moved from one category to another', () => {
      const cat1 = agentService.createCategory({ name: 'Frontend', serverId });
      const cat2 = agentService.createCategory({ name: 'Backend', serverId });
      const agent = agentService.create({ name: 'Developer', serverId, categoryId: cat1.id });

      expect(agent.categoryId).toBe(cat1.id);

      // Move agent to cat2 via categoryId update (this actually works on the server)
      const updated = agentService.update(agent.id, { categoryId: cat2.id });

      // This part works on the server-side. The BUG is that the client-side drag
      // handler (handleMouseDown in Layout.tsx) NEVER calls this update with
      // categoryId. Instead it calls setAgentGroup() which sets the deprecated
      // groupId field. Due to the backward-compatibility mapping in AgentService,
      // groupId updates DO update categoryId. However, this means:
      // - Dropping an agent on a category header triggers the OLD group code
      //   which tries to add the agent to an "AgentGroup" (deprecated concept)
      // - The categories in the new system have `data-group-id` attributes
      //   so dropping on them calls setAgentGroup(agentId, categoryId)
      // - This DOES work by accident because groupId is aliased to categoryId
      expect(updated!.categoryId).toBe(cat2.id);
    });

    it('should update sortOrder when moving an agent between categories', () => {
      const cat1 = agentService.createCategory({ name: 'Frontend', serverId });
      const cat2 = agentService.createCategory({ name: 'Backend', serverId });

      // Create agents in cat2 with specific ordering
      const existingAgent = agentService.create({ name: 'Existing', serverId, categoryId: cat2.id });
      const agent = agentService.create({ name: 'Mover', serverId, categoryId: cat1.id });

      // Move agent to cat2 and set its position
      agentService.update(agent.id, { categoryId: cat2.id });
      // Try to update sortOrder to place it before the existing agent
      agentService.update(agent.id, { sortOrder: 0 } as any);

      const fetched = agentService.get(agent.id);
      // BUG: sortOrder update is silently ignored
      expect(fetched!.sortOrder).toBe(0);
      // Note: this happens to pass because default is 0, but the real issue
      // is that you can't set it to ANY non-zero value
    });

    it('should allow setting sortOrder to a non-default value', () => {
      const cat = agentService.createCategory({ name: 'Team', serverId });
      const agent = agentService.create({ name: 'Agent', serverId, categoryId: cat.id });

      // Try to reorder to position 3
      agentService.update(agent.id, { sortOrder: 3 } as any);

      const fetched = agentService.get(agent.id);
      // BUG: sortOrder is STILL 0 because the update is ignored
      expect(fetched!.sortOrder).toBe(3);
    });
  });

  // =========================================================================
  // Bug 3: Channel category assignment is broken in the client store
  // =========================================================================

  describe('Bug: Channel category operations', () => {
    it('server-side: should update channel categoryId via updateChannel', () => {
      const cat = agentService.createCategory({ name: 'Channels', serverId });
      const channel = channelService.createChannel(serverId, 'general', 'General chat');

      // Server-side channel update DOES support categoryId
      const updated = channelService.updateChannel(channel.id, { categoryId: cat.id });
      expect(updated!.categoryId).toBe(cat.id);
    });

    it('server-side: should update channel sortOrder via updateChannel', () => {
      const cat = agentService.createCategory({ name: 'Channels', serverId });
      const channel = channelService.createChannel(
        serverId, 'general', 'General chat', undefined, undefined, false, cat.id,
      );

      // Server-side channel update DOES support sortOrder
      const updated = channelService.updateChannel(channel.id, { sortOrder: 5 });
      expect(updated!.sortOrder).toBe(5);
    });

    // The following test documents the CLIENT-SIDE bug.
    // The categoryStore.setEntityCategory() for channels is a no-op:
    //
    //   setEntityCategory: async (entityType, entityId, categoryId) => {
    //     try {
    //       if (entityType === 'agent') {
    //         await window.server.agents.update(entityId, { categoryId: categoryId ?? undefined });
    //       } else {
    //         // For channels, use the PATCH /api/chat/channels/:id endpoint
    //         const serverUrl = (window.server as any)._ws?.serverUrl || '';
    //         if (serverUrl) {
    //           await window.server.agents.update(entityId, {}); // no-op, just for typing
    //         }
    //       }
    //     } catch (error) { ... }
    //   },
    //
    // The channel branch calls `window.server.agents.update(entityId, {})` which:
    //   a) Calls the AGENT update API (wrong entity type!)
    //   b) Passes an empty update object `{}` (no categoryId!)
    //   c) The comment says "no-op, just for typing" - acknowledging it does nothing
    //
    // This cannot be tested at the service level since it's a client-side issue.
    // The test below verifies the server DOES support it, confirming the bug is
    // purely in the client.

    it('server-side: should move channel between categories', () => {
      const cat1 = agentService.createCategory({ name: 'Text', serverId });
      const cat2 = agentService.createCategory({ name: 'Voice', serverId });
      const channel = channelService.createChannel(
        serverId, 'general', 'General chat', undefined, undefined, false, cat1.id,
      );

      expect(channel.categoryId).toBe(cat1.id);

      const updated = channelService.updateChannel(channel.id, { categoryId: cat2.id });
      expect(updated!.categoryId).toBe(cat2.id);
    });
  });

  // =========================================================================
  // Bug 4: Category reorder (sortOrder) works on server but client has issues
  // =========================================================================

  describe('Category reorder', () => {
    it('should reorder categories by updating sortOrder', () => {
      const cat1 = agentService.createCategory({ name: 'First', serverId, sortOrder: 0 });
      const cat2 = agentService.createCategory({ name: 'Second', serverId, sortOrder: 1 });
      const cat3 = agentService.createCategory({ name: 'Third', serverId, sortOrder: 2 });

      // Reorder: move Third to first position
      agentService.updateCategory(cat3.id, { sortOrder: 0 });
      agentService.updateCategory(cat1.id, { sortOrder: 1 });
      agentService.updateCategory(cat2.id, { sortOrder: 2 });

      const categories = agentService.listCategories(serverId);
      expect(categories[0].name).toBe('Third');
      expect(categories[1].name).toBe('First');
      expect(categories[2].name).toBe('Second');
    });
  });

  // =========================================================================
  // Bug 5: Agent reorder only uses localStorage, not server persistence
  // =========================================================================

  describe('Bug: Agent reorder is local-only', () => {
    it('should have a server-side API to reorder agents within a category', () => {
      const cat = agentService.createCategory({ name: 'Team', serverId });
      const a1 = agentService.create({ name: 'Agent 1', serverId, categoryId: cat.id });
      const a2 = agentService.create({ name: 'Agent 2', serverId, categoryId: cat.id });
      const a3 = agentService.create({ name: 'Agent 3', serverId, categoryId: cat.id });

      // Currently, reordering agents only saves to localStorage on the client
      // (via saveAgentOrder() in Layout.tsx). There is no server-side persistence.
      //
      // Ideally, the server should support updating sortOrder on agents.
      // Let's test that the update API SHOULD accept sortOrder but doesn't.

      const updated1 = agentService.update(a1.id, { sortOrder: 2 } as any);
      const updated2 = agentService.update(a2.id, { sortOrder: 0 } as any);
      const updated3 = agentService.update(a3.id, { sortOrder: 1 } as any);

      // BUG: All three still have sortOrder=0 because AgentService.update()
      // doesn't handle the sortOrder field
      expect(updated1!.sortOrder).toBe(2);  // FAILS - still 0
      expect(updated2!.sortOrder).toBe(0);  // Passes by coincidence (default is 0)
      expect(updated3!.sortOrder).toBe(1);  // FAILS - still 0
    });

    it('should list agents in sort order within a category', () => {
      const cat = agentService.createCategory({ name: 'Team', serverId });

      // Create agents with specific order intent
      const a1 = agentService.create({ name: 'Charlie', serverId, categoryId: cat.id });
      const a2 = agentService.create({ name: 'Alice', serverId, categoryId: cat.id });
      const a3 = agentService.create({ name: 'Bob', serverId, categoryId: cat.id });

      // Try to set custom sort order
      agentService.update(a1.id, { sortOrder: 2 } as any);
      agentService.update(a2.id, { sortOrder: 0 } as any);
      agentService.update(a3.id, { sortOrder: 1 } as any);

      // Fetch agents in category
      const agents = agentService.list({ categoryId: cat.id });

      // BUG: Cannot verify ordering because sortOrder updates are silently ignored.
      // All agents have sortOrder=0 regardless of what we tried to set.
      const sortOrders = agents.map(a => a.sortOrder);

      // This SHOULD contain [0, 1, 2] in some order, but all are 0
      expect(new Set(sortOrders).size).toBeGreaterThan(1);
    });
  });
});
