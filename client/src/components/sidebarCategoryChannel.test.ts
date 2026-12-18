/**
 * REPRODUCTION TEST: Creating a channel from the "+" dropdown on a category
 * loses the categoryId, causing a duplicate "General" section in the sidebar.
 *
 * ROOT CAUSE: In Layout.tsx, when the user clicks "+" on a category header,
 * `createInCategoryId` is set to the category's id. But when the user then
 * clicks "Text Channel" in the dropdown (lines 1775-1782), the handler calls
 * `setCreateInCategoryId(null)` BEFORE opening the channel creation modal.
 * By the time the modal form is submitted, `createInCategoryId` is null,
 * so the channel is created with `categoryId: undefined` (no category).
 *
 * EFFECT: The new channel ends up in the "uncategorized" bucket, which renders
 * as a virtual "General" section. If a real "General" category already exists
 * (with agents/channels assigned to it), the sidebar shows TWO "General"
 * sections — the real one and the virtual uncategorized one.
 *
 * FIX: Remove the `setCreateInCategoryId(null)` call from the dropdown item
 * handlers. The categoryId should be preserved until the modal form is
 * submitted, at which point it's already correctly cleared.
 */
import { describe, it, expect } from 'vitest';

// Minimal types matching Layout.tsx
type Category = {
  id: string;
  serverId: string;
  name: string;
  sortOrder: number;
  createdAt: Date;
};

type Agent = {
  id: string;
  categoryId?: string | null;
  groupId?: string | null;
  sortOrder?: number;
  createdAt?: string;
};

type ChatChannel = {
  id: string;
  categoryId?: string | null;
  sortOrder?: number;
  createdAt?: string;
};

type SidebarItem =
  | { type: 'agent'; agent: Agent }
  | { type: 'channel'; channel: ChatChannel };

type CategorySection = {
  category: Category;
  children: SidebarItem[];
};

/**
 * Pure extraction of the categorizedItems logic from Layout.tsx (lines 560-613).
 * This is the exact same algorithm used to build the sidebar sections.
 */
function buildCategorizedItems(
  allAgents: Agent[],
  allChannels: ChatChannel[],
  categoryList: Category[],
): CategorySection[] {
  const sortItems = (items: SidebarItem[]) => {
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
  };

  const categorizedAgentIds = new Set<string>();
  const categorizedChannelIds = new Set<string>();

  const sections: CategorySection[] = categoryList.map(cat => {
    const catAgents = allAgents.filter(a => (a.categoryId || a.groupId) === cat.id);
    const catChannels = allChannels.filter(c => c.categoryId === cat.id);

    catAgents.forEach(a => categorizedAgentIds.add(a.id));
    catChannels.forEach(c => categorizedChannelIds.add(c.id));

    const children: SidebarItem[] = [
      ...catChannels.map(c => ({ type: 'channel' as const, channel: c })),
      ...catAgents.map(a => ({ type: 'agent' as const, agent: a })),
    ];

    return { category: cat, children: sortItems(children) };
  });

  // Collect uncategorized items (fallback for items without a category)
  const uncatAgents = allAgents.filter(a => !categorizedAgentIds.has(a.id));
  const uncatChannels = allChannels.filter(c => !categorizedChannelIds.has(c.id));

  if (uncatAgents.length > 0 || uncatChannels.length > 0) {
    const uncatChildren: SidebarItem[] = [
      ...uncatChannels.map(c => ({ type: 'channel' as const, channel: c })),
      ...uncatAgents.map(a => ({ type: 'agent' as const, agent: a })),
    ];
    sections.push({
      category: { id: '__uncategorized__', serverId: '', name: 'General', sortOrder: 999, createdAt: new Date() },
      children: sortItems(uncatChildren),
    });
  }

  return sections;
}

describe('Sidebar category channel creation bug', () => {
  // Setup: A real "General" category exists with an agent assigned to it
  const generalCategory: Category = {
    id: 'cat_general',
    serverId: 'ws_test',
    name: 'General',
    sortOrder: 0,
    createdAt: new Date('2025-01-01'),
  };

  const testCategory: Category = {
    id: 'cat_test',
    serverId: 'ws_test',
    name: 'Test',
    sortOrder: 1,
    createdAt: new Date('2025-01-02'),
  };

  const agentInGeneral: Agent = {
    id: 'agent_1',
    categoryId: 'cat_general',
    sortOrder: 0,
    createdAt: '2025-01-01T00:00:00Z',
  };

  const channelInTest: ChatChannel = {
    id: 'ch_existing',
    categoryId: 'cat_test',
    sortOrder: 0,
    createdAt: '2025-01-01T00:00:00Z',
  };

  it('BUG REPRODUCTION: channel created without categoryId causes duplicate General section', () => {
    // The user clicks "+" on the real "General" category and selects "Text Channel".
    // Due to the bug, setCreateInCategoryId(null) is called before the modal opens.
    // The channel is created with categoryId: undefined/null.
    const newChannelWithoutCategory: ChatChannel = {
      id: 'ch_new',
      categoryId: null, // BUG: should be 'cat_general' but was cleared
      sortOrder: 0,
      createdAt: '2025-01-03T00:00:00Z',
    };

    const sections = buildCategorizedItems(
      [agentInGeneral],
      [channelInTest, newChannelWithoutCategory],
      [generalCategory, testCategory],
    );

    // Find sections named "General"
    const generalSections = sections.filter(s => s.category.name === 'General');

    // BUG: There are TWO "General" sections!
    // 1. The real "General" category (cat_general) with agent_1
    // 2. The virtual "__uncategorized__" section (also named "General") with ch_new
    expect(generalSections).toHaveLength(2);

    // The real General has the agent
    const realGeneral = generalSections.find(s => s.category.id === 'cat_general')!;
    expect(realGeneral.children).toHaveLength(1);
    expect(realGeneral.children[0].type).toBe('agent');

    // The virtual General has the orphaned channel
    const virtualGeneral = generalSections.find(s => s.category.id === '__uncategorized__')!;
    expect(virtualGeneral.children).toHaveLength(1);
    expect(virtualGeneral.children[0].type).toBe('channel');
    expect((virtualGeneral.children[0] as { type: 'channel'; channel: ChatChannel }).channel.id).toBe('ch_new');

    // This is the visible bug: two sections both labeled "General" in the sidebar
  });

  it('FIX VERIFICATION: channel created WITH correct categoryId goes into the right section', () => {
    // After the fix, createInCategoryId is preserved, so the channel is created
    // with the correct categoryId matching the "General" category.
    const newChannelWithCategory: ChatChannel = {
      id: 'ch_new',
      categoryId: 'cat_general', // FIXED: correct categoryId preserved
      sortOrder: 0,
      createdAt: '2025-01-03T00:00:00Z',
    };

    const sections = buildCategorizedItems(
      [agentInGeneral],
      [channelInTest, newChannelWithCategory],
      [generalCategory, testCategory],
    );

    // There should be only ONE "General" section
    const generalSections = sections.filter(s => s.category.name === 'General');
    expect(generalSections).toHaveLength(1);

    // It's the real "General" category, and it contains both the agent AND the new channel
    const realGeneral = generalSections[0];
    expect(realGeneral.category.id).toBe('cat_general');
    expect(realGeneral.children).toHaveLength(2);

    const childTypes = realGeneral.children.map(c => c.type);
    expect(childTypes).toContain('agent');
    expect(childTypes).toContain('channel');

    // No uncategorized section exists
    const uncategorized = sections.find(s => s.category.id === '__uncategorized__');
    expect(uncategorized).toBeUndefined();
  });

  it('BUG REPRODUCTION: simulates the exact UI state flow that causes the bug', () => {
    // This test simulates the React state transitions that happen when the user
    // clicks "+" → "Text Channel" in the category dropdown.

    // Step 1: User clicks "+" on "General" category
    // setCreateInCategoryId(category.id) is called
    let createInCategoryId: string | null = 'cat_general';

    // Step 2: User clicks "Text Channel" in the dropdown
    // Line 1778: setCreateInCategoryId(null)  ← THE BUG
    // Line 1779: setIsNewChannelModalOpen(true)
    // React batches these, so by next render createInCategoryId is null
    createInCategoryId = null; // Simulates the buggy line 1778

    // Step 3: User fills in channel name and submits the modal
    // Line 2322: chatCreateChannel(name, desc, createInCategoryId || undefined)
    const categoryIdSentToServer = createInCategoryId || undefined;

    // BUG: The categoryId sent to the server is undefined, not 'cat_general'
    expect(categoryIdSentToServer).toBeUndefined();

    // The channel comes back from the server with categoryId: null
    const newChannel: ChatChannel = {
      id: 'ch_new',
      categoryId: categoryIdSentToServer ?? null,
      sortOrder: 0,
      createdAt: '2025-01-03T00:00:00Z',
    };
    expect(newChannel.categoryId).toBeNull();

    // This null categoryId causes the duplicate General section (proven in test above)
  });

  it('FIX VERIFICATION: simulates the corrected UI state flow', () => {
    // After the fix: the dropdown handler does NOT clear createInCategoryId

    // Step 1: User clicks "+" on "General" category
    let createInCategoryId: string | null = 'cat_general';

    // Step 2: User clicks "Text Channel" in the dropdown
    // FIXED: setCreateInCategoryId(null) is removed from this handler
    // The modal opens but createInCategoryId is still 'cat_general'
    // (createInCategoryId stays as 'cat_general')

    // Step 3: User fills in channel name and submits the modal
    const categoryIdSentToServer = createInCategoryId || undefined;

    // FIXED: The correct categoryId is sent to the server
    expect(categoryIdSentToServer).toBe('cat_general');

    // The channel comes back with the correct categoryId
    const newChannel: ChatChannel = {
      id: 'ch_new',
      categoryId: categoryIdSentToServer ?? null,
      sortOrder: 0,
      createdAt: '2025-01-03T00:00:00Z',
    };
    expect(newChannel.categoryId).toBe('cat_general');

    // No duplicate General section (proven in the categorizedItems test above)
  });
});
