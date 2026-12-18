/**
 * Agent Store - Syncs agents from server
 *
 * No local persistence - all state comes from the server.
 */

import { create } from 'zustand';
import type { Agent, CreateAgentInput, UpdateAgentInput } from '@runhq/server-protocol';
import { useConnectionStore } from './connectionStore';
import { platform } from '../platform';
// Note: platform() must NOT be called at module top level — it throws if
// configurePlatform() hasn't run yet. Call it inside function bodies only.

// Module-level flag to prevent setting up listeners multiple times
let listenersInitialized = false;

// Store unsubscribe functions for cleanup
let agentUnsubscribers: Array<() => void> = [];

// ---------------------------------------------------------------------------
// Streaming write coalescer
// ---------------------------------------------------------------------------
// The high-frequency server stream handlers (onMessage / onResponse /
// onThinking / onTool* / onServerTool / onStateError) each used to call set()
// on its own WebSocket tick. Since WS messages arrive in separate macrotasks,
// React rendered ONCE PER TOKEN — profiled as ~2s of pure reconciler churn
// (renderRootSync 88% of trace) on job creation, when the design loop streams
// its first response.
//
// `makeBatchedSet` keeps each handler's reducer EXACTLY as-is but queues it
// and applies every queued reducer, in arrival order, inside a SINGLE set()
// per animation frame. Folding the reducers over an accumulating working
// state is behaviourally identical to calling set() N times sequentially
// (same final state, same ordering, same optimistic/dedup logic) — only the
// render count collapses (N renders → ~1 per frame). A setTimeout backstop
// drains the queue in background tabs where rAF is paused.
// Reducers are stored type-erased (the queue is shared across all handlers);
// each is folded back over the live state in arrival order at flush time.
let pendingReducers: Array<(state: unknown) => unknown> = [];
let flushFrame: { cancel: () => void } | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

// Generic over the store's real `set` so `bset` keeps zustand's exact
// signature — the existing handler reducers stay fully typed (their `state`
// is still inferred as AgentState, not widened).
function makeBatchedSet<S extends (...args: never[]) => void>(
  set: S,
): S & { flushNow: () => void } {
  const rawSet = set as unknown as (updater: (state: unknown) => unknown) => void;
  const flush = (): void => {
    if (flushFrame !== null) flushFrame.cancel();
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushFrame = null;
    flushTimer = null;
    if (pendingReducers.length === 0) return;
    const queue = pendingReducers;
    pendingReducers = [];
    rawSet((state: unknown) => {
      let working = state;
      for (const reducer of queue) {
        const partial = reducer(working);
        if (partial) working = { ...(working as object), ...(partial as object) };
      }
      return working;
    });
  };
  const schedule = (): void => {
    if (flushFrame !== null || flushTimer !== null) return;
    // platform().timing.scheduleFrame is the cross-platform requestAnimationFrame
    // (web uses rAF; native adapters can map to whatever frame primitive they have).
    // The setTimeout backstop drains the queue in background tabs where rAF is
    // paused — kept identical to the pre-extraction behavior.
    flushFrame = platform().timing.scheduleFrame(flush);
    flushTimer = setTimeout(flush, 50);
  };
  const batchedSet = ((reducer: (state: unknown) => unknown): void => {
    pendingReducers.push(reducer);
    schedule();
  }) as unknown as S & { flushNow: () => void };
  batchedSet.flushNow = flush;
  return batchedSet;
}

// Track agents whose sortOrder/categoryId were recently set by drag reorder.
// WS agent:updated events arriving during this window should preserve local values
// to prevent the optimistic drag reorder from being reverted.
const reorderProtectedAgents = new Map<string, { sortOrder: number; categoryId: string | null; expiresAt: number }>();

export function protectAgentReorder(agentId: string, sortOrder: number, categoryId: string | null) {
  reorderProtectedAgents.set(agentId, { sortOrder, categoryId, expiresAt: platform().timing.now() + 3000 });
}

function applyReorderProtection(agent: Agent): Agent {
  const protection = reorderProtectedAgents.get(agent.id);
  if (protection && platform().timing.now() < protection.expiresAt) {
    return { ...agent, sortOrder: protection.sortOrder, categoryId: protection.categoryId };
  }
  if (protection) {
    reorderProtectedAgents.delete(agent.id);
  }
  return agent;
}

// Chat message type for conversation display
export interface AgentChatMessage {
  /**
   * Persisted message id, when known. Populated for server-sourced messages
   * (live `agent:message` push and `loadConversation` history). Used as the
   * stable identity for in-place updates (`agent:message_updated`, e.g. an
   * operator tool-activity line transitioning running → result) and for
   * de-duplication on history merge. Optimistic/local rows omit it.
   */
  id?: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt?: string;
  /**
   * Per-conversation monotonic sequence number, populated for messages
   * created on or after control-room M3. Sort order: when seq is defined,
   * use it; legacy rows without seq fall back to createdAt.
   */
  seq?: number;
  /**
   * Free-form metadata round-tripped from the server. The chat-as-log
   * surface (M3) stores the workflow-event blob here under the
   * `workflowEvent` key.
   */
  metadata?: Record<string, unknown>;
  toolName?: string;
  toolProvider?: 'anthropic' | 'runhq';
  isThinking?: boolean;
  choiceRequest?: {
    question?: string;
    options: string[];
    context?: string;
    allowCustom?: boolean;
  };
  /**
   * Structured multi-question wizard payload. Present when the agent called
   * `ask_user` with a `questions[]` array. The chat renders these as a
   * one-at-a-time wizard with Back / Next / Submit. After submit, the user's
   * answers are posted as a single user message and this field is consumed.
   */
  questionsBatch?: {
    batchId: string;
    questions: Array<{
      id: string;
      text: string;
      options?: string[];
      multiSelect?: boolean;
    }>;
  };
  workerProposalRequest?: {
    context?: string;
    workers: Array<{
      name: string;
      jobTitle: string;
      description: string;
      instructions: string;
    }>;
  };
  usageLimitInfo?: {
    code?: 'INSUFFICIENT_CREDITS' | 'PAYMENT_PAST_DUE' | 'NO_SUBSCRIPTION' | 'PLATFORM_CREDITS_EXHAUSTED';
    balanceCents?: number;
    plan?: string;
    hasPaymentMethod?: boolean;
    /** ISO-8601 timestamp when the current billing period ends (credits reset) */
    periodEnd?: string;
    graceEndsAt?: string | null;
    /** What fixes it: the card's button. */
    fix?: 'add_credit' | 'update_card' | 'add_card' | 'raise_limit' | 'wait_for_refill' | null;
    // Legacy/compat fields
    currentUsage?: number;
    limit?: number;
    upgradeOptions?: string[];
  };
  costCents?: number;
  inputTokens?: number;
  outputTokens?: number;
  collaborationResult?: {
    coworkerName: string;
    coworkerJobTitle: string;
    coworkerMessage: string;
    coworkerResponse: string;
    tookOver?: boolean;
    addedToTodo?: boolean;
  };
  // Sender info for multiplayer - identifies who sent the message (required for proper attribution)
  senderId: string;
  senderName: string;
  /**
   * Client-only marker for messages inserted before the server confirms them.
   * Used to reconcile an own-message websocket echo without deduping older
   * persisted messages that happen to have the same text.
   */
  optimistic?: boolean;
  // Tool call details — populated on tool:start and tool:end
  toolInput?: Record<string, unknown>;
  toolResult?: {
    success: boolean;
    output?: string;
    error?: string;
    exitCode?: number;
    summary?: string;
    completed?: boolean;
  };
  // Transient blob URL for optimistic image display (not persisted)
  imageUrl?: string;
}

// Executing tool type
export interface ExecutingTool {
  toolId: string;
  toolName: string;
}

// Execution step for debug tracking
export interface ExecutionStep {
  id?: string;
  timestamp: number;
  nodeType: string;
  nodeLabel?: string;
  thought?: string;
  action?: unknown;
  executeResult?: {
    success?: boolean;
    modality?: string;
    action?: string;
    params?: unknown;
    error?: string;
  };
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number;
    costCents: number;
  };
  error?: string;
  output?: Record<string, unknown>;
  fullPrompt?: string;
}

interface AgentState {
  // State
  agents: Map<string, Agent>;
  selectedAgentId: string | null;
  isLoading: boolean;
  conversations: Map<string, AgentChatMessage[]>;
  loadingConversations: Set<string>; // Track which agents' conversations are being loaded
  executingTools: Map<string, ExecutingTool[]>;
  /** @deprecated Unused — server never sends stream:start/stream:end. Use agent.status === 'working' instead. */
  streamingAgents: Set<string>;
  executionHistory: Record<string, ExecutionStep[]>; // Debug execution history keyed by agentId
  thinkingContent: Map<string, string>; // Current thinking text per agent (streaming)

  // Actions
  hydrateAgents: (agents: Agent[]) => void;
  fetchAgents: (filters?: { serverId?: string; status?: string; groupId?: string }) => Promise<void>;
  fetchAgentsByProject: (serverId: string) => Promise<void>;
  createAgent: (data: CreateAgentInput) => Promise<string | null>;
  setSelectedAgent: (agentId: string | null) => void;
  setSelectedAgentId: (agentId: string | null) => void; // Alias
  updateAgent: (agentId: string, updates: UpdateAgentInput) => Promise<void>;
  deleteAgent: (agentId: string) => Promise<void>;

  // Lifecycle operations
  startAgent: (agentId: string, prompt?: string) => Promise<void>;
  stopAgent: (agentId: string) => Promise<void>;
  reinitializeAgent: (agentId: string) => Promise<void>;
  pauseAgent: (agentId: string) => Promise<void>;
  resumeAgent: (agentId: string) => Promise<void>;

  // Conversation operations
  loadConversation: (agentId: string) => Promise<void>;
  addMessage: (agentId: string, role: 'user' | 'assistant', content: string, senderInfo: { senderId: string; senderName: string }, metadata?: Omit<Partial<AgentChatMessage>, 'role' | 'content' | 'senderId' | 'senderName'>) => void;
  addOptimisticUserMessage: (agentId: string, content: string, imageUrl?: string, senderInfo?: { senderId: string; senderName: string }) => void;

  // Clear all state (called on disconnect)
  clearAll: () => void;

  // Execution history operations
  clearExecutionHistory: (key: string) => void;
  addExecutionStep: (key: string, step: ExecutionStep) => void;

  setupAgentListeners: () => () => void;

  // Computed selectors
  getSelectedAgent: () => Agent | null;
  getAgent: (agentId: string) => Agent | undefined;
  getAgentList: () => Agent[];
  getAgentsByGroup: (groupId: string | null) => Agent[];
  isAgentStreaming: (agentId: string) => boolean;
  getThinkingContent: (agentId: string) => string | undefined;
  isConversationLoading: (agentId: string) => boolean;
}

// DEBUG: Raw event counters to trace duplicates (remove after debugging)
const rawEventCounts: Record<string, number> = {};
let setupListenersCallCount = 0;
function logRawEvent(eventType: string, agentId: string, preview: string) {
  const key = `${eventType}:${agentId}`;
  rawEventCounts[key] = (rawEventCounts[key] || 0) + 1;
  console.log(`[RAW EVENT #${rawEventCounts[key]}] ${eventType} | agent=${agentId} | ${preview}`);
}

const OPTIMISTIC_USER_MESSAGE_RECONCILE_WINDOW_MS = 2 * 60 * 1000;

function parseTimestampMs(value?: string): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function normalizedName(value?: string): string | null {
  const trimmed = value?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

function isLikelyServerEchoOfOptimisticUserMessage(
  localMessage: AgentChatMessage,
  serverMessage: AgentChatMessage,
): boolean {
  if (localMessage.role !== 'user' || serverMessage.role !== 'user') return false;
  if (localMessage.content !== serverMessage.content) return false;

  const isOptimistic = localMessage.optimistic === true || localMessage.senderId === 'local';
  if (!isOptimistic) return false;

  const localAt = parseTimestampMs(localMessage.createdAt);
  const serverAt = parseTimestampMs(serverMessage.createdAt);
  if (
    localAt !== null &&
    serverAt !== null &&
    Math.abs(serverAt - localAt) > OPTIMISTIC_USER_MESSAGE_RECONCILE_WINDOW_MS
  ) {
    return false;
  }

  if (localMessage.senderId === 'local') return true;
  if (serverMessage.senderId && localMessage.senderId === serverMessage.senderId) return true;

  const localName = normalizedName(localMessage.senderName);
  const serverName = normalizedName(serverMessage.senderName);
  return !!localName && localName === serverName;
}

export function findOptimisticUserMessageEchoIndex(
  existingMessages: AgentChatMessage[],
  serverMessage: AgentChatMessage,
): number {
  return existingMessages.findIndex((message) =>
    isLikelyServerEchoOfOptimisticUserMessage(message, serverMessage),
  );
}

/**
 * Merge the freshly-fetched server messages with whatever optimistic /
 * live-streamed rows are already in the local store, then order the result
 * for rendering.
 *
 * Ordering rule: `createdAt` ascending, with `seq` as a tiebreaker (and
 * seq-having rows winning over seq-less rows at the same timestamp because
 * the server-persisted copy is authoritative). This is a deliberate change
 * from the previous "seq IS NULL DESC, seq, createdAt" rule that mirrored
 * the server SQL — that rule confused TWO categories of seq-less rows:
 *
 *   1. Legacy pre-M3 rows persisted before the monotonic-seq feature
 *      shipped — they predate every sequenced row and were correctly
 *      sorted to the front.
 *   2. LIVE-streamed ephemeral rows (e.g. `agent:tool-start` chips from
 *      the design loop's `run_workflow` / `route` tools — `AgentRun` emits
 *      them on the global bus but never persists them) — they are the
 *      NEWEST rows in the array yet share the "no seq" shape with legacy.
 *
 * The old comparator dumped category 2 to the FRONT of the merged array
 * alongside category 1, so right after a `loadConversation` re-fire (e.g.
 * a `ToolAgentChat` remount while a workflow run was streaming) the
 * tool-call chips jumped above the user message that had triggered them.
 * Refreshing the page wiped the live rows and the chat re-rendered in
 * persisted order — masking the bug.
 *
 * Sorting by `createdAt` instead naturally separates the two: legacy rows
 * have an OLDER timestamp than any sequenced row (seq was introduced at a
 * single point in time), so they still sort first; streamed rows have a
 * NEWER timestamp than every server row and sort to the back where they
 * belong.
 */
export function mergeAndOrderAgentMessages(
  serverMessages: AgentChatMessage[],
  existingMessages: AgentChatMessage[],
): AgentChatMessage[] {
  // Identity: prefer the persisted id (stable, unambiguous) and fall back to
  // role + content + toolName for id-less rows. The fallback alone collapses
  // distinct operator tool lines that share empty content + the same toolName
  // (e.g. two `graph_inspect` calls in one turn), so the id check keeps each
  // live row that the server has now confirmed under its own id.
  const serverIds = new Set(
    serverMessages.map(m => m.id).filter((id): id is string => !!id),
  );
  const serverContentSet = new Set(
    serverMessages.map(m => `${m.role}:${m.content}:${m.toolName || ''}`),
  );
  const optimisticMessages = existingMessages.filter(localMsg => {
    if (localMsg.id && serverIds.has(localMsg.id)) return false;
    return !serverContentSet.has(`${localMsg.role}:${localMsg.content}:${localMsg.toolName || ''}`);
  });

  const merged = [...serverMessages, ...optimisticMessages];
  merged.sort((a, b) => {
    const at = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const bt = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (at !== bt) return at - bt;
    // Sub-millisecond bursts collide on `createdAt`. Use `seq` to preserve
    // server insertion order, and treat seq-having rows as canonical (they
    // sort before seq-less rows at the same instant).
    if (a.seq != null && b.seq != null) return a.seq - b.seq;
    if (a.seq != null) return -1;
    if (b.seq != null) return 1;
    return 0;
  });
  return merged;
}

export const useAgentStore = create<AgentState>()((set, get) => ({
  // Initial state
  agents: new Map(),
  selectedAgentId: null,
  isLoading: false,
  conversations: new Map(),
  loadingConversations: new Set(),
  executingTools: new Map(),
  streamingAgents: new Set(),
  executionHistory: {},
  thinkingContent: new Map(),

  // Hydrate agents from pre-fetched data (no HTTP call)
  hydrateAgents: (agents: Agent[]) => {
    console.log('[AgentStore] hydrateAgents called with', agents.length, 'agents');
    const agentMap = new Map<string, Agent>();
    for (const agent of agents) {
      agentMap.set(agent.id, agent);
    }
    set({ agents: agentMap, isLoading: false });
  },

  // Fetch all agents from server
  fetchAgents: async (filters) => {
    console.log('[AgentStore] fetchAgents called with filters:', filters);
    set({ isLoading: true });
    try {
      const agents = await window.server.agents.list(filters);
      console.log('[AgentStore] Fetched', agents.length, 'agents');
      const agentMap = new Map<string, Agent>();
      for (const agent of agents) {
        agentMap.set(agent.id, agent);
      }
      set({ agents: agentMap, isLoading: false });
    } catch (error) {
      console.error('[AgentStore] Failed to fetch agents:', error);
      set({ isLoading: false });
    }
  },

  // Create agent on server
  createAgent: async (data) => {
    try {
      const agent = await window.server.agents.create(data);
      if (agent) {
        set((state) => {
          const agents = new Map(state.agents);
          agents.set(agent.id, agent);
          return { agents, selectedAgentId: agent.id };
        });
        return agent.id;
      }
      return null;
    } catch (error) {
      console.error('[AgentStore] Failed to create agent:', error);
      // Re-throw so caller can display error message to user
      throw error;
    }
  },

  setSelectedAgent: (agentId) => {
    set({ selectedAgentId: agentId });
    // Persist selection (storage so it survives tab/browser close).
    // sessionStorage semantics are web-only — mobile/desktop adapters share a
    // single key prefix, accepting that selection persists across "sessions"
    // on those platforms. Fire-and-forget mirrors the pre-extraction try/catch.
    if (agentId) {
      const sid = useConnectionStore.getState().serverId;
      const key = sid ? `runhq:last-channel:${sid}` : 'runhq_sidebar_selection';
      const value = JSON.stringify({ type: 'agent', id: agentId });
      void platform().storage.set(key, value).catch(() => {});
      void platform().storage.set('runhq_sidebar_selection', value).catch(() => {});
    }
  },

  setSelectedAgentId: (agentId) => {
    set({ selectedAgentId: agentId });
  },

  // Fetch agents for a specific server
  fetchAgentsByProject: async (serverId) => {
    set({ isLoading: true });
    try {
      const agents = await window.server.agents.list({ serverId });
      set((state) => {
        const agentMap = new Map(state.agents);
        // Clear existing agents for this server
        for (const [id, agent] of agentMap) {
          if (agent.serverId === serverId) {
            agentMap.delete(id);
          }
        }
        // Add fetched agents
        for (const agent of agents) {
          agentMap.set(agent.id, agent);
        }
        return { agents: agentMap, isLoading: false };
      });
    } catch (error) {
      console.error('[AgentStore] Failed to fetch agents by server:', error);
      set({ isLoading: false });
    }
  },

  // Update agent on server
  updateAgent: async (agentId, updates) => {
    try {
      const agent = await window.server.agents.update(agentId, updates);
      if (agent) {
        const protected_ = applyReorderProtection(agent);
        set((state) => {
          const agents = new Map(state.agents);
          agents.set(protected_.id, protected_);
          return { agents };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to update agent:', error);
    }
  },

  // Delete agent on server
  deleteAgent: async (agentId) => {
    try {
      const success = await window.server.agents.delete(agentId);
      if (success) {
        set((state) => {
          const agents = new Map(state.agents);
          agents.delete(agentId);
          return {
            agents,
            selectedAgentId: state.selectedAgentId === agentId ? null : state.selectedAgentId,
          };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to delete agent:', error);
    }
  },

  // Lifecycle operations
  startAgent: async (agentId, prompt) => {
    try {
      const agent = await window.server.agents.start(agentId, prompt);
      if (agent) {
        set((state) => {
          const agents = new Map(state.agents);
          agents.set(agent.id, agent);
          return { agents };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to start agent:', error);
    }
  },

  stopAgent: async (agentId) => {
    try {
      // Immediately clear executing tools state for responsive UI
      set((state) => {
        const executingTools = new Map(state.executingTools);
        executingTools.delete(agentId);
        return { executingTools };
      });

      const agent = await window.server.agents.stop(agentId);
      if (agent) {
        set((state) => {
          const agents = new Map(state.agents);
          agents.set(agent.id, agent);
          return { agents };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to stop agent:', error);
    }
  },

  reinitializeAgent: async (agentId) => {
    try {
      // Immediately clear executing tools and conversation for responsive UI
      set((state) => {
        const executingTools = new Map(state.executingTools);
        executingTools.delete(agentId);
        const conversations = new Map(state.conversations);
        conversations.set(agentId, []);
        return { executingTools, conversations };
      });

      const agent = await window.server.agents.reinitialize(agentId);
      if (agent) {
        set((state) => {
          const agents = new Map(state.agents);
          agents.set(agent.id, agent);
          return { agents };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to reinitialize agent:', error);
    }
  },

  pauseAgent: async (agentId) => {
    try {
      const agent = await window.server.agents.pause(agentId);
      if (agent) {
        set((state) => {
          const agents = new Map(state.agents);
          agents.set(agent.id, agent);
          return { agents };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to pause agent:', error);
    }
  },

  resumeAgent: async (agentId) => {
    try {
      const agent = await window.server.agents.resume(agentId);
      if (agent) {
        set((state) => {
          const agents = new Map(state.agents);
          agents.set(agent.id, agent);
          return { agents };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to resume agent:', error);
    }
  },

  // Load conversation for an agent
  loadConversation: async (agentId) => {
    console.log('[AgentStore] loadConversation called for:', agentId);

    // Set loading state
    set((state) => {
      const loadingConversations = new Set(state.loadingConversations);
      loadingConversations.add(agentId);
      return { loadingConversations };
    });

    try {
      const messages = await window.server?.agents?.getConversation?.(agentId);
      console.log('[AgentStore] loadConversation received:', messages?.length, 'messages');
      if (messages && Array.isArray(messages)) {
        set((state) => {
          const conversations = new Map(state.conversations);
          const loadingConversations = new Set(state.loadingConversations);
          const existingMessages = conversations.get(agentId) || [];

          // Convert API messages to AgentChatMessage format
          // Get agent info for fallback sender identification
          const agent = state.agents.get(agentId);
          const serverMessages: AgentChatMessage[] = messages.map((msg: { id?: string; role: string; content: string; createdAt: string; seq?: number; senderId?: string; senderName?: string; metadata?: Record<string, unknown> }) => {
            // Sender info can come from top level or metadata
            const senderId = msg.senderId || (msg.metadata?.senderId as string | undefined);
            const senderName = msg.senderName || (msg.metadata?.senderName as string | undefined);
            // For messages without sender info (legacy data), use role-based defaults
            const defaultSenderId = msg.role === 'user' ? 'unknown-user' : agentId;
            const defaultSenderName = msg.role === 'user' ? 'User' : (agent?.name || 'Agent');
            console.log('[AgentStore] Message loaded:', { role: msg.role, senderId, senderName, metadata: msg.metadata });
            return {
              id: msg.id,
              role: (msg.role === 'user' ? 'user' : msg.role === 'system' ? 'system' : 'assistant'),
              content: msg.content,
              createdAt: msg.createdAt,
              seq: msg.seq,
              metadata: msg.metadata,
              senderId: senderId || defaultSenderId,
              senderName: senderName || defaultSenderName,
              ...(msg.metadata as Omit<AgentChatMessage, 'role' | 'content' | 'senderId' | 'senderName' | 'createdAt' | 'seq' | 'metadata'>),
            };
          });

          const merged = mergeAndOrderAgentMessages(serverMessages, existingMessages);
          conversations.set(agentId, merged);
          loadingConversations.delete(agentId);

          console.log('[AgentStore] loadConversation set', serverMessages.length, 'server +', (merged.length - serverMessages.length), 'optimistic messages for agent', agentId);
          return { conversations, loadingConversations };
        });
      } else {
        console.log('[AgentStore] loadConversation: no messages or invalid response');
        // Clear loading state even if no messages
        set((state) => {
          const loadingConversations = new Set(state.loadingConversations);
          loadingConversations.delete(agentId);
          return { loadingConversations };
        });
      }
    } catch (error) {
      console.error('[AgentStore] Failed to load conversation:', error);
      // Clear loading state on error
      set((state) => {
        const loadingConversations = new Set(state.loadingConversations);
        loadingConversations.delete(agentId);
        return { loadingConversations };
      });
    }
  },

  // Add a message to an agent's conversation (persisted to server)
  addMessage: (agentId, role, content, senderInfo, metadata) => {
    const createdAt = new Date().toISOString();

    // NOTE: No dedup needed - server excludes sender from user message broadcasts
    // Update local state immediately
    set((state) => {
      const conversations = new Map(state.conversations);
      const existing = conversations.get(agentId) || [];
      conversations.set(agentId, [
        ...existing,
        {
          role,
          content,
          createdAt,
          senderId: senderInfo.senderId,
          senderName: senderInfo.senderName,
          ...metadata,
        },
      ]);
      return { conversations };
    });

    // Persist to server (fire and forget)
    const persistMetadata = { ...metadata, senderId: senderInfo.senderId, senderName: senderInfo.senderName };
    window.server?.agents?.addMessage?.(agentId, role, content, persistMetadata).catch((err: unknown) => {
      console.error('[AgentStore] Failed to persist message:', err);
    });
  },

  // Add an optimistic user message (shows immediately)
  // NOTE: This only updates local state - actual persistence happens via the agent's
  // start/resume/queue which stores the message with authenticated sender info
  // Server excludes sender from user message broadcasts, so no dedup needed
  addOptimisticUserMessage: (agentId, content, imageUrl?, senderInfo?) => {
    const createdAt = new Date().toISOString();

    // Update local state immediately (optimistic update)
    // Server won't echo back to sender so this is the only copy
    set((state) => {
      const conversations = new Map(state.conversations);
      const existing = conversations.get(agentId) || [];
      conversations.set(agentId, [
        ...existing,
        {
          role: 'user',
          content,
          createdAt,
          senderId: senderInfo?.senderId || 'local',
          senderName: senderInfo?.senderName || 'You',
          optimistic: true,
          ...(imageUrl ? { imageUrl } : {}),
        },
      ]);
      return { conversations };
    });
  },

  // Clear all state (called on disconnect / server switch)
  clearAll: () => {
    console.log('[AgentStore] Clearing all agents and conversations');
    // Tear down existing listeners so stale messages don't repopulate the store
    if (listenersInitialized) {
      agentUnsubscribers.forEach(unsub => unsub());
      agentUnsubscribers = [];
      listenersInitialized = false;
    }
    set({
      agents: new Map(),
      selectedAgentId: null,
      conversations: new Map(),
      loadingConversations: new Set(),
      executingTools: new Map(),
          streamingAgents: new Set(),
      executionHistory: {},
      thinkingContent: new Map(),
      isLoading: false,
    });
  },

  // Clear execution history for a specific key
  clearExecutionHistory: (key) => {
    set((state) => {
      const executionHistory = { ...state.executionHistory };
      delete executionHistory[key];
      return { executionHistory };
    });
  },

  // Add an execution step
  addExecutionStep: (key, step) => {
    set((state) => {
      const executionHistory = { ...state.executionHistory };
      const existing = executionHistory[key] || [];
      executionHistory[key] = [...existing, step];
      return { executionHistory };
    });
  },

  setupAgentListeners: () => {
    setupListenersCallCount++;
    console.log(`[SETUP LISTENERS] Call #${setupListenersCallCount}, listenersInitialized=${listenersInitialized}`);

    // Prevent setting up listeners multiple times
    if (listenersInitialized) {
      console.log(`[SETUP LISTENERS] SKIPPED - already initialized`);
      return () => {};
    }
    listenersInitialized = true;
    console.log(`[SETUP LISTENERS] PROCEEDING with setup`);

    // Coalesced setter for the high-frequency stream handlers below. Identical
    // semantics to `set`, but batches one render per frame instead of one per
    // streamed token. See makeBatchedSet.
    const bset = makeBatchedSet(set);

    // Clean up any existing listeners first
    agentUnsubscribers.forEach(unsub => unsub());
    agentUnsubscribers = [];

    // Real-time agent updates from server
    agentUnsubscribers.push(window.server.agents.onCreated((agent) => {
      console.log('[AgentStore] Agent created:', agent.id);
      set((state) => {
        const agents = new Map(state.agents);
        agents.set(agent.id, agent);
        return { agents };
      });
    }));

    agentUnsubscribers.push(window.server.agents.onUpdated((agent) => {
      console.log('[AgentStore] Agent updated:', agent.id);
      const protected_ = applyReorderProtection(agent);
      set((state) => {
        const agents = new Map(state.agents);
        agents.set(protected_.id, protected_);
        return { agents };
      });
    }));

    agentUnsubscribers.push(window.server.agents.onDeleted((agentId) => {
      console.log('[AgentStore] Agent deleted:', agentId);
      set((state) => {
        const agents = new Map(state.agents);
        agents.delete(agentId);
        return {
          agents,
          selectedAgentId: state.selectedAgentId === agentId ? null : state.selectedAgentId,
        };
      });
    }));

    // Listen for agent messages (chat responses)
    if (window.server.agents.onMessage) {
      agentUnsubscribers.push(window.server.agents.onMessage((data) => {
        const role: 'user' | 'assistant' | 'system' =
          data.message.role === 'user' ? 'user' :
          data.message.role === 'system' ? 'system' :
          'assistant';
        const content = data.message.content || '';
        logRawEvent('onMessage', data.agentId, `${role}: ${content.substring(0, 50)}`);

        console.log('[AgentStore] Agent message:', data.agentId, data.message);
        bset((state) => {
          const conversations = new Map(state.conversations);
          const existing = conversations.get(data.agentId) || [];

          // Sender defaults mirror loadConversation so live-pushed operator
          // system/assistant messages (which carry no sender metadata) are
          // attributed to the agent rather than rendering blank.
          const agent = state.agents.get(data.agentId);
          const metadata = (data.message as { metadata?: Record<string, unknown> }).metadata;
          const senderId =
            data.message.senderId ||
            (metadata?.senderId as string | undefined) ||
            (role === 'user' ? 'unknown-user' : data.agentId);
          const senderName =
            data.message.senderName ||
            (metadata?.senderName as string | undefined) ||
            (role === 'user' ? 'User' : agent?.name || 'Agent');

          const serverMessage: AgentChatMessage = {
            id: (data.message as { id?: string }).id,
            role,
            content,
            createdAt: data.message.createdAt || new Date().toISOString(),
            seq: (data.message as { seq?: number }).seq,
            metadata,
            toolName: data.message.toolName,
            choiceRequest: data.message.choiceRequest,
            questionsBatch: (data.message as { questionsBatch?: AgentChatMessage['questionsBatch'] }).questionsBatch,
            workerProposalRequest: data.message.workerProposalRequest,
            usageLimitInfo: data.message.usageLimitInfo,
            costCents: data.message.costCents,
            collaborationResult: data.message.collaborationResult,
            senderId,
            senderName,
            // Surface metadata-carried fields (toolName / toolInput /
            // toolResult / operatorTool / operator* cards) at the top level
            // so live-pushed operator messages render via the same paths as
            // reloaded history. Spread last, exactly as loadConversation does.
            ...(metadata as Partial<AgentChatMessage> | undefined),
          };

          // Optimistic update reconciliation: if this is a user message echoed
          // back from the server, replace the optimistic copy instead of
          // appending a duplicate. Optimistic rows may have senderId='local' or
          // the authenticated user id, depending on whether auth state had
          // loaded before send.
          if (role === 'user') {
            const optimisticIdx = findOptimisticUserMessageEchoIndex(existing, serverMessage);
            if (optimisticIdx !== -1) {
              console.log('[AgentStore] Replacing optimistic message with server version for:', data.agentId);
              const updated = [...existing];
              updated[optimisticIdx] = serverMessage;
              conversations.set(data.agentId, updated);
              return { conversations };
            }
          }

          conversations.set(data.agentId, [...existing, serverMessage]);
          return { conversations };
        });
      }));
    }

    // In-place update of an already-posted message (operator tool-activity
    // line running → result, etc.). Located by stable id and re-spread so
    // the renderer picks up the new toolResult / operatorTool.status. Posted
    // and updated over the same socket in order, so the insert always
    // precedes its update; if the row isn't present yet we drop the patch
    // (a later loadConversation reconciles from the persisted, merged row).
    if (window.server.agents.onMessageUpdated) {
      agentUnsubscribers.push(window.server.agents.onMessageUpdated((data: { agentId: string; message: any }) => {
        const messageId = (data.message as { id?: string })?.id;
        if (!messageId) return;
        logRawEvent('onMessageUpdated', data.agentId, messageId);
        const metadata = (data.message as { metadata?: Record<string, unknown> }).metadata;
        bset((state) => {
          const existing = state.conversations.get(data.agentId);
          if (!existing) return {} as Partial<AgentState>;
          const idx = existing.findIndex((m) => m.id === messageId);
          if (idx === -1) return {} as Partial<AgentState>;
          const conversations = new Map(state.conversations);
          const updated = [...existing];
          const prev = updated[idx];
          updated[idx] = {
            ...prev,
            content: (data.message as { content?: string }).content ?? prev.content,
            metadata,
            ...(metadata as Partial<AgentChatMessage> | undefined),
          };
          conversations.set(data.agentId, updated);
          return { conversations };
        });
      }));
    }

    // Listen for Claude response events (final assistant messages)
    if (window.server.agents.onResponse) {
      agentUnsubscribers.push(window.server.agents.onResponse((data: { agentId: string; text?: string; costCents?: number; inputTokens?: number; outputTokens?: number }) => {
        const content = data.text || '';
        logRawEvent('onResponse', data.agentId, content.substring(0, 60));

        // NOTE: No dedup here - server should not send duplicates.
        // If duplicates appear, fix at the source (server), not here.

        console.log('[AgentStore] Claude response:', data.agentId, content.substring(0, 100), 'cost:', data.costCents, 'tokens:', data.inputTokens, '/', data.outputTokens);
        // Get agent info for sender identification
        const agent = get().agents.get(data.agentId);
        bset((state) => {
          const conversations = new Map(state.conversations);
          const existing = conversations.get(data.agentId) || [];
          conversations.set(data.agentId, [
            ...existing,
            {
              role: 'assistant',
              content,
              createdAt: new Date().toISOString(),
              // Assistant messages are from the agent
              senderId: data.agentId,
              senderName: agent?.name || 'Agent',
              costCents: data.costCents,
              inputTokens: data.inputTokens,
              outputTokens: data.outputTokens,
            },
          ]);
          return { conversations };
        });
      }));
    }

    // Listen for tool start/end events (for showing tool execution in UI)
    if (window.server.agents.onToolStart) {
      agentUnsubscribers.push(window.server.agents.onToolStart((data: any) => {
        logRawEvent('onToolStart', data.agentId, data.tool.name);

        // NOTE: No dedup here - server should not send duplicates.
        // If duplicates appear, fix at the source (server), not here.

        console.log('[AgentStore] Tool started:', data.agentId, data.tool.name);
        const createdAt = new Date().toISOString();

        bset((state) => {
          const executingTools = new Map(state.executingTools);
          const existing = executingTools.get(data.agentId) || [];
          executingTools.set(data.agentId, [
            ...existing,
            { toolId: `${data.tool.name}-${platform().timing.now()}`, toolName: data.tool.name },
          ]);

          // Add tool message to show in chat flow
          const conversations = new Map(state.conversations);
          const existingConv = conversations.get(data.agentId) || [];
          // Get agent info for sender identification
          const agent = state.agents.get(data.agentId);
          conversations.set(data.agentId, [
            ...existingConv,
            {
              role: 'assistant' as const,
              content: '',
              createdAt,
              toolName: data.tool.name,
              toolProvider: 'runhq',
              toolInput: data.tool.input,
              senderId: data.agentId,
              senderName: agent?.name || 'Agent',
            },
          ]);

          return { executingTools, conversations };
        });
        // Note: Tool messages are persisted server-side in ToolLoopRunner
      }));
    }

    if (window.server.agents.onToolEnd) {
      agentUnsubscribers.push(window.server.agents.onToolEnd((data: any) => {
        console.log('[AgentStore] Tool ended:', data.agentId, data.tool.name, data.result?.success);
        bset((state) => {
          const executingTools = new Map(state.executingTools);
          const existing = executingTools.get(data.agentId) || [];
          // Remove the FIRST tool with this name that ended (in case of parallel execution of same tool)
          // This ensures we only remove one instance, not all instances of the same tool
          const toolIndex = existing.findIndex(t => t.toolName === data.tool.name);
          if (toolIndex !== -1) {
            const updated = [...existing];
            updated.splice(toolIndex, 1);
            executingTools.set(data.agentId, updated);
          }

          // Update the matching tool message with the result
          const conversations = new Map(state.conversations);
          const conv = conversations.get(data.agentId);
          if (conv && data.result) {
            // Find the last tool message with this name that doesn't already have a result
            let msgIdx = -1;
            for (let i = conv.length - 1; i >= 0; i--) {
              if (conv[i].toolName === data.tool.name && !conv[i].toolResult) {
                msgIdx = i;
                break;
              }
            }
            if (msgIdx !== -1) {
              const updatedConv = [...conv];
              updatedConv[msgIdx] = {
                ...updatedConv[msgIdx],
                toolResult: {
                  success: data.result.success,
                  output: data.result.output,
                  error: data.result.error,
                  exitCode: data.result.exitCode,
                  summary: data.result.summary,
                  completed: data.result.completed,
                },
              };
              conversations.set(data.agentId, updatedConv);
            }
          }

          return { executingTools, conversations };
        });
      }));
    }

    // Listen for server-side tool events (Claude's built-in tools like web_search)
    if (window.server.agents.onServerTool) {
      agentUnsubscribers.push(window.server.agents.onServerTool((data: { agentId: string; toolName: string }) => {
        console.log('[AgentStore] Server tool used:', data.agentId, data.toolName);
        bset((state) => {
          // Add a message to show the tool badge in chat
          const conversations = new Map(state.conversations);
          const existingConv = conversations.get(data.agentId) || [];
          const toolDisplayName = data.toolName.replace(/_/g, ' ');
          // Get agent info for sender identification
          const agent = state.agents.get(data.agentId);
          conversations.set(data.agentId, [
            ...existingConv,
            {
              role: 'assistant' as const,
              content: `Used ${toolDisplayName}`,
              createdAt: new Date().toISOString(),
              toolName: data.toolName,
              toolProvider: 'anthropic',
              senderId: data.agentId,
              senderName: agent?.name || 'Agent',
            },
          ]);
          return { conversations };
        });
      }));
    }

    // Listen for state events
    if (window.server.agents.onStateError) {
      agentUnsubscribers.push(window.server.agents.onStateError((data: { agentId: string; error: string }) => {
        console.log('[AgentStore] State error:', data.agentId, data.error);
        bset((state) => {
          const conversations = new Map(state.conversations);
          const existing = conversations.get(data.agentId) || [];
          const agent = state.agents.get(data.agentId);

          conversations.set(data.agentId, [
            ...existing,
            {
              role: 'assistant',
              content: `Error: ${data.error}`,
              createdAt: new Date().toISOString(),
              senderId: data.agentId,
              senderName: agent?.name || 'Agent',
            },
          ]);
          return { conversations };
        });
      }));
    }

    // Listen for structured credit/usage-limit events. These carry balance, plan,
    // and period-end so the chat bubble can explain exactly what's wrong and when
    // credits refill, instead of a generic "add more credits" string.
    if (window.server.agents.onStateUsageLimit) {
      agentUnsubscribers.push(window.server.agents.onStateUsageLimit((data: {
        agentId: string;
        code: 'INSUFFICIENT_CREDITS' | 'PAYMENT_PAST_DUE' | 'NO_SUBSCRIPTION' | 'PLATFORM_CREDITS_EXHAUSTED';
        message: string;
        balanceCents: number;
        plan: string;
        hasPaymentMethod: boolean;
        periodEnd: string;
        graceEndsAt?: string | null;
        fix?: 'add_credit' | 'update_card' | 'add_card' | 'raise_limit' | 'wait_for_refill' | null;
      }) => {
        console.log('[AgentStore] Usage limit:', data.agentId, data);
        set((state) => {
          const conversations = new Map(state.conversations);
          const existing = conversations.get(data.agentId) || [];
          const agent = state.agents.get(data.agentId);

          conversations.set(data.agentId, [
            ...existing,
            {
              role: 'assistant',
              content: data.message,
              createdAt: new Date().toISOString(),
              senderId: data.agentId,
              senderName: agent?.name || 'Agent',
              usageLimitInfo: {
                code: data.code,
                balanceCents: data.balanceCents,
                plan: data.plan,
                hasPaymentMethod: data.hasPaymentMethod,
                periodEnd: data.periodEnd,
                graceEndsAt: data.graceEndsAt ?? null,
                fix: data.fix ?? null,
              },
            },
          ]);
          return { conversations };
        });
      }));
    }

    // Listen for streaming events (for consistent loading indicators)
    if (window.server.agents.onStreamStart) {
      agentUnsubscribers.push(window.server.agents.onStreamStart((agentId) => {
        console.log('[AgentStore] Stream started:', agentId);
        set((state) => {
          const streamingAgents = new Set(state.streamingAgents);
          const thinkingContent = new Map(state.thinkingContent);
          streamingAgents.add(agentId);
          thinkingContent.delete(agentId); // Clear previous thinking content on new stream
          return { streamingAgents, thinkingContent };
        });
      }));
    }

    if (window.server.agents.onStreamEnd) {
      agentUnsubscribers.push(window.server.agents.onStreamEnd((agentId) => {
        console.log('[AgentStore] Stream ended:', agentId);
        set((state) => {
          const streamingAgents = new Set(state.streamingAgents);
          const thinkingContent = new Map(state.thinkingContent);
          streamingAgents.delete(agentId);
          thinkingContent.delete(agentId); // Clear thinking content when stream ends
          return { streamingAgents, thinkingContent };
        });
      }));
    }

    // Listen for Claude thinking events (reasoning before tool calls)
    // Add to conversation as messages so users can see what the agent is planning
    if (window.server.agents.onThinking) {
      agentUnsubscribers.push(window.server.agents.onThinking((data: { agentId: string; text?: string; costCents?: number; inputTokens?: number; outputTokens?: number }) => {
        if (!data.text || data.text.trim().length === 0) return;

        const content = data.text || '';
        logRawEvent('onThinking', data.agentId, content.substring(0, 60));

        // NOTE: No dedup here - server should not send duplicates.
        // If duplicates appear, fix at the source (server), not here.

        const agent = get().agents.get(data.agentId);
        bset((state) => {
          const conversations = new Map(state.conversations);
          const existing = conversations.get(data.agentId) || [];

          console.log('[AgentStore] Claude thinking:', data.agentId, content.substring(0, 50), 'cost:', data.costCents, 'tokens:', data.inputTokens, '/', data.outputTokens);
          conversations.set(data.agentId, [
            ...existing,
            {
              role: 'assistant',
              content,
              createdAt: new Date().toISOString(),
              isThinking: true,
              senderId: data.agentId,
              senderName: agent?.name || 'Agent',
              costCents: data.costCents,
              inputTokens: data.inputTokens,
              outputTokens: data.outputTokens,
            },
          ]);

          // Also store in thinkingContent for any other uses
          const thinkingContent = new Map(state.thinkingContent);
          thinkingContent.set(data.agentId, content);

          return { conversations, thinkingContent };
        });
      }));
    }

    return () => {
      // Drain any buffered stream writes before tearing down so a burst that
      // arrived in the last frame isn't lost on unsubscribe.
      bset.flushNow();
      agentUnsubscribers.forEach(unsub => unsub());
      agentUnsubscribers = [];
      listenersInitialized = false;
    };
  },

  // Computed selectors
  getSelectedAgent: () => {
    const { agents, selectedAgentId } = get();
    return selectedAgentId ? agents.get(selectedAgentId) || null : null;
  },

  getAgent: (agentId: string) => {
    return get().agents.get(agentId);
  },

  getAgentList: () => {
    return Array.from(get().agents.values());
  },

  getAgentsByGroup: (groupId: string | null) => {
    return Array.from(get().agents.values()).filter(
      (agent) => agent.groupId === groupId
    );
  },

  isAgentStreaming: (agentId: string) => {
    return get().streamingAgents.has(agentId);
  },

  getThinkingContent: (agentId: string) => {
    return get().thinkingContent.get(agentId);
  },

  isConversationLoading: (agentId: string) => {
    return get().loadingConversations.has(agentId);
  },
}));

// Selector hooks for proper React reactivity
export const useAgent = (agentId: string) =>
  useAgentStore((state) => state.agents.get(agentId));

export const useAgentsMap = () =>
  useAgentStore((state) => state.agents);

export const useSelectedAgent = () =>
  useAgentStore((state) =>
    state.selectedAgentId ? state.agents.get(state.selectedAgentId) : undefined
  );

export const useAgentsByGroup = (groupId: string | null) =>
  useAgentStore((state) =>
    Array.from(state.agents.values()).filter((agent) => agent.groupId === groupId)
  );

export const useAgentStreaming = (agentId: string) =>
  useAgentStore((state) => state.streamingAgents.has(agentId));

export const useAgentThinking = (agentId: string) =>
  useAgentStore((state) => state.thinkingContent.get(agentId));

export const useConversationLoading = (agentId: string) =>
  useAgentStore((state) => state.loadingConversations.has(agentId));
