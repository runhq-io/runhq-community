/**
 * Unified Channel Store
 *
 * Replaces separate agentStore and chatStore with a single store that manages
 * all channels (chat, preview, agent, or any combination).
 */

import { useMemo } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { Agent, AssistantContext, Channel, ChatChannelMessage, ChatMessage } from '@runhq/server-protocol';
import { platform } from '../platform';
import { useAgentStore } from './agentStore';
import { useConnectionStore } from './connectionStore';
import { useJobStore, todoAdapter } from './jobStore';
import { useUnreadStore } from './unreadStore';
import { isChatChannelInView } from './chatDockStore';

// Note: platform() must NOT be called at module top level — it throws if
// invoked before configurePlatform() runs at app entry. All call sites here
// are inside action bodies or listener callbacks (lazy at call time).

// ============================================================================
// Cross-store adapters
// ============================================================================
//
// channelStore is the dependency hub. Cross-store interactions:
//
//   * agentStore, connectionStore, jobStore, unreadStore — in-package
//     siblings, direct imports (see top of file).
//   * todoStore — still in client/. The TodoStoreAdapter defined in
//     jobStore.ts is the single registration point; channelStore shares it
//     via the exported `todoAdapter()` accessor.

// Module-level flag to prevent setting up listeners multiple times
let listenersInitialized = false;
let channelUnsubscribers: Array<() => void> = [];

/**
 * The Agent an agent-feature Channel stands for. Mirrors server-side
 * ChannelService.channelToAgent() — the server builds its `agents` list with
 * exactly this, so the client can derive that list from the channels it
 * already holds instead of receiving every agent twice.
 */
export function agentFromChannel(channel: Channel): Agent {
  const cfg: any = channel.agentConfig || {};
  const rt: any = channel.agentRuntime;
  return {
    id: channel.id,
    serverId: channel.serverId,
    name: channel.name,
    jobTitle: channel.description,
    systemPrompt: cfg.systemPrompt ?? null,
    model: cfg.model ?? null,
    config: cfg.config ?? null,
    character: cfg.character ?? null,
    status: rt?.status ?? 'idle',
    statusSummary: rt?.statusSummary ?? null,
    objective: rt?.objective ?? null,
    result: rt?.result ?? null,
    error: rt?.error ?? null,
    currentNode: rt?.currentNode ?? null,
    currentNodeType: rt?.currentNodeType ?? null,
    activeModality: rt?.activeModality ?? null,
    executionType: rt?.executionType ?? null,
    capabilities: rt?.capabilities ?? null,
    lastSeen: rt?.lastSeen ? new Date(rt.lastSeen) : null,
    undeletable: cfg.undeletable ?? false,
    rawSystemPrompt: cfg.rawSystemPrompt ?? false,
    monitoringIntervalMs: cfg.monitoringIntervalMs ?? null,
    nextCheckAt: rt?.nextCheckAt ?? null,
    categoryId: channel.categoryId,
    sortOrder: channel.sortOrder,
    groupId: channel.categoryId,
    runtime: cfg.runtime ?? 'peonbot',
    openclawPort: rt?.openclawPort ?? null,
    openclawPid: rt?.openclawPid ?? null,
    createdAt: new Date(channel.createdAt),
    updatedAt: new Date(channel.updatedAt),
    createdBy: channel.createdBy,
  };
}

// Keep the agentStore's entry for an agent-feature channel current.
function channelToAgentStore(channel: Channel) {
  const agent = agentFromChannel(channel);
  useAgentStore.setState((state) => {
    const agents = new Map(state.agents);
    agents.set(agent.id, agent);
    return { agents };
  });
}

// ============================================================================
// Types
// ============================================================================

export interface ExecutingTool {
  name: string;
  input: Record<string, unknown>;
  startedAt: number;
}

export interface ExecutionStep {
  type: 'tool_start' | 'tool_end' | 'thinking' | 'response' | 'server_tool';
  timestamp: number;
  data: any;
}

// ============================================================================
// Store
// ============================================================================

interface ChannelState {
  // Core
  channels: Map<string, Channel>;
  selectedChannelId: string | null;
  previousChannelId: string | null;

  // Agent conversations (1:1 user <-> assistant, keyed by channelId)
  agentConversations: Map<string, ChatMessage[]>;

  // Chat messages (multi-user, keyed by channelId)
  chatMessages: Map<string, ChatChannelMessage[]>;
  loadingHistory: Map<string, boolean>;
  hasMoreHistory: Map<string, boolean>;

  // Typing indicators (keyed by chat channelId → map of agentChannelId → agentName)
  typingAgents: Map<string, Map<string, string>>;

  // Per-channel agent membership (keyed by channelId → list of agent Channels)
  channelAgents: Map<string, Channel[]>;

  // Agent ephemeral state (keyed by channelId)
  executingTools: Map<string, ExecutingTool[]>;
  streamingChannels: Set<string>;
  thinkingContent: Map<string, string>;
  executionHistory: Record<string, ExecutionStep[]>;

  // Files channel browse paths (channelId → path to navigate to)
  filesBrowsePaths: Map<string, string>;
  filesHighlightFile: Map<string, string>; // channelId → filename to highlight/select
  setFilesBrowsePath(channelId: string, path: string, highlightFile?: string): void;
  consumeFilesBrowsePath(channelId: string): string | undefined;
  consumeFilesHighlightFile(channelId: string): string | undefined;

  // Actions
  hydrateChannels(channels: Channel[]): void;
  fetchChannels(): Promise<void>;
  selectChannel(channelId: string | null): void;
  markChatChannelViewed(channelId: string): void;
  getChannel(channelId: string): Channel | undefined;
  /**
   * Hold a channel fetched on its own (one the workspace snapshot does not
   * carry — an archived job's chat), with its agent when it is one.
   */
  ingestChannel(channel: Channel): void;
  /**
   * Fetch one channel from the workspace and hold it (ingestChannel). Resolves
   * the channel, or null when the workspace has none by that id; rejects when
   * the workspace could not be asked.
   */
  fetchChannel(channelId: string): Promise<Channel | null>;
  getSelectedChannel(): Channel | undefined;
  createChannel(input: any): Promise<string | null>;
  /**
   * Start an agent chat from its first message — in a project, or the
   * server's own (`projectId` null), on one of the server's agents
   * (`assistantAgentId` null: the server's default): the server creates the
   * room (`assistant` feature) and it is added here at once, wearing the
   * message's first words; the server renames it to what the chat is about
   * over the socket a beat later. Resolves the room id; throws with the
   * server's reason when it could not be started.
   */
  startAgentChat(projectId: string | null, message: string, assistantAgentId?: string | null): Promise<string>;
  /** Move an agent chat to a project, or to none (server-wide). Throws with the server's reason. */
  moveAgentChat(channelId: string, projectId: string | null): Promise<void>;
  /** Change the agent an agent chat runs on (`null`: the server's default). Throws with the server's reason. */
  setAgentChatAgent(channelId: string, assistantAgentId: string | null): Promise<void>;
  cloneChannel(sourceId: string, overrides?: { name?: string }): Promise<string | null>;
  updateChannel(id: string, updates: any): Promise<boolean>;
  reorderChannels(channelIds: string[]): Promise<void>;
  refreshChannel(id: string, updates: Partial<Channel>): void;
  deleteChannel(id: string): Promise<boolean>;

  // Agent operations
  startAgent(channelId: string, prompt?: string, image?: string): Promise<void>;
  stopAgent(channelId: string): Promise<void>;
  pauseAgent(channelId: string): Promise<void>;
  resumeAgent(channelId: string, message?: string, image?: string): Promise<void>;

  // Channel agent management
  fetchChannelAgents(channelId: string): Promise<void>;
  addAgentToChannel(channelId: string, agentChannelId: string): void;
  removeAgentFromChannel(channelId: string, agentChannelId: string): void;

  // Chat messages
  /** `context` = what the sender was looking at; used only to situate an agent turn. */
  sendChatMessage(channelId: string, content: string, context?: AssistantContext | null): void;
  editChatMessage(messageId: string, content: string): void;
  deleteChatMessage(messageId: string): void;
  loadChatHistory(channelId: string): void;

  // Agent conversation
  loadAgentConversation(channelId: string): Promise<void>;

  // Listeners
  setupListeners(): () => void;
  clearAll(): void;
}

export const useChannelStore = create<ChannelState>()((set, get) => ({
  // Initial state
  channels: new Map(),
  selectedChannelId: null,
  previousChannelId: null,
  agentConversations: new Map(),
  chatMessages: new Map(),
  loadingHistory: new Map(),
  hasMoreHistory: new Map(),
  channelAgents: new Map(),
  typingAgents: new Map(),
  executingTools: new Map(),
  streamingChannels: new Set(),
  thinkingContent: new Map(),
  executionHistory: {},
  filesBrowsePaths: new Map(),
  filesHighlightFile: new Map(),

  setFilesBrowsePath: (channelId: string, path: string, highlightFile?: string) => {
    set(state => {
      const m = new Map(state.filesBrowsePaths);
      m.set(channelId, path);
      const h = new Map(state.filesHighlightFile);
      if (highlightFile) {
        h.set(channelId, highlightFile);
      } else {
        h.delete(channelId);
      }
      return { filesBrowsePaths: m, filesHighlightFile: h };
    });
  },

  consumeFilesBrowsePath: (channelId: string) => {
    const path = get().filesBrowsePaths.get(channelId);
    if (path) {
      set(state => {
        const m = new Map(state.filesBrowsePaths);
        m.delete(channelId);
        return { filesBrowsePaths: m };
      });
    }
    return path;
  },

  consumeFilesHighlightFile: (channelId: string) => {
    const filename = get().filesHighlightFile.get(channelId);
    if (filename) {
      set(state => {
        const h = new Map(state.filesHighlightFile);
        h.delete(channelId);
        return { filesHighlightFile: h };
      });
    }
    return filename;
  },

  hydrateChannels: (channels: Channel[]) => {
    const map = new Map<string, Channel>();
    for (const ch of channels) {
      map.set(ch.id, ch);
    }
    set({ channels: map });
  },

  // Initial bulk load of the connected server's channels. The WS subscribe only
  // streams live channel deltas (onCreated/onUpdated/onDeleted), never a
  // snapshot — so without this the channel list starts empty. Web hydrates
  // channels from window.server.init(); this is the standalone equivalent used
  // by clients that connect outside the web shell (mobile). projectId is
  // normalized from the legacy tankId/categoryId fields exactly as the WS
  // listeners do, so grouping-by-project is consistent across both paths.
  fetchChannels: async () => {
    try {
      const raw = await window.server.channels.list();
      const map = new Map<string, Channel>();
      for (const c of raw) {
        const channel = {
          ...c,
          projectId: c.projectId ?? c.tankId ?? c.categoryId ?? null,
        } as Channel;
        map.set(channel.id, channel);
      }
      set({ channels: map });
    } catch (err) {
      console.error('[ChannelStore] Failed to fetch channels:', err);
    }
  },

  selectChannel: (channelId: string | null) => {
    const current = get().selectedChannelId;
    set({
      selectedChannelId: channelId,
      ...(channelId && channelId !== current && current ? { previousChannelId: current } : {}),
    });

    // Persist selection per-server (storage so it survives tab/browser close).
    // Fire-and-forget: a failed write should not block channel selection.
    if (channelId) {
      const sid = useConnectionStore.getState().serverId;
      if (sid) {
        void platform()
          .storage.set(`runhq:last-view:${sid}`, JSON.stringify({ type: 'channel', id: channelId }))
          .catch(() => {});
      }
    }

    if (channelId) {
      const state = get();
      const channel = state.channels.get(channelId);

      // Mark channel as read
      if (channel) {
        const isTodo = channel.type === 'todo' || (!channel.type || channel.type === 'chat') && channel.name === 'todo';
        const unread = useUnreadStore.getState();
        if (isTodo) {
          const todoCount = todoAdapter()?.getTodoCountByChannel(channelId) ?? 0;
          unread.markAsRead(channelId, todoCount);
        } else {
          unread.markAsRead(channelId, unread.serverCounts.get(channelId) ?? 0);
        }
      }

      // Load chat history if needed — hasMoreHistory is only set after onHistory fires,
      // so undefined means history was never fetched (even if WS messages populated chatMessages)
      if (channel?.enabledFeatures.includes('chat') && state.hasMoreHistory.get(channelId) === undefined) {
        get().loadChatHistory(channelId);
      }

      // Load agent conversation if needed
      if (channel?.enabledFeatures.includes('agent') && !state.agentConversations.has(channelId)) {
        get().loadAgentConversation(channelId);
      }

    }
  },

  /**
   * The viewer is now looking at this chat room (the chat dock opened on
   * it): advance its read cursor and make sure its history is loaded. The
   * chat half of `selectChannel`, for a room that is on screen WITHOUT
   * being the channel layer's selection.
   */
  markChatChannelViewed: (channelId: string) => {
    const state = get();
    const channel = state.channels.get(channelId);
    if (!channel) return;
    const unread = useUnreadStore.getState();
    unread.markAsRead(channelId, unread.serverCounts.get(channelId) ?? 0);
    if (channel.enabledFeatures.includes('chat') && state.hasMoreHistory.get(channelId) === undefined) {
      get().loadChatHistory(channelId);
    }
  },

  getChannel: (channelId: string) => get().channels.get(channelId),
  fetchChannel: async (channelId: string) => {
    const fetched: Channel | null = await window.server.channels.get(channelId);
    if (fetched) get().ingestChannel(fetched);
    return fetched ?? null;
  },

  ingestChannel: (channel: Channel) => {
    set((state) => {
      const channels = new Map(state.channels);
      channels.set(channel.id, channel);
      return { channels };
    });
    if (channel.enabledFeatures?.includes('agent')) channelToAgentStore(channel);
  },
  getSelectedChannel: () => {
    const { channels, selectedChannelId } = get();
    return selectedChannelId ? channels.get(selectedChannelId) : undefined;
  },

  createChannel: async (input: any) => {
    try {
      // Create channel with enabledFeatures included in the request
      const chatChannel = await window.server.chat.createChannel({
        name: input.name,
        description: input.description,
        categoryId: input.projectId || input.categoryId,
        isPrivate: input.isPrivate,
        enabledFeatures: input.enabledFeatures,
        ...(input.type && { type: input.type }),
        ...(input.projectId && { projectId: input.projectId }),
      });
      if (!chatChannel?.id) return null;

      // Always PATCH enabledFeatures + agentConfig to ensure DB persistence
      // (server POST may not support enabledFeatures; agentConfig always via PATCH)
      const patchFields: Record<string, any> = {};
      if (input.enabledFeatures) patchFields.enabledFeatures = input.enabledFeatures;
      if (input.agentConfig) patchFields.agentConfig = input.agentConfig;
      if (input.previewUrl) patchFields.previewUrl = input.previewUrl;
      let finalChannel = chatChannel;
      if (Object.keys(patchFields).length > 0) {
        try {
          const updated = await window.server.chat.updateChannel(chatChannel.id, patchFields);
          if (updated) finalChannel = updated;
        } catch (patchErr) {
          console.error('[ChannelStore] PATCH failed (features may not persist):', patchErr);
        }
      }

      // Add to store immediately
      const channel: Channel = {
        id: finalChannel.id,
        serverId: finalChannel.serverId,
        name: finalChannel.name,
        description: finalChannel.description ?? null,
        type: finalChannel.type ?? input.type ?? 'chat',
        enabledFeatures: finalChannel.enabledFeatures ?? input.enabledFeatures ?? ['chat'],
        previewUrl: finalChannel.previewUrl ?? null,
        isPrivate: finalChannel.isPrivate ?? false,
        projectId: finalChannel.projectId ?? input.projectId ?? null,
        categoryId: finalChannel.categoryId ?? null,
        sortOrder: finalChannel.sortOrder ?? 0,
        createdBy: finalChannel.createdBy ?? null,
        createdByName: finalChannel.createdByName ?? null,
        createdAt: finalChannel.createdAt,
        updatedAt: finalChannel.updatedAt ?? finalChannel.createdAt,
        agentConfig: finalChannel.agentConfig ?? null,
        agentRuntime: finalChannel.agentRuntime ?? null,
        todoConfig: finalChannel.todoConfig ?? null,
        assistantAgentId: finalChannel.assistantAgentId ?? null,
      };
      set((state) => {
        const channels = new Map(state.channels);
        channels.set(channel.id, channel);
        return { channels };
      });

      // If this is an agent channel, also add to agentStore so sidebar shows agent icon
      if (channel.enabledFeatures?.includes('agent')) {
        channelToAgentStore(channel);
      }

      return channel.id;
    } catch (err) {
      console.error('[ChannelStore] Failed to create channel:', err);
      return null;
    }
  },

  startAgentChat: async (projectId: string | null, message: string, assistantAgentId: string | null = null) => {
    const created = await window.server.chat.startAgentChat(projectId, message, assistantAgentId);
    if (!created?.id) throw new Error('The chat could not be started');
    const channel: Channel = {
      id: created.id,
      serverId: created.serverId,
      name: created.name,
      description: created.description ?? null,
      type: created.type ?? 'chat',
      enabledFeatures: created.enabledFeatures ?? ['chat', 'assistant'],
      previewUrl: created.previewUrl ?? null,
      isPrivate: created.isPrivate ?? false,
      projectId: created.projectId ?? projectId,
      categoryId: created.categoryId ?? null,
      sortOrder: created.sortOrder ?? 0,
      createdBy: created.createdBy ?? null,
      createdByName: created.createdByName ?? null,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt ?? created.createdAt,
      agentConfig: created.agentConfig ?? null,
      agentRuntime: created.agentRuntime ?? null,
      todoConfig: created.todoConfig ?? null,
      assistantAgentId: created.assistantAgentId ?? assistantAgentId,
    };
    set((state) => {
      const channels = new Map(state.channels);
      channels.set(channel.id, channel);
      return { channels };
    });
    return channel.id;
  },

  moveAgentChat: async (channelId: string, projectId: string | null) => {
    const updated = await window.server.chat.moveAgentChat(channelId, projectId);
    set((state) => {
      const current = state.channels.get(channelId);
      if (!current) return {};
      const channels = new Map(state.channels);
      channels.set(channelId, { ...current, projectId: updated?.projectId ?? projectId, categoryId: updated?.categoryId ?? projectId });
      return { channels };
    });
  },

  setAgentChatAgent: async (channelId: string, assistantAgentId: string | null) => {
    const updated = await window.server.chat.setAgentChatAgent(channelId, assistantAgentId);
    // The server's push (`channel_updated`) refreshes the room too; setting
    // it here means the header shows the choice the moment the PATCH lands.
    set((state) => {
      const current = state.channels.get(channelId);
      if (!current) return {};
      const channels = new Map(state.channels);
      channels.set(channelId, { ...current, assistantAgentId: updated?.assistantAgentId ?? assistantAgentId });
      return { channels };
    });
  },

  cloneChannel: async (sourceId: string, overrides?: { name?: string }) => {
    try {
      const cloned = await window.server.chat.cloneChannel(sourceId, overrides);
      if (!cloned?.id) return null;

      const channel: Channel = {
        ...cloned,
        // Normalize projectId from legacy fields (matches hydration path)
        projectId: cloned.projectId ?? cloned.tankId ?? cloned.categoryId ?? null,
      };
      set((state) => {
        const channels = new Map(state.channels);
        channels.set(channel.id, channel);
        return { channels };
      });

      if (channel.enabledFeatures?.includes('agent')) {
        channelToAgentStore(channel);
      }

      return channel.id;
    } catch (err) {
      console.error('[ChannelStore] Failed to clone channel:', err);
      return null;
    }
  },

  updateChannel: async (id: string, updates: any) => {
    try {
      // Use legacy chat channel endpoint which is the working server route
      const updated = await window.server.chat.updateChannel(id, updates);
      if (updated) {
        set((state) => {
          const channels = new Map(state.channels);
          const existing = channels.get(id);
          // Merge response into existing channel to preserve fields the legacy API doesn't return
          channels.set(id, existing ? { ...existing, ...updated } : updated);
          return { channels };
        });
      }
      return true;
    } catch (err) {
      console.error('[ChannelStore] Failed to update channel:', err);
      return false;
    }
  },

  reorderChannels: async (channelIds: string[]) => {
    // Optimistic update
    set((state) => {
      const channels = new Map(state.channels);
      channelIds.forEach((id, index) => {
        const ch = channels.get(id);
        if (ch) channels.set(id, { ...ch, sortOrder: index });
      });
      return { channels };
    });
    // Persist each sortOrder update
    try {
      await Promise.all(channelIds.map((id, index) =>
        window.server.chat.updateChannel(id, { sortOrder: index })
      ));
    } catch (err) {
      console.error('[ChannelStore] Failed to reorder channels:', err);
    }
  },

  refreshChannel: (id: string, updates: Partial<Channel>) => {
    set((state) => {
      const channels = new Map(state.channels);
      const existing = channels.get(id);
      if (existing) {
        channels.set(id, { ...existing, ...updates });
      }
      return { channels };
    });

    // Sync agentStore when agent config changes (e.g. character sprite, name)
    if (updates.agentConfig || updates.name) {
      useAgentStore.setState((state) => {
        const agent = state.agents.get(id);
        if (!agent) return state;
        const character = updates.agentConfig?.character ?? agent.character;
        const name = updates.name ?? agent.name;
        if (agent.character === character && agent.name === name) return state;
        const agents = new Map(state.agents);
        agents.set(id, { ...agent, character, name });
        return { agents };
      });
    }
  },

  deleteChannel: async (id: string) => {
    try {
      await window.server.chat.deleteChannel(id);
      // Remove from local state immediately
      set((state) => {
        const channels = new Map(state.channels);
        channels.delete(id);
        return {
          channels,
          selectedChannelId: state.selectedChannelId === id ? null : state.selectedChannelId,
        };
      });
      return true;
    } catch (err) {
      console.error('[ChannelStore] Failed to delete channel:', err);
      return false;
    }
  },

  // Agent operations
  startAgent: async (channelId: string, prompt?: string, image?: string) => {
    try {
      await window.server.channels.startAgent(channelId, prompt, image);
    } catch (err) {
      console.error('[ChannelStore] Failed to start agent:', err);
    }
  },

  stopAgent: async (channelId: string) => {
    try {
      await window.server.channels.stopAgent(channelId);
    } catch (err) {
      console.error('[ChannelStore] Failed to stop agent:', err);
    }
  },

  pauseAgent: async (channelId: string) => {
    try {
      await window.server.channels.pauseAgent(channelId);
    } catch (err) {
      console.error('[ChannelStore] Failed to pause agent:', err);
    }
  },

  resumeAgent: async (channelId: string, message?: string, image?: string) => {
    try {
      await window.server.channels.resumeAgent(channelId, message, image);
    } catch (err) {
      console.error('[ChannelStore] Failed to resume agent:', err);
    }
  },

  // Channel agent management
  fetchChannelAgents: async (channelId: string) => {
    try {
      const agents = await window.server.channels.getChannelAgents(channelId);
      set((state) => {
        const channelAgents = new Map(state.channelAgents);
        channelAgents.set(channelId, agents);
        return { channelAgents };
      });
    } catch (err) {
      console.error('[ChannelStore] Failed to fetch channel agents:', err);
    }
  },

  addAgentToChannel: (channelId: string, agentChannelId: string) => {
    window.server.channels.addAgentToChannel(channelId, agentChannelId);
  },

  removeAgentFromChannel: (channelId: string, agentChannelId: string) => {
    window.server.channels.removeAgentFromChannel(channelId, agentChannelId);
  },

  // Chat messages
  sendChatMessage: (channelId: string, content: string, context?: AssistantContext | null) => {
    window.server.chat.sendMessage(channelId, content, context);
  },

  editChatMessage: (messageId: string, content: string) => {
    window.server.chat.editMessage(messageId, content);
  },

  deleteChatMessage: (messageId: string) => {
    window.server.chat.deleteMessage(messageId);
  },

  loadChatHistory: (channelId: string) => {
    const state = get();
    if (state.loadingHistory.get(channelId)) return;
    if (state.hasMoreHistory.get(channelId) === false) return;
    const msgs = state.chatMessages.get(channelId) || [];
    const oldest = msgs[0]?.createdAt;
    set({ loadingHistory: new Map(state.loadingHistory).set(channelId, true) });
    try {
      window.server.chat.getHistory(channelId, oldest, 50);
    } catch (err) {
      console.error('[ChannelStore] Failed to request chat history:', err);
      set((s) => ({ loadingHistory: new Map(s.loadingHistory).set(channelId, false) }));
    }
    // Safety timeout: if onHistory never fires, clear loading after 2s
    setTimeout(() => {
      const s = get();
      if (s.loadingHistory.get(channelId)) {
        set({ loadingHistory: new Map(s.loadingHistory).set(channelId, false) });
      }
    }, 2000);
  },

  // Agent conversation
  loadAgentConversation: async (channelId: string) => {
    try {
      const msgs = await window.server.channels.getAgentMessages(channelId);
      set((state) => {
        const conversations = new Map(state.agentConversations);
        conversations.set(channelId, msgs);
        return { agentConversations: conversations };
      });
    } catch (err) {
      console.error('[ChannelStore] Failed to load agent conversation:', err);
    }
  },

  setupListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;

    channelUnsubscribers = [];
    const unsubs = channelUnsubscribers;

    // ---- Channel events (unified) ----
    unsubs.push(window.server.channels.onCreated((data: any) => {
      const raw = data.channel;
      if (!raw) return;
      // Normalize projectId from legacy fields (same as hydration)
      const channel: Channel = { ...raw, projectId: raw.projectId ?? raw.tankId ?? raw.categoryId ?? null };
      set((state) => {
        const channels = new Map(state.channels);
        if (!channels.has(channel.id)) channels.set(channel.id, channel);
        return { channels };
      });
    }));

    unsubs.push(window.server.channels.onUpdated((data: any) => {
      const raw = data.channel;
      if (!raw) return;
      // Normalize projectId from legacy fields (same as hydration)
      const channel: Channel = { ...raw, projectId: raw.projectId ?? raw.tankId ?? raw.categoryId ?? null };
      set((state) => {
        const channels = new Map(state.channels);
        channels.set(channel.id, channel);
        // Also update this channel in any channelAgents lists that reference it
        // (e.g. agent renamed → update its entry in chat channels' agent membership)
        const channelAgents = new Map(state.channelAgents);
        let agentsChanged = false;
        for (const [chId, agentList] of channelAgents) {
          const idx = agentList.findIndex(a => a.id === channel.id);
          if (idx !== -1) {
            const updated = [...agentList];
            updated[idx] = channel;
            channelAgents.set(chId, updated);
            agentsChanged = true;
          }
        }
        return agentsChanged ? { channels, channelAgents } : { channels };
      });
    }));

    unsubs.push(window.server.channels.onDeleted((data: any) => {
      const channelId = data.channelId as string;
      if (!channelId) return;
      set((state) => {
        const channels = new Map(state.channels);
        channels.delete(channelId);
        const chatMessages = new Map(state.chatMessages);
        chatMessages.delete(channelId);
        const agentConversations = new Map(state.agentConversations);
        agentConversations.delete(channelId);
        // Remove this channel from all channelAgents lists (agent removed from chat channels)
        const channelAgents = new Map(state.channelAgents);
        channelAgents.delete(channelId);
        for (const [chId, agentList] of channelAgents) {
          const filtered = agentList.filter(a => a.id !== channelId);
          if (filtered.length !== agentList.length) {
            channelAgents.set(chId, filtered);
          }
        }
        const selectedChannelId = state.selectedChannelId === channelId
          ? (channels.size > 0 ? channels.keys().next().value ?? null : null)
          : state.selectedChannelId;
        return { channels, chatMessages, agentConversations, channelAgents, selectedChannelId };
      });
    }));

    // ---- Channel agent membership events ----
    unsubs.push(window.server.channels.onAgentAdded((data: any) => {
      // One frame may carry a whole link set: a new agent linked into every
      // chat channel, or a new chat channel linked to every agent. Older
      // servers send one {channelId, agentChannel} per link; both are handled.
      const channelIds: string[] = Array.isArray(data?.channelIds) ? data.channelIds : data?.channelId ? [data.channelId] : [];
      const agentIds: string[] = Array.isArray(data?.agentChannelIds) ? data.agentChannelIds : data?.agentChannel?.id ? [data.agentChannel.id] : [];
      if (!channelIds.length || !agentIds.length) return;
      set((state) => {
        const channelAgents = new Map(state.channelAgents);
        let changed = false;
        for (const channelId of channelIds) {
          // Membership is only tracked for channels whose list has been loaded;
          // an unloaded channel fetches the full list when it is opened.
          const existing = channelAgents.get(channelId);
          if (!existing && !data?.agentChannel) continue;
          const additions = agentIds
            .filter((id) => !(existing ?? []).some((a) => a.id === id))
            .map((id) => (data?.agentChannel?.id === id ? data.agentChannel : state.channels.get(id)))
            .filter((c): c is Channel => !!c);
          if (!additions.length) continue;
          channelAgents.set(channelId, [...(existing ?? []), ...additions]);
          changed = true;
        }
        return changed ? { channelAgents } : state;
      });
    }));

    unsubs.push(window.server.channels.onAgentRemoved((data: any) => {
      const { channelId, agentChannelId } = data;
      if (!channelId || !agentChannelId) return;
      set((state) => {
        const channelAgents = new Map(state.channelAgents);
        const existing = channelAgents.get(channelId) || [];
        channelAgents.set(channelId, existing.filter(a => a.id !== agentChannelId));
        return { channelAgents };
      });
    }));

    // ---- Legacy chat channel events (backward compat with deployed servers) ----
    unsubs.push(window.server.chat.onChannelCreated((data: any) => {
      const ch = data?.channel;
      if (!ch) return;
      const channel: Channel = {
        id: ch.id, serverId: ch.serverId, name: ch.name,
        type: ch.type ?? 'chat',
        projectId: ch.projectId ?? ch.tankId ?? ch.categoryId ?? null,
        description: ch.description ?? null,
        enabledFeatures: ch.enabledFeatures ?? ['chat'],
        previewUrl: ch.previewUrl ?? null,
        isPrivate: ch.isPrivate ?? false,
        categoryId: ch.categoryId ?? null,
        sortOrder: ch.sortOrder ?? 0,
        createdBy: ch.createdBy ?? null,
        createdByName: ch.createdByName ?? null,
        createdAt: ch.createdAt, updatedAt: ch.updatedAt ?? ch.createdAt,
        agentConfig: ch.agentConfig ?? null,
        agentRuntime: ch.agentRuntime ?? null,
        todoConfig: ch.todoConfig ?? null,
        assistantAgentId: ch.assistantAgentId ?? null,
      };
      set((state) => {
        const channels = new Map(state.channels);
        if (channels.has(channel.id)) return state;
        channels.set(channel.id, channel);
        return { channels };
      });
      // If this is an agent channel, also add to agentStore so sidebar shows agent icon
      if (channel.enabledFeatures?.includes('agent')) {
        channelToAgentStore(channel);
      }
    }));

    unsubs.push(window.server.chat.onChannelUpdated((data: any) => {
      const ch = data?.channel;
      if (!ch) return;
      set((state) => {
        const channels = new Map(state.channels);
        const existing = channels.get(ch.id);
        if (existing) {
          channels.set(ch.id, { ...existing, ...ch, enabledFeatures: ch.enabledFeatures ?? existing.enabledFeatures });
        }
        return { channels };
      });

      // Sync agentStore when an agent channel's config changes (e.g. character sprite)
      const features: string[] = ch.enabledFeatures ?? [];
      if (features.includes('agent') && ch.agentConfig) {
        useAgentStore.setState((state) => {
          const agent = state.agents.get(ch.id);
          if (!agent) return state;
          const character = ch.agentConfig?.character ?? null;
          const name = ch.name ?? agent.name;
          if (agent.character === character && agent.name === name) return state;
          const agents = new Map(state.agents);
          agents.set(ch.id, { ...agent, character, name });
          return { agents };
        });
      }
    }));

    unsubs.push(window.server.chat.onChannelDeleted((data: any) => {
      const channelId = data?.channelId;
      if (!channelId) return;
      set((state) => {
        const channels = new Map(state.channels);
        if (!channels.has(channelId)) return state;
        channels.delete(channelId);
        const chatMessages = new Map(state.chatMessages);
        chatMessages.delete(channelId);
        const agentConversations = new Map(state.agentConversations);
        agentConversations.delete(channelId);
        const selectedChannelId = state.selectedChannelId === channelId
          ? (channels.size > 0 ? channels.keys().next().value ?? null : null)
          : state.selectedChannelId;
        return { channels, chatMessages, agentConversations, selectedChannelId };
      });
    }));

    // ---- Chat messages (multi-user) ----
    unsubs.push(window.server.chat.onMessage((data: any) => {
      const { channelId, message } = data as { channelId: string; message: ChatChannelMessage };
      set((state) => {
        const existing = state.chatMessages.get(channelId) || [];
        if (existing.some(m => m.id === message.id)) return state;
        const updated = new Map(state.chatMessages);
        updated.set(channelId, [...existing, message]);
        // Track the new message in serverCounts for accurate unread tracking
        const unread = useUnreadStore.getState();
        unread.incrementServerCount(channelId);
        // On screen — as the channel layer's selection or in the open chat
        // dock — means read: advance the cursor so the badge never ticks for
        // a room the viewer is looking at.
        if (channelId === state.selectedChannelId || isChatChannelInView(channelId)) {
          // Re-read after increment to get the updated server count
          unread.markAsRead(channelId, useUnreadStore.getState().serverCounts.get(channelId) ?? 0);
        }
        return { chatMessages: updated };
      });
    }));

    unsubs.push(window.server.chat.onHistory((data: any) => {
      const { channelId, messages: newMessages, hasMore } = data as {
        channelId: string; messages: ChatChannelMessage[]; hasMore: boolean;
      };
      set((state) => {
        const existing = state.chatMessages.get(channelId) || [];
        const reversed = [...newMessages].reverse();
        const existingIds = new Set(existing.map(m => m.id));
        const filtered = reversed.filter(m => !existingIds.has(m.id));
        const updated = new Map(state.chatMessages);
        const allMessages = [...filtered, ...existing];
        updated.set(channelId, allMessages);
        const updatedLoading = new Map(state.loadingHistory);
        updatedLoading.set(channelId, false);
        const updatedHasMore = new Map(state.hasMoreHistory);
        updatedHasMore.set(channelId, hasMore);
        // Keep lastSeen in sync for the active channel so refresh doesn't show stale unreads
        if (channelId === state.selectedChannelId || isChatChannelInView(channelId)) {
          const unread = useUnreadStore.getState();
          unread.markAsRead(channelId, unread.serverCounts.get(channelId) ?? 0);
        }
        return { chatMessages: updated, loadingHistory: updatedLoading, hasMoreHistory: updatedHasMore };
      });
    }));

    // ---- Chat message edit/delete ----
    unsubs.push(window.server.chat.onMessageUpdated((data: any) => {
      const message = data?.message as ChatChannelMessage;
      if (!message) return;
      set((state) => {
        const existing = state.chatMessages.get(message.channelId);
        if (!existing) return state;
        const idx = existing.findIndex(m => m.id === message.id);
        if (idx === -1) return state;
        const updated = new Map(state.chatMessages);
        const msgs = [...existing];
        msgs[idx] = message;
        updated.set(message.channelId, msgs);
        return { chatMessages: updated };
      });
    }));

    unsubs.push(window.server.chat.onMessageDeleted((data: any) => {
      const message = data?.message as ChatChannelMessage;
      if (!message) return;
      set((state) => {
        const existing = state.chatMessages.get(message.channelId);
        if (!existing) return state;
        const idx = existing.findIndex(m => m.id === message.id);
        if (idx === -1) return state;
        const updated = new Map(state.chatMessages);
        const msgs = [...existing];
        msgs[idx] = message;
        updated.set(message.channelId, msgs);
        return { chatMessages: updated };
      });
    }));

    // ---- Agent typing indicators ----
    if (window.server.channels.onAgentTyping) {
      unsubs.push(window.server.channels.onAgentTyping((data: any) => {
        const { channelId, agentChannelId, agentName } = data;
        if (!channelId || !agentChannelId) return;
        set((state) => {
          const typingAgents = new Map(state.typingAgents);
          const agents = new Map(typingAgents.get(channelId) || []);
          agents.set(agentChannelId, agentName || 'Agent');
          typingAgents.set(channelId, agents);
          return { typingAgents };
        });
        // Auto-clear typing after 10s
        setTimeout(() => {
          set((state) => {
            const typingAgents = new Map(state.typingAgents);
            const agents = new Map(typingAgents.get(channelId) || []);
            agents.delete(agentChannelId);
            typingAgents.set(channelId, agents);
            return { typingAgents };
          });
        }, 10000);
      }));
    }

    // Clear typing indicator when agent message arrives
    unsubs.push(window.server.chat.onMessage((data: any) => {
      const { channelId, message } = data as { channelId: string; message: ChatChannelMessage };
      if (message?.agentChannelId) {
        set((state) => {
          const typingAgents = new Map(state.typingAgents);
          const agents = new Map(typingAgents.get(channelId) || []);
          agents.delete(message.agentChannelId!);
          if (agents.size === 0) typingAgents.delete(channelId);
          else typingAgents.set(channelId, agents);
          return { typingAgents };
        });
      }
    }));

    // ---- Agent events (streaming, tools, etc.) ----
    // These reuse the existing agent WS events (which use agentId = channelId)
    // Callback signatures must match serverApi.ts definitions exactly.
    if (window.server.agents.onStreamStart) {
      unsubs.push(window.server.agents.onStreamStart((agentId: string) => {
        set((state) => {
          const streaming = new Set(state.streamingChannels);
          streaming.add(agentId);
          return { streamingChannels: streaming };
        });
      }));
    }

    if (window.server.agents.onStreamEnd) {
      unsubs.push(window.server.agents.onStreamEnd((agentId: string) => {
        set((state) => {
          const streaming = new Set(state.streamingChannels);
          streaming.delete(agentId);
          return { streamingChannels: streaming };
        });
      }));
    }

    if (window.server.agents.onToolStart) {
      unsubs.push(window.server.agents.onToolStart((data: any) => {
        const agentId = data.agentId;
        const tool = data.tool;
        set((state) => {
          const tools = new Map(state.executingTools);
          const existing = tools.get(agentId) || [];
          tools.set(agentId, [...existing, { name: tool.name, input: tool.input, startedAt: platform().timing.now() }]);
          return { executingTools: tools };
        });
      }));
    }

    if (window.server.agents.onToolEnd) {
      unsubs.push(window.server.agents.onToolEnd((data: any) => {
        const agentId = data.agentId;
        const toolName = data.tool?.name;
        set((state) => {
          const tools = new Map(state.executingTools);
          const existing = tools.get(agentId) || [];
          const idx = existing.findIndex(t => t.name === toolName);
          if (idx !== -1) {
            const updated = [...existing];
            updated.splice(idx, 1);
            tools.set(agentId, updated);
          }
          return { executingTools: tools };
        });
      }));
    }

    if (window.server.agents.onThinking) {
      unsubs.push(window.server.agents.onThinking((data: { agentId: string; text?: string }) => {
        if (!data.text) return;
        set((state) => {
          const thinking = new Map(state.thinkingContent);
          thinking.set(data.agentId, data.text!);
          return { thinkingContent: thinking };
        });
      }));
    }

    // Also listen for agent:updated events to keep runtime state in sync
    if (window.server.agents.onUpdated) {
      unsubs.push(window.server.agents.onUpdated((agent: any) => {
        if (!agent?.id) return;
        set((state) => {
          const channel = state.channels.get(agent.id);
          if (!channel) return state;
          const updated: Channel = {
            ...channel,
            // Sync channel-level fields from agent
            ...(agent.name !== undefined && { name: agent.name }),
            agentRuntime: {
              channelId: agent.id,
              status: agent.status,
              statusSummary: agent.statusSummary,
              objective: agent.objective,
              result: agent.result,
              error: agent.error,
              currentNode: agent.currentNode,
              currentNodeType: agent.currentNodeType,
              activeModality: agent.activeModality,
              executionType: agent.executionType,
              capabilities: agent.capabilities,
              lastSeen: agent.lastSeen,
              openclawPort: agent.openclawPort,
              openclawPid: agent.openclawPid,
              nextCheckAt: agent.nextCheckAt,
            },
          };
          const channels = new Map(state.channels);
          channels.set(agent.id, updated);
          return { channels };
        });
      }));
    }

    // Agent messages (1:1 chat)
    unsubs.push(window.server.agents.onMessage((data: { agentId: string; message: any }) => {
      const { agentId, message } = data;
      set((state) => {
        const existing = state.agentConversations.get(agentId) || [];
        if (existing.some(m => m.id === message.id)) return state;
        const updated = new Map(state.agentConversations);
        updated.set(agentId, [...existing, message]);
        return { agentConversations: updated };
      });
    }));

    return () => {
      unsubs.forEach(fn => fn());
      listenersInitialized = false;
    };
  },

  clearAll: () => {
    // Tear down existing listeners so stale messages don't repopulate the store
    if (listenersInitialized) {
      channelUnsubscribers.forEach(fn => fn());
      channelUnsubscribers = [];
      listenersInitialized = false;
    }
    set({
      channels: new Map(),
      selectedChannelId: null,
      previousChannelId: null,
      agentConversations: new Map(),
      chatMessages: new Map(),
      loadingHistory: new Map(),
      hasMoreHistory: new Map(),
      channelAgents: new Map(),
      typingAgents: new Map(),
      executingTools: new Map(),
      streamingChannels: new Set(),
      thinkingContent: new Map(),
      executionHistory: {},
    });
  },
}));

// ============================================================================
// Selector Hooks
// ============================================================================

export const useChannels = () =>
  useChannelStore((state) => Array.from(state.channels.values()));

export const useSelectedChannelId = () =>
  useChannelStore((state) => state.selectedChannelId);

export const usePreviousChannelId = () =>
  useChannelStore((state) => state.previousChannelId);

export const useSelectedChannel = () =>
  useChannelStore((state) =>
    state.selectedChannelId ? state.channels.get(state.selectedChannelId) : undefined
  );

export const useChannel = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.channels.get(channelId) : undefined);

export const useAgentConversation = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.agentConversations.get(channelId) || [] : []);

export const useChatMessages = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.chatMessages.get(channelId) || [] : []);

export const useChannelExecutingTools = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.executingTools.get(channelId) || [] : []);

export const useIsChannelStreaming = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.streamingChannels.has(channelId) : false);

export const useHasMoreHistory = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.hasMoreHistory.get(channelId) !== false : false);

export const useIsLoadingHistory = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.loadingHistory.get(channelId) === true : false);

export const useTypingAgents = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.typingAgents.get(channelId) || new Map<string, string>() : new Map<string, string>());

export const useChannelAgents = (channelId: string | null) =>
  useChannelStore((state) => channelId ? state.channelAgents.get(channelId) || [] : []);

/** Check if a channel has the chat feature (handles both 'chat' singular). */
function isChatChannel(ch: Channel): boolean {
  return ch.enabledFeatures.includes('chat');
}

/**
 * Channel `type`s that are internal machinery and are never navigable sidebar
 * entries: per-job workflow channels (`wf-job_*`) and per-agent editor threads
 * (`__editor:*`, stored with the runtime-only `agent-edit` type that the
 * `AppChannelType` enum does not include).
 */
const INTERNAL_CHANNEL_TYPES = new Set<string>(['workflow', 'agent-edit']);

/**
 * Is this channel a navigable "place" in a navigation sidebar — as opposed to
 * an agent, internal machinery, or a session-backing thread?
 *
 * A channel is excluded when it is:
 *   - an **agent** (`enabledFeatures` includes `'agent'`) — agents are surfaced
 *     from the agent store / Dashboard, never as channel rows. This is the same
 *     test the server uses to enumerate agents (`listAgentChannels`).
 *   - **internal machinery** — a `workflow` or `agent-edit` channel.
 *   - a **session-backing** chat channel — the chat thread behind a job, which
 *     appears under its job rather than as a standalone channel. Pass the set
 *     of `job.channelId`s to enable this check.
 *
 * Mirrors (and unifies) the filtering the web sidebar performs inline so every
 * surface agrees on what counts as a channel.
 */
export function isNavigableChannel(
  ch: { id: string; type: string; enabledFeatures?: readonly string[] | null },
  sessionChannelIds?: ReadonlySet<string>,
): boolean {
  if (INTERNAL_CHANNEL_TYPES.has(ch.type)) return false;
  if (ch.enabledFeatures?.includes('agent')) return false;
  if (ch.type === 'chat' && sessionChannelIds?.has(ch.id)) return false;
  return true;
}

/**
 * Pure selector: the navigable channels belonging to a project, sorted.
 *
 * Matches by `projectId` (preferred) or `categoryId` (backward compat), then
 * applies {@link isNavigableChannel} so agents, internal machinery
 * (`workflow` / `agent-edit` editor threads like `__editor:*`), and
 * session-backing chat threads never render as standalone project pills.
 * Extracted from the hook so it is unit-testable without React.
 */
export function selectNavigableChannelsForProject(
  channels: Iterable<Channel>,
  projectId: string | null,
  sessionChannelIds: ReadonlySet<string>,
): Channel[] {
  if (!projectId) return [];
  const result: Channel[] = [];
  for (const ch of channels) {
    if (ch.projectId !== projectId && ch.categoryId !== projectId) continue;
    if (!isNavigableChannel(ch, sessionChannelIds)) continue;
    result.push(ch);
  }
  return result.sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * Does this channel back one of the channel-backed WORKSPACE tabs?
 *
 * Moved here from TabContent.tsx, which carried it with the note "Kept in sync
 * so a channel maps to the same view everywhere" — this is now that one
 * definition, shared by the view router and the channel pane. It must stay the
 * only copy: a second one drifting is exactly how the pane would start listing
 * a project's Todo/App/files channels twice.
 */
export function channelMatchesTab(ch: Channel, tab: 'todo' | 'preview' | 'files'): boolean {
  if (tab === 'todo') {
    return ch.type === 'todo' || (ch.type === 'chat' && ch.name === 'todo');
  }
  if (tab === 'files') {
    return ch.type === 'files' || (ch.type === 'chat' && ch.name === 'files');
  }
  // preview → browser/preview channels
  return (
    ch.type === 'browser' ||
    ch.name === 'browser' ||
    ch.enabledFeatures?.includes('preview') === true ||
    !!ch.previewUrl
  );
}

/** True when a WORKSPACE row already renders this channel's content. */
export function backsWorkspaceTab(ch: Channel): boolean {
  return channelMatchesTab(ch, 'todo')
    || channelMatchesTab(ch, 'preview')
    || channelMatchesTab(ch, 'files');
}

/**
 * The project's CHAT rows: navigable channels that no workspace row already
 * renders. {@link selectNavigableChannelsForProject} alone is not enough —
 * DEFAULT_PROJECT_CHANNELS seeds a todo, a browser ("App") and a files channel
 * next to `#general` in every project and none of them is excluded by
 * {@link isNavigableChannel}.
 */
export function selectChatChannelsForProject(
  channels: Iterable<Channel>,
  projectId: string | null,
  sessionChannelIds: ReadonlySet<string>,
): Channel[] {
  return selectNavigableChannelsForProject(channels, projectId, sessionChannelIds)
    .filter((ch) => !backsWorkspaceTab(ch));
}

/** Channels that belong to a project. Matches projectId (preferred) or categoryId (backward compat).
 *  Excludes agents, internal machinery, and session-backing channels (see
 *  {@link selectNavigableChannelsForProject}). */
/**
 * The set of channel ids that back a job session, recomputed only when it
 * actually changes. Shared by the two project-channel hooks below so the
 * Set-building loop is written once — and, because zustand's `shallow`
 * understands Sets, so that a job-store write that does not change the set
 * stops re-rendering every consumer.
 */
const useSessionChannelIds = (): ReadonlySet<string> =>
  useJobStore(
    useShallow((s) => {
      const ids = new Set<string>();
      for (const job of s.jobs.values()) {
        if (job.channelId) ids.add(job.channelId);
      }
      return ids;
    }),
  );

export const useChannelsByProject = (projectId: string | null) => {
  const sessionChannelIds = useSessionChannelIds();
  // See the note on useChatChannelsByProject — same fresh-array problem.
  return useChannelStore(
    useShallow((state) =>
      selectNavigableChannelsForProject(state.channels.values(), projectId, sessionChannelIds),
    ),
  );
};

/** Reactive form of {@link selectChatChannelsForProject}: a project's chat rows. */
export const useChatChannelsByProject = (projectId: string | null): Channel[] => {
  const sessionChannelIds = useSessionChannelIds();
  // `useShallow` is load-bearing here, not decoration: the selector builds a
  // NEW array on every call, so with the default Object.is equality this hook
  // re-renders its consumer on every channelStore write — including every
  // incoming chat message. The channel pane is mounted for the whole session,
  // so that is the difference between re-rendering the sidebar on each keypress
  // in a busy channel and re-rendering it only when the channel LIST changes.
  return useChannelStore(
    useShallow((state) =>
      selectChatChannelsForProject(state.channels.values(), projectId, sessionChannelIds),
    ),
  );
};

/**
 * The chat rows of SEVERAL projects at once, grouped by project id — what the
 * channel pane needs now that it lists every project as a category.
 *
 * Built from ONE flat, shallow-stable selection rather than N per-project
 * hooks: the flat array's identity survives unrelated store writes (an
 * incoming message re-renders nothing here), and the grouping memo only
 * reruns when that array or the project list changes. A Map of arrays could
 * not be made shallow-stable directly — `useShallow` compares the Map's
 * values by identity, and those would be fresh arrays every time.
 *
 * Each group is exactly what `selectChatChannelsForProject` yields for that
 * project (same filter, same `sortOrder` order), so a single-project consumer
 * and this one can never disagree. Projects with no chat rows get an empty
 * array, never a missing key, so callers do not branch on `undefined`.
 */
export const useChatChannelsForProjects = (
  projectIds: readonly string[],
): ReadonlyMap<string, Channel[]> => {
  const sessionChannelIds = useSessionChannelIds();
  const ids = useMemo(() => new Set(projectIds), [projectIds]);
  const flat = useChannelStore(
    useShallow((state) => {
      const result: Channel[] = [];
      for (const ch of state.channels.values()) {
        const owner = ids.has(ch.projectId as string) ? ch.projectId : ids.has(ch.categoryId as string) ? ch.categoryId : null;
        if (!owner) continue;
        if (!isNavigableChannel(ch, sessionChannelIds)) continue;
        if (backsWorkspaceTab(ch)) continue;
        result.push(ch);
      }
      return result.sort((a, b) => a.sortOrder - b.sortOrder);
    }),
  );
  return useMemo(() => {
    const grouped = new Map<string, Channel[]>();
    for (const id of projectIds) grouped.set(id, []);
    for (const ch of flat) {
      const owner = ids.has(ch.projectId as string) ? (ch.projectId as string) : (ch.categoryId as string);
      grouped.get(owner)!.push(ch);
    }
    return grouped;
  }, [flat, projectIds, ids]);
};

/**
 * The SERVER's chat rooms: navigable chat channels that belong to no project
 * — the agent chats started from the server's own Agent Chat (under the
 * Dashboard), plus any legacy uncategorised room. Sorted like a project's.
 */
export const useServerChatRooms = (): Channel[] => {
  const sessionChannelIds = useSessionChannelIds();
  return useChannelStore(
    useShallow((state) => {
      const result: Channel[] = [];
      for (const ch of state.channels.values()) {
        if (ch.type !== 'chat') continue;
        const proj = ch.projectId || ch.categoryId;
        if (proj && !(typeof proj === 'string' && proj.startsWith('cat_'))) continue;
        if (!isNavigableChannel(ch, sessionChannelIds)) continue;
        result.push(ch);
      }
      return result.sort((a, b) => a.sortOrder - b.sortOrder);
    }),
  );
};

/** Channels not assigned to any project (no projectId/categoryId, or legacy cat_ prefix). */
export const useUncategorizedChannels = () =>
  useChannelStore((state) => {
    const result: Channel[] = [];
    for (const ch of state.channels.values()) {
      if (!isChatChannel(ch)) continue;
      const proj = ch.projectId || ch.categoryId;
      if (!proj || (typeof proj === 'string' && proj.startsWith('cat_'))) {
        result.push(ch);
      }
    }
    return result.sort((a, b) => a.sortOrder - b.sortOrder);
  });

/** All chat channels regardless of project association. */
export const useAllChatChannels = () =>
  useChannelStore((state) => {
    const result: Channel[] = [];
    for (const ch of state.channels.values()) {
      if (!isChatChannel(ch)) continue;
      result.push(ch);
    }
    return result.sort((a, b) => a.sortOrder - b.sortOrder);
  });

/** Channels of a specific type within a project. */
export const useChannelsByType = (projectId: string | null, type: import('@runhq/server-protocol').AppChannelType) =>
  useChannelStore((state) => {
    if (!projectId) return [];
    const result: Channel[] = [];
    for (const ch of state.channels.values()) {
      const chProject = ch.projectId || ch.categoryId;
      if (chProject === projectId && (ch as any).type === type) {
        result.push(ch);
      }
    }
    return result.sort((a, b) => a.sortOrder - b.sortOrder);
  });
