/**
 * REPRODUCTION TEST: Channels cannot be reordered above agents in sidebar
 *
 * Root cause: When drag-and-drop reorder completes, the code optimistically
 * updates channel sortOrders in the chat store, but does NOT optimistically
 * update agent sortOrders in the agent store. The categorizedItems memo then
 * recomputes with channels having new sortOrders but agents still having their
 * old sortOrders (all 0). With matching sortOrders, the createdAt tiebreaker
 * sorts agents before channels, negating the reorder.
 *
 * The fix adds optimistic agent sortOrder updates alongside the channel ones,
 * so the UI reflects the correct order immediately without waiting for API
 * responses.
 */
import { describe, it, expect } from 'vitest';

// Replicate the SidebarItem type from Layout.tsx
type SidebarItem =
  | { type: 'agent'; agent: { id: string; sortOrder: number; createdAt: string } }
  | { type: 'channel'; channel: { id: string; sortOrder: number; createdAt: string } };

// Replicate the sortItems function from Layout.tsx (categorizedItems memo)
function sortItems(items: SidebarItem[]): SidebarItem[] {
  return [...items].sort((a, b) => {
    const aOrder = a.type === 'agent' ? (a.agent.sortOrder ?? 0) : (a.channel.sortOrder ?? 0);
    const bOrder = b.type === 'agent' ? (b.agent.sortOrder ?? 0) : (b.channel.sortOrder ?? 0);
    if (aOrder !== bOrder) return aOrder - bOrder;
    const aTime = a.type === 'agent'
      ? (a.agent.createdAt ? new Date(a.agent.createdAt).getTime() : 0)
      : (a.channel.createdAt ? new Date(a.channel.createdAt).getTime() : 0);
    const bTime = b.type === 'agent'
      ? (b.agent.createdAt ? new Date(b.agent.createdAt).getTime() : 0)
      : (b.channel.createdAt ? new Date(b.channel.createdAt).getTime() : 0);
    return aTime - bTime;
  });
}

function getChildId(child: SidebarItem): string {
  return child.type === 'agent' ? child.agent.id : child.channel.id;
}

describe('Sidebar reorder: channels above agents', () => {
  // Agents created first (earlier timestamps), channels created later
  const agentA: SidebarItem = {
    type: 'agent',
    agent: { id: 'agent_A', sortOrder: 0, createdAt: '2025-01-01T00:00:00Z' },
  };
  const agentB: SidebarItem = {
    type: 'agent',
    agent: { id: 'agent_B', sortOrder: 0, createdAt: '2025-01-01T00:01:00Z' },
  };
  const channelC: SidebarItem = {
    type: 'channel',
    channel: { id: 'channel_C', sortOrder: 0, createdAt: '2025-01-02T00:00:00Z' },
  };

  it('BUG REPRODUCTION: channel-only optimistic update fails to place channel above agents', () => {
    // Initial state: all sortOrders are 0, agents sort first by createdAt
    const initial = sortItems([channelC, agentA, agentB]);
    expect(initial.map(getChildId)).toEqual(['agent_A', 'agent_B', 'channel_C']);

    // User drags channel_C above agent_A.
    // The drag handler computes newOrder = ['channel_C', 'agent_A', 'agent_B']
    // and optimistically updates ONLY channel sortOrders:
    //   channel_C.sortOrder = 0 (from index 0 in newOrder)
    // But agents keep their old sortOrders (still 0):
    //   agent_A.sortOrder = 0 (unchanged)
    //   agent_B.sortOrder = 0 (unchanged)

    const channelOnlyOptimistic: SidebarItem[] = [
      { type: 'agent', agent: { ...agentA.agent, sortOrder: 0 } },  // unchanged
      { type: 'agent', agent: { ...agentB.agent, sortOrder: 0 } },  // unchanged
      { type: 'channel', channel: { ...channelC.channel, sortOrder: 0 } },  // "updated" to 0 (same value!)
    ];

    const afterChannelOnly = sortItems(channelOnlyOptimistic);
    const channelOnlyOrder = afterChannelOnly.map(getChildId);

    // BUG: Channel is NOT above agents. The sort falls through to createdAt
    // tiebreaker because all sortOrders are 0, and agents were created first.
    expect(channelOnlyOrder).toEqual(['agent_A', 'agent_B', 'channel_C']);
    // The channel is still at the bottom, not at position 0 where the user dragged it!
  });

  it('FIX VERIFICATION: optimistic update for ALL items correctly reorders', () => {
    // After the fix: optimistic update for ALL items, not just channels.
    // newOrder = ['channel_C', 'agent_A', 'agent_B']
    // channel_C.sortOrder = 0
    // agent_A.sortOrder = 1
    // agent_B.sortOrder = 2

    const allOptimistic: SidebarItem[] = [
      { type: 'agent', agent: { ...agentA.agent, sortOrder: 1 } },
      { type: 'agent', agent: { ...agentB.agent, sortOrder: 2 } },
      { type: 'channel', channel: { ...channelC.channel, sortOrder: 0 } },
    ];

    const afterAllOptimistic = sortItems(allOptimistic);
    const allOptimisticOrder = afterAllOptimistic.map(getChildId);

    // FIXED: Channel is correctly placed above both agents
    expect(allOptimisticOrder).toEqual(['channel_C', 'agent_A', 'agent_B']);
  });

  it('BUG REPRODUCTION: reorder after previous sort orders were set', () => {
    // After a previous successful reorder (API responses came back):
    // agent_A.sortOrder = 0, agent_B.sortOrder = 1, channel_C.sortOrder = 2
    const prevAgentA: SidebarItem = {
      type: 'agent',
      agent: { id: 'agent_A', sortOrder: 0, createdAt: '2025-01-01T00:00:00Z' },
    };
    const prevAgentB: SidebarItem = {
      type: 'agent',
      agent: { id: 'agent_B', sortOrder: 1, createdAt: '2025-01-01T00:01:00Z' },
    };
    const prevChannelC: SidebarItem = {
      type: 'channel',
      channel: { id: 'channel_C', sortOrder: 2, createdAt: '2025-01-02T00:00:00Z' },
    };

    // User drags channel_C above agent_A.
    // newOrder = ['channel_C', 'agent_A', 'agent_B']
    // Channel-only optimistic: channel_C.sortOrder = 0
    // Agents unchanged: agent_A.sortOrder = 0, agent_B.sortOrder = 1

    const channelOnlyOptimistic: SidebarItem[] = [
      { type: 'agent', agent: { ...prevAgentA.agent, sortOrder: 0 } },  // unchanged
      { type: 'agent', agent: { ...prevAgentB.agent, sortOrder: 1 } },  // unchanged
      { type: 'channel', channel: { ...prevChannelC.channel, sortOrder: 0 } },  // optimistic: 2 -> 0
    ];

    const afterChannelOnly = sortItems(channelOnlyOptimistic);
    const channelOnlyOrder = afterChannelOnly.map(getChildId);

    // BUG: channel_C and agent_A both have sortOrder 0, tiebreaker is createdAt.
    // agent_A was created first, so it sorts before channel_C.
    expect(channelOnlyOrder).toEqual(['agent_A', 'channel_C', 'agent_B']);
    // Channel ended up between agents, not at position 0!
  });

  it('FIX VERIFICATION: reorder after previous sort orders with full optimistic update', () => {
    // Same scenario as above, but now ALL items get optimistic updates.
    // newOrder = ['channel_C', 'agent_A', 'agent_B']
    const allOptimistic: SidebarItem[] = [
      { type: 'agent', agent: { id: 'agent_A', sortOrder: 1, createdAt: '2025-01-01T00:00:00Z' } },
      { type: 'agent', agent: { id: 'agent_B', sortOrder: 2, createdAt: '2025-01-01T00:01:00Z' } },
      { type: 'channel', channel: { id: 'channel_C', sortOrder: 0, createdAt: '2025-01-02T00:00:00Z' } },
    ];

    const afterAllOptimistic = sortItems(allOptimistic);
    const allOptimisticOrder = afterAllOptimistic.map(getChildId);

    // FIXED: Channel is correctly at position 0
    expect(allOptimisticOrder).toEqual(['channel_C', 'agent_A', 'agent_B']);
  });

  it('BUG REPRODUCTION: dragging agent below channel also fails without full optimistic update', () => {
    // Initial: all sortOrders 0
    // User drags agent_A below channel_C.
    // newOrder = ['agent_B', 'channel_C', 'agent_A']
    // Channel-only optimistic: channel_C.sortOrder = 1
    // Agents unchanged: agent_A.sortOrder = 0, agent_B.sortOrder = 0

    const channelOnlyOptimistic: SidebarItem[] = [
      { type: 'agent', agent: { ...agentA.agent, sortOrder: 0 } },  // unchanged
      { type: 'agent', agent: { ...agentB.agent, sortOrder: 0 } },  // unchanged
      { type: 'channel', channel: { ...channelC.channel, sortOrder: 1 } },  // optimistic update
    ];

    const afterChannelOnly = sortItems(channelOnlyOptimistic);
    const channelOnlyOrder = afterChannelOnly.map(getChildId);

    // BUG: agents A and B both have sortOrder 0 (tied), sort by createdAt (A first)
    // Then channel C with sortOrder 1 comes after.
    // Expected: ['agent_B', 'channel_C', 'agent_A']
    // Actual: ['agent_A', 'agent_B', 'channel_C']
    expect(channelOnlyOrder).toEqual(['agent_A', 'agent_B', 'channel_C']);
    // Completely wrong order!
  });

  it('FIX VERIFICATION: dragging agent below channel works with full optimistic update', () => {
    // newOrder = ['agent_B', 'channel_C', 'agent_A']
    const allOptimistic: SidebarItem[] = [
      { type: 'agent', agent: { ...agentA.agent, sortOrder: 2 } },
      { type: 'agent', agent: { ...agentB.agent, sortOrder: 0 } },
      { type: 'channel', channel: { ...channelC.channel, sortOrder: 1 } },
    ];

    const afterAllOptimistic = sortItems(allOptimistic);
    const allOptimisticOrder = afterAllOptimistic.map(getChildId);

    // FIXED: Correct order achieved
    expect(allOptimisticOrder).toEqual(['agent_B', 'channel_C', 'agent_A']);
  });
});
