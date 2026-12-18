/**
 * REPRODUCTION TEST: Complete drag-and-drop reorder algorithm for channels above agents
 *
 * This test replicates the EXACT reorder algorithm from Layout.tsx onMouseUp handler
 * to verify that dragging a channel above an agent produces the correct newOrder.
 *
 * Previous tests only verified the optimistic update / sortItems sorting. This test
 * verifies the FULL flow: reorder calculation -> optimistic update -> final sort.
 */
import { describe, it, expect } from 'vitest';

// Replicate types from Layout.tsx
type SidebarItem =
  | { type: 'agent'; agent: { id: string; sortOrder: number; createdAt: string; categoryId: string | null } }
  | { type: 'channel'; channel: { id: string; sortOrder: number; createdAt: string; categoryId: string | null } };

type CategorySection = {
  category: { id: string; name: string; sortOrder: number };
  children: SidebarItem[];
};

// Replicate sortItems from Layout.tsx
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

/**
 * Replicate the EXACT reorder algorithm from Layout.tsx onMouseUp handler.
 * This is the code starting at "// Reorder within category".
 */
function computeReorder(
  categorizedItems: CategorySection[],
  fromId: string,
  toId: string,
  dropPos: 'above' | 'below' | null,
  dragType: 'agent' | 'channel',
): { newOrder: string[]; agentUpdates: { id: string; sortOrder: number }[]; channelUpdates: { id: string; sortOrder: number }[] } | null {
  // Find the target section (same as Layout.tsx)
  const targetSection = categorizedItems.find(section =>
    section.children.some(child => {
      const childId = child.type === 'agent' ? child.agent.id : child.channel.id;
      return childId === toId;
    })
  );
  if (!targetSection) return null;

  const children = targetSection.children;
  const itemIds = children.map(getChildId);
  const fromIdx = itemIds.indexOf(fromId);
  const toIdx = itemIds.indexOf(toId);
  if (toIdx === -1) return null;

  let newOrder: string[];
  if (fromIdx === -1) {
    // Cross-category move
    const insertIdx = dropPos === 'below' ? toIdx + 1 : toIdx;
    newOrder = [...itemIds];
    newOrder.splice(insertIdx, 0, fromId);
  } else {
    // Same category reorder
    newOrder = [...itemIds];
    newOrder.splice(fromIdx, 1);
    let insertIdx: number;
    if (dropPos === 'below') {
      insertIdx = fromIdx < toIdx ? toIdx : toIdx + 1;
    } else {
      insertIdx = fromIdx < toIdx ? toIdx - 1 : toIdx;
    }
    newOrder.splice(insertIdx, 0, fromId);
  }

  // Compute optimistic updates (same as Layout.tsx)
  const agentUpdates: { id: string; sortOrder: number }[] = [];
  const channelUpdates: { id: string; sortOrder: number }[] = [];
  newOrder.forEach((id, i) => {
    const child = children.find(c => getChildId(c) === id);
    if (child?.type === 'agent') {
      agentUpdates.push({ id, sortOrder: i });
    } else if (child?.type === 'channel') {
      channelUpdates.push({ id, sortOrder: i });
    } else if (dragType === 'agent') {
      agentUpdates.push({ id, sortOrder: i });
    } else {
      channelUpdates.push({ id, sortOrder: i });
    }
  });

  return { newOrder, agentUpdates, channelUpdates };
}

/**
 * Apply optimistic updates and re-sort to get the final visible order.
 */
function applyOptimisticAndSort(
  items: SidebarItem[],
  agentUpdates: { id: string; sortOrder: number }[],
  channelUpdates: { id: string; sortOrder: number }[],
): SidebarItem[] {
  const updated = items.map(item => {
    if (item.type === 'agent') {
      const update = agentUpdates.find(u => u.id === item.agent.id);
      return update ? { ...item, agent: { ...item.agent, sortOrder: update.sortOrder } } : item;
    } else {
      const update = channelUpdates.find(u => u.id === item.channel.id);
      return update ? { ...item, channel: { ...item.channel, sortOrder: update.sortOrder } } : item;
    }
  });
  return sortItems(updated);
}

describe('Full drag-and-drop reorder algorithm', () => {
  const catId = 'cat_dev';

  // Category with agents first (earlier createdAt), channel last
  const agentA: SidebarItem = {
    type: 'agent',
    agent: { id: 'agent_test', sortOrder: 0, createdAt: '2025-01-01T00:00:00Z', categoryId: catId },
  };
  const agentB: SidebarItem = {
    type: 'agent',
    agent: { id: 'agent_tunnel', sortOrder: 0, createdAt: '2025-01-01T00:01:00Z', categoryId: catId },
  };
  const channelC: SidebarItem = {
    type: 'channel',
    channel: { id: 'channel_general', sortOrder: 0, createdAt: '2025-01-02T00:00:00Z', categoryId: catId },
  };

  function makeCategorizedItems(items: SidebarItem[]): CategorySection[] {
    return [{
      category: { id: catId, name: 'Dev', sortOrder: 0 },
      children: sortItems(items),
    }];
  }

  it('SCENARIO: drag channel "general" above agent "test" (first agent)', () => {
    // Initial sorted order: [agent_test, agent_tunnel, channel_general]
    const categorized = makeCategorizedItems([agentA, agentB, channelC]);
    const initialOrder = categorized[0].children.map(getChildId);
    expect(initialOrder).toEqual(['agent_test', 'agent_tunnel', 'channel_general']);

    // Drag channel_general above agent_test
    const result = computeReorder(
      categorized,
      'channel_general',  // fromId (channel being dragged)
      'agent_test',        // toId (target agent)
      'above',             // dropPos
      'channel',           // dragType
    );

    expect(result).not.toBeNull();
    expect(result!.newOrder).toEqual(['channel_general', 'agent_test', 'agent_tunnel']);

    // Apply optimistic updates and verify final visible order
    const finalOrder = applyOptimisticAndSort(
      categorized[0].children,
      result!.agentUpdates,
      result!.channelUpdates,
    ).map(getChildId);

    expect(finalOrder).toEqual(['channel_general', 'agent_test', 'agent_tunnel']);
  });

  it('SCENARIO: drag channel "general" between two agents', () => {
    const categorized = makeCategorizedItems([agentA, agentB, channelC]);

    // Drag channel_general above agent_tunnel (between agents)
    const result = computeReorder(
      categorized,
      'channel_general',
      'agent_tunnel',
      'above',
      'channel',
    );

    expect(result).not.toBeNull();
    expect(result!.newOrder).toEqual(['agent_test', 'channel_general', 'agent_tunnel']);

    const finalOrder = applyOptimisticAndSort(
      categorized[0].children,
      result!.agentUpdates,
      result!.channelUpdates,
    ).map(getChildId);

    expect(finalOrder).toEqual(['agent_test', 'channel_general', 'agent_tunnel']);
  });

  it('SCENARIO: drag channel "general" below agent_tunnel (no net change)', () => {
    const categorized = makeCategorizedItems([agentA, agentB, channelC]);

    // Drag channel_general below agent_tunnel (it's already there)
    const result = computeReorder(
      categorized,
      'channel_general',
      'agent_tunnel',
      'below',
      'channel',
    );

    expect(result).not.toBeNull();
    // fromIdx=2, toIdx=1, dropPos='below', fromIdx>toIdx => insertIdx = toIdx+1 = 2
    // Same position, order unchanged
    expect(result!.newOrder).toEqual(['agent_test', 'agent_tunnel', 'channel_general']);
  });

  it('SCENARIO: drag agent "test" below channel "general"', () => {
    const categorized = makeCategorizedItems([agentA, agentB, channelC]);

    // Drag agent_test below channel_general
    const result = computeReorder(
      categorized,
      'agent_test',
      'channel_general',
      'below',
      'agent',
    );

    expect(result).not.toBeNull();
    // fromIdx=0, toIdx=2, dropPos='below', fromIdx<toIdx => insertIdx = toIdx = 2
    expect(result!.newOrder).toEqual(['agent_tunnel', 'channel_general', 'agent_test']);

    const finalOrder = applyOptimisticAndSort(
      categorized[0].children,
      result!.agentUpdates,
      result!.channelUpdates,
    ).map(getChildId);

    expect(finalOrder).toEqual(['agent_tunnel', 'channel_general', 'agent_test']);
  });

  it('SCENARIO: dropPos is null (cursor in center zone) - should still reorder', () => {
    const categorized = makeCategorizedItems([agentA, agentB, channelC]);

    // Drag channel_general over agent_test with cursor in center (dropPos=null)
    const result = computeReorder(
      categorized,
      'channel_general',
      'agent_test',
      null,  // center zone - no specific position
      'channel',
    );

    expect(result).not.toBeNull();
    // fromIdx=2, toIdx=0, dropPos=null (not 'below'), so else branch
    // fromIdx(2) < toIdx(0) is FALSE => insertIdx = toIdx = 0
    expect(result!.newOrder).toEqual(['channel_general', 'agent_test', 'agent_tunnel']);

    const finalOrder = applyOptimisticAndSort(
      categorized[0].children,
      result!.agentUpdates,
      result!.channelUpdates,
    ).map(getChildId);

    expect(finalOrder).toEqual(['channel_general', 'agent_test', 'agent_tunnel']);
  });

  it('SCENARIO: items already have non-zero sortOrders from a previous drag', () => {
    // After a previous drag, items have sortOrders: test=0, tunnel=1, general=2
    const prevAgentA: SidebarItem = {
      type: 'agent',
      agent: { ...agentA.agent, sortOrder: 0 },
    };
    const prevAgentB: SidebarItem = {
      type: 'agent',
      agent: { ...agentB.agent, sortOrder: 1 },
    };
    const prevChannelC: SidebarItem = {
      type: 'channel',
      channel: { ...channelC.channel, sortOrder: 2 },
    };

    const categorized = makeCategorizedItems([prevAgentA, prevAgentB, prevChannelC]);
    expect(categorized[0].children.map(getChildId)).toEqual(['agent_test', 'agent_tunnel', 'channel_general']);

    // Drag channel_general above agent_test
    const result = computeReorder(
      categorized,
      'channel_general',
      'agent_test',
      'above',
      'channel',
    );

    expect(result).not.toBeNull();
    expect(result!.newOrder).toEqual(['channel_general', 'agent_test', 'agent_tunnel']);

    const finalOrder = applyOptimisticAndSort(
      categorized[0].children,
      result!.agentUpdates,
      result!.channelUpdates,
    ).map(getChildId);

    expect(finalOrder).toEqual(['channel_general', 'agent_test', 'agent_tunnel']);
  });

  it('EDGE CASE: single category with only channel and agent', () => {
    const singleAgent: SidebarItem = {
      type: 'agent',
      agent: { id: 'agent_solo', sortOrder: 0, createdAt: '2025-01-01T00:00:00Z', categoryId: catId },
    };
    const singleChannel: SidebarItem = {
      type: 'channel',
      channel: { id: 'channel_solo', sortOrder: 0, createdAt: '2025-01-02T00:00:00Z', categoryId: catId },
    };

    const categorized = makeCategorizedItems([singleAgent, singleChannel]);
    // Agent sorts first (earlier createdAt)
    expect(categorized[0].children.map(getChildId)).toEqual(['agent_solo', 'channel_solo']);

    // Drag channel above agent
    const result = computeReorder(
      categorized,
      'channel_solo',
      'agent_solo',
      'above',
      'channel',
    );

    expect(result).not.toBeNull();
    expect(result!.newOrder).toEqual(['channel_solo', 'agent_solo']);

    const finalOrder = applyOptimisticAndSort(
      categorized[0].children,
      result!.agentUpdates,
      result!.channelUpdates,
    ).map(getChildId);

    expect(finalOrder).toEqual(['channel_solo', 'agent_solo']);
  });
});
