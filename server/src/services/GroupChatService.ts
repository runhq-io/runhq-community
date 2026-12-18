/**
 * Group Chat Service
 *
 * Core orchestration for agent participation in group chat channels.
 * A single Haiku coordinator call per human message dispatches actions
 * (ignore/respond/todo/work) to agents in the channel.
 */

import type { ChannelService } from './ChannelService.js';
import type { FileService } from './FileService.js';
import type { AgentSummaryService } from './AgentSummaryService.js';
import type { Channel, ChatChannelMessage, CoordinatorAssignment, CoordinatorAction, AgentRuntimeState } from '@runhq/server-protocol';
import type { ClaudeCallContext } from '@runhq/server-runtime';
import { NoModelProviderError, type ServerModel } from './modelProvider/ModelProvider.js';

// ============================================================================
// Types
// ============================================================================

interface ActiveConversation {
  agentChannelId: string;
  agentName: string;
  lastSpokeAt: number;
  lastSpokeMessageIndex: number; // how many messages ago
  taskDescription: string | null;
}

interface GroupChatWatcher {
  agentChannelId: string;
  chatChannelId: string;
  initiatedByUserId: string;
  taskDescription: string;
  startedAt: number;
}

interface RespondWatcher {
  agentChannelId: string;
  chatChannelId: string;
  recentMessages: ChatChannelMessage[];
  resolved: boolean;
}

interface DebouncedBatch {
  channelId: string;
  messages: ChatChannelMessage[];
  timer: ReturnType<typeof setTimeout>;
  firstMessageAt: number;
}

export interface GroupChatServiceDeps {
  channelService: ChannelService;
  fileService?: FileService;
  summaryService: AgentSummaryService;
  /** The server's model (`ModelRouter`): the coordinator, a chat reply, the todo match. Null: none of them run. */
  model: ServerModel | null;
  getAuthToken?: () => string | undefined;
  broadcast: (message: any, channel?: string) => void;
  /** Starts an agent's work for the member who asked (`actingUserId`: the runner's JobActGuard decides with it). */
  startAgentWork?: (agentChannelId: string, prompt: string, authToken?: string, actingUserId?: string | null) => Promise<void>;
  resumeAgentWork?: (agentChannelId: string, message: string, authToken?: string, options?: { silent?: boolean; actingUserId?: string | null }) => Promise<void>;
  /**
   * A private browser job's agent (services/privacy/JobPrivacy.ts): never a room's member, never in the coordinator's
   * prompt, never given work from a room. Absent: nothing is private.
   */
  isPrivateAgent?: (agentChannelId: string) => boolean;
  isAgentRunning?: (agentChannelId: string) => boolean;
  hasActiveLoop?: (agentChannelId: string) => boolean;
  /** Check if a user has interact_agent permission for a given agent. */
  canInteractWithAgent?: (userId: string, agentId: string, categoryId?: string | null) => boolean;
}

// ============================================================================
// Constants
// ============================================================================

const DEBOUNCE_MS = 1000;
const CONVERSATION_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
const CONVERSATION_EXPIRY_MESSAGES = 20;

const COORDINATOR_SYSTEM_PROMPT = `You are a group chat coordinator. Given AI agents and a new message, decide what each agent should do. Use the route_messages tool to return your assignments.

Actions:
- "work": Start a new task (tools, browser, terminal). Only for agents with status "idle".
- "command": Send a directive to a working/paused agent (e.g. "choose option 2", "click submit"). Injected into the agent's active session.
- "cancel": Stop an agent's current work. Only for agents with status "working" or "paused".
- "respond": Send a conversational chat reply. ONLY for pure conversation — greetings, status questions, opinions. NEVER use for action requests.
- "todo": Add to the agent's task list for later (lower priority, or no suitable agent available).
- "ignore": Do nothing.

Rules:

1. ACTION DISAMBIGUATION: "respond" only generates chat text — the agent CANNOT execute tools or commands via "respond". If the human asks an agent to DO something (run, build, install, write code), use "work" (idle) or "command" (working/paused). Phrases like "can you run X", "go ahead and X", "do X" are work requests.

2. CONVERSATION CONTINUITY: Route follow-up messages to the agent with an active conversation, unless the human explicitly addresses a different agent or topic.

3. @MENTIONS: If mentioned=true, that agent MUST be assigned "respond", "work", or "command" — never "ignore".

4. LOAD BALANCING & LIMITS: Prefer idle agents for "work". Max one "work" per agent. Use "ignore" only when an agent is clearly irrelevant to the message. When in doubt, have agents respond. At least one agent should engage with every human message.`;

const COORDINATOR_TOOL = {
  name: 'route_messages',
  description: 'Route a human message to the appropriate agents with assigned actions.',
  input_schema: {
    type: 'object' as const,
    required: ['assignments'],
    properties: {
      assignments: {
        type: 'array' as const,
        items: {
          type: 'object' as const,
          required: ['agent', 'action'],
          properties: {
            agent: { type: 'string' as const, description: 'Agent ID or name' },
            action: { type: 'string' as const, enum: ['work', 'command', 'cancel', 'respond', 'todo', 'ignore'] },
            task: { type: 'string' as const, description: 'Task description (required for work/command/todo/cancel)' },
            reason: { type: 'string' as const, description: 'Brief explanation' },
          },
        },
      },
    },
  },
};

// ============================================================================
// Service
// ============================================================================

export class GroupChatService {
  private activeConversations = new Map<string, ActiveConversation[]>();
  private watchers = new Map<string, GroupChatWatcher>();
  private respondWatchers = new Map<string, RespondWatcher>();
  private debounceBatches = new Map<string, DebouncedBatch>();

  constructor(private deps: GroupChatServiceDeps) {}

  /**
   * Main entry point. Called after every human chat message is saved + broadcast.
   * Handles debouncing internally.
   */
  onNewMessage(channelId: string, message: ChatChannelMessage): void {
    // Skip agent-sent and operator-sent messages (loop prevention)
    if (message.agentChannelId) return;
    if (message.userId === 'operator') return;

    // Check for group chat watchers — forward relevant messages
    this.checkWatchers(channelId, message);

    // Debounce: batch messages within short window
    const existing = this.debounceBatches.get(channelId);
    if (existing) {
      existing.messages.push(message);
      // Max-wait cap: always fires 5s after first message
      return;
    }

    const batch: DebouncedBatch = {
      channelId,
      messages: [message],
      firstMessageAt: Date.now(),
      timer: setTimeout(() => {
        this.debounceBatches.delete(channelId);
        this.processBatch(batch).catch(err => {
          console.error('[GroupChatService] processBatch error:', err);
        });
      }, DEBOUNCE_MS),
    };
    this.debounceBatches.set(channelId, batch);
  }

  /**
   * Post an operator message into the chat channel as a real, persistent chat message.
   */
  private postOperatorMessage(channelId: string, content: string): void {
    console.log(`[GroupChatService] [operator] [${channelId}] ${content}`);
  }

  /**
   * Process a debounced batch of messages.
   */
  private async processBatch(batch: DebouncedBatch): Promise<void> {
    const { channelId } = batch;

    // Get agents explicitly added to this channel. A private job's agent is no room's (its status, task, result and
    // memory would reach the coordinator's prompt and the room): links made before that rule are skipped here too.
    let agentChannels = this.deps.channelService.getAgentsInChannel(channelId)
      .filter((a) => !this.deps.isPrivateAgent?.(a.id));

    // If no explicit agents, check if this IS an agent's own channel (direct message to agent)
    if (agentChannels.length === 0) {
      const allAgentChannels = this.deps.channelService.getAllAgentChannels();
      const directAgent = allAgentChannels.find(a => a.id === channelId);
      if (directAgent) {
        agentChannels = [directAgent];
        console.log(`[GroupChatService] Message in agent's own channel: ${directAgent.name}`);
      } else {
        console.log(`[GroupChatService] No agents in channel ${channelId}, skipping`);
        return;
      }
    }

    // Get last 20 messages for context
    const recentMessages = this.deps.channelService.getChatMessages(channelId, { limit: 20 });
    // getChatMessages returns newest-first, reverse for chronological order
    recentMessages.reverse();

    // Direct agent channel: if the message was sent in an agent's own channel,
    // bypass the coordinator and always respond. The coordinator is designed for
    // multi-agent group chat routing and may "ignore" casual messages, but users
    // messaging directly in an agent channel always expect a response.
    const directAgent = agentChannels.find(a => a.id === channelId);
    if (directAgent) {
      // Permission check for direct agent messages
      const senderId = batch.messages[0]?.userId;
      if (senderId && this.deps.canInteractWithAgent && !this.deps.canInteractWithAgent(senderId, directAgent.id, directAgent.categoryId)) {
        console.log(`[GroupChatService] User ${senderId} lacks interact_agent permission for direct agent ${directAgent.name}, ignoring`);
        return;
      }
      console.log(`[GroupChatService] Direct agent channel: ${directAgent.name} — always responding`);
      await this.executeAssignment(
        { agent: directAgent.id, action: 'respond', task: null, reason: null },
        channelId,
        recentMessages,
        batch.messages[0]?.userId,
      );
      return;
    }

    // Build @mention detection
    const lastBatchContent = batch.messages.map(m => m.content).join(' ');
    const mentionedAgents = new Set<string>();
    for (const agent of agentChannels) {
      if (lastBatchContent.toLowerCase().includes(`@${agent.name.toLowerCase()}`)) {
        mentionedAgents.add(agent.id);
      }
    }

    // Skip coordinator entirely if no agents were @mentioned
    if (mentionedAgents.size === 0) {
      console.log(`[GroupChatService] No agents @mentioned in channel ${channelId}, skipping coordinator`);
      return;
    }

    // Permission check: filter out agents the user doesn't have interact_agent permission for
    const senderId = batch.messages[0]?.userId;
    if (senderId && this.deps.canInteractWithAgent) {
      for (const agentId of mentionedAgents) {
        const agent = agentChannels.find(a => a.id === agentId);
        if (!this.deps.canInteractWithAgent(senderId, agentId, agent?.categoryId)) {
          console.log(`[GroupChatService] User ${senderId} lacks interact_agent permission for ${agent?.name || agentId}, removing from mentions`);
          mentionedAgents.delete(agentId);
        }
      }
      if (mentionedAgents.size === 0) {
        console.log(`[GroupChatService] No permitted agents after permission check, skipping coordinator`);
        return;
      }
    }

    // Post: operator is evaluating
    const agentNames = agentChannels.map(a => a.name);
    this.postOperatorMessage(channelId, `evaluating ${agentNames.length} agent${agentNames.length !== 1 ? 's' : ''}: ${agentNames.join(', ')}`);

    // Build coordinator input
    const coordinatorInput = await this.buildCoordinatorInput(
      agentChannels,
      recentMessages,
      mentionedAgents,
      channelId,
    );

    // Call coordinator
    console.log(`[GroupChatService] Coordinator input:`, coordinatorInput);
    const channelName = this.deps.channelService.get(channelId)?.name;
    let assignments = await this.callCoordinator(coordinatorInput, {
      channelId,
      ...(channelName ? { channelLabel: channelName } : {}),
    });

    // Resolve agent names → IDs (Haiku sometimes returns names instead of IDs)
    const nameToId = new Map(agentChannels.map(c => [c.name.toLowerCase(), c.id]));
    const agentIdSet = new Set(agentChannels.map(c => c.id));
    assignments = (assignments || []).map(a => {
      if (!agentIdSet.has(a.agent)) {
        const resolved = nameToId.get(a.agent.toLowerCase());
        if (resolved) {
          console.warn(`[GroupChatService] Resolved agent name "${a.agent}" → ID "${resolved}"`);
          return { ...a, agent: resolved };
        }
        console.warn(`[GroupChatService] Unresolvable agent "${a.agent}" — filtering out`);
        return null;
      }
      return a;
    }).filter((a): a is CoordinatorAssignment => a !== null);

    console.log(`[GroupChatService] Coordinator assignments:`, JSON.stringify(assignments));

    if (!assignments || assignments.length === 0) {
      // Fallback: Haiku sometimes returns empty on short/ambiguous messages.
      // Try active conversation first, then pick a random idle agent.
      const activeConvs = (this.activeConversations.get(channelId) || [])
        .filter(c => Date.now() - c.lastSpokeAt < CONVERSATION_EXPIRY_MS)
        .sort((a, b) => b.lastSpokeAt - a.lastSpokeAt);
      const recentConv = activeConvs[0];

      if (recentConv) {
        console.log(`[GroupChatService] Empty assignments but active conversation with ${recentConv.agentName} — forcing respond`);
        assignments = [{
          agent: recentConv.agentChannelId,
          action: 'respond',
          task: null,
          reason: 'Active conversation fallback — operator returned empty',
        }];
      } else {
        // No active conversation — prefer @mentioned agents, then first idle by sortOrder
        const idleAgents = agentChannels.filter(c => {
          const status = c.agentRuntime?.status || 'idle';
          return status === 'idle';
        });
        const candidates = idleAgents.length > 0 ? idleAgents : agentChannels;

        // Prefer mentioned agents
        const mentionedCandidates = candidates.filter(c => mentionedAgents.has(c.id));
        const sortedCandidates = (mentionedCandidates.length > 0 ? mentionedCandidates : candidates)
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
        const picked = sortedCandidates[0];

        if (picked) {
          console.log(`[GroupChatService] Empty assignments, no active conversation — picking agent ${picked.name} (sortOrder=${picked.sortOrder ?? 0})`);
          assignments = [{
            agent: picked.id,
            action: 'respond',
            task: null,
            reason: 'Deterministic agent fallback — operator returned empty',
          }];
        } else {
          this.postOperatorMessage(channelId, 'no action needed');
          return;
        }
      }
    }

    // Enforce hard rules
    const enforced = this.enforceHardRules(assignments, agentChannels, channelId);
    console.log(`[GroupChatService] After hard rules:`, JSON.stringify(enforced));

    // Build human-readable assignment summary
    const agentMap = new Map(agentChannels.map(c => [c.id, c]));
    const lines = assignments.map(a => {
      const name = agentMap.get(a.agent)?.name || a.agent;
      const parts = [`${name} → ${a.action}`];
      if (a.reason) parts.push(`(${a.reason})`);
      if (a.task && a.action !== 'ignore') parts.push(`task: ${a.task}`);
      return parts.join(' ');
    });
    this.postOperatorMessage(channelId, lines.join('\n'));

    // Update active conversations
    this.updateActiveConversations(channelId, recentMessages);

    // Execute assignments in parallel (enforced list has ignore filtered out)
    await Promise.allSettled(
      enforced.map(a => this.executeAssignment(a, channelId, recentMessages, batch.messages[0]?.userId))
    );
  }

  // =========================================================================
  // Coordinator
  // =========================================================================

  private async buildCoordinatorInput(
    agentChannels: Channel[],
    recentMessages: ChatChannelMessage[],
    mentionedAgents: Set<string>,
    channelId: string,
  ): Promise<string> {
    const agents = [];
    for (const ch of agentChannels) {
      const rt = ch.agentRuntime;
      const summary = this.deps.summaryService.get(ch.id) || `${ch.name} - ${ch.agentConfig?.systemPrompt?.slice(0, 100) || 'General assistant'}`;

      // Read actual TODO content (not just count) so coordinator can make informed decisions
      let todoContent: string | null = null;
      let todoCount = 0;
      if (this.deps.fileService) {
        try {
          todoContent = await this.deps.fileService.readAgentTodo(ch.id);
          if (todoContent) {
            const matches = todoContent.match(/- \[ \]/g);
            todoCount = matches ? matches.length : 0;
          }
        } catch { /* ignore */ }
      }

      // Read context.md first section for coordinator awareness
      let contextSummary: string | null = null;
      if (this.deps.fileService) {
        try {
          const ctx = await this.deps.fileService.readAgentContext(ch.id);
          if (ctx) contextSummary = ctx.slice(0, 1000);
        } catch { /* ignore */ }
      }

      agents.push({
        id: ch.id,
        name: ch.name,
        summary,
        status: rt?.status || 'idle',
        currentTask: rt?.objective || null,
        lastResult: rt?.result || null,
        lastError: rt?.error || null,
        activeModality: rt?.activeModality || null,
        todoCount,
        todos: todoContent?.slice(0, 500) || null,
        memory: contextSummary,
        mentioned: mentionedAgents.has(ch.id),
      });
    }

    // Get active conversations
    const activeConvs = (this.activeConversations.get(channelId) || [])
      .filter(c => {
        const elapsed = Date.now() - c.lastSpokeAt;
        return elapsed < CONVERSATION_EXPIRY_MS;
      })
      .map(c => ({
        agentId: c.agentChannelId,
        agentName: c.agentName,
        lastSpokeMessagesAgo: c.lastSpokeMessageIndex,
        topic: c.taskDescription,
      }));

    // Format messages for coordinator
    const formattedMessages = recentMessages.map(m => {
      const prefix = m.agentChannelId ? `[Agent ${m.userName}]` : `[${m.userName}]`;
      return `${prefix}: ${m.content}`;
    });

    return JSON.stringify({
      agents,
      activeConversations: activeConvs,
      recentMessages: formattedMessages,
    });
  }

  private async callCoordinator(
    input: string,
    context?: ClaudeCallContext,
  ): Promise<CoordinatorAssignment[] | null> {
    if (!this.deps.model) {
      console.warn('[GroupChatService] No AI configured, skipping coordinator');
      return null;
    }

    try {
      const input_ = await this.deps.model.structured({
        role: 'routing',
        caller: 'Group Chat Coordinator',
        system: COORDINATOR_SYSTEM_PROMPT,
        user: input,
        tool: COORDINATOR_TOOL,
        maxTokens: 1024,
        model: 'claude-haiku-4-5-20251001',
        timeoutMs: 10000,
        cacheSystem: true,
        authToken: this.deps.getAuthToken?.(),
        ...(context ? { context } : {}),
      });
      if (!Array.isArray(input_.assignments)) {
        console.warn('[GroupChatService] Coordinator returned no assignments');
        return null;
      }
      console.log(`[GroupChatService] Coordinator response:`, JSON.stringify(input_.assignments).slice(0, 500));
      return input_.assignments as CoordinatorAssignment[];
    } catch {
      // No routing this time (logged by the router).
      return null;
    }
  }

  // =========================================================================
  // Hard Rule Enforcement
  // =========================================================================

  private enforceHardRules(
    assignments: CoordinatorAssignment[],
    agentChannels: Channel[],
    channelId: string,
  ): CoordinatorAssignment[] {
    const agentMap = new Map(agentChannels.map(c => [c.id, c]));

    return assignments.map(a => {
      const agent = agentMap.get(a.agent);
      if (!agent) return { ...a, action: 'ignore' as CoordinatorAction };

      // Status gate: work requires idle; needs_help agents get "command" to resume with new task
      if (a.action === 'work') {
        const rt = agent.agentRuntime;
        const isIdle = rt?.status === 'idle';
        const isRunning = this.deps.isAgentRunning?.(a.agent);
        if (!isIdle || isRunning) {
          if (rt?.status === 'needs_help') {
            console.log(`[GroupChatService] Hard rule: ${agent.name} needs_help, converting work -> command`);
            return { ...a, action: 'command' as CoordinatorAction };
          }
          console.log(`[GroupChatService] Hard rule: ${agent.name} not idle, converting work -> todo`);
          return { ...a, action: 'todo' as CoordinatorAction };
        }
      }

      // Cancel requires working or needs_help
      if (a.action === 'cancel') {
        const rt = agent.agentRuntime;
        const isWorking = rt?.status === 'working' || rt?.status === 'needs_help';
        if (!isWorking) {
          console.log(`[GroupChatService] Hard rule: ${agent.name} not working/needs_help, converting cancel -> ignore`);
          return { ...a, action: 'ignore' as CoordinatorAction };
        }
      }

      return a;
    }).filter(a => a.action !== 'ignore');
  }

  // =========================================================================
  // Assignment Execution
  // =========================================================================

  private async executeAssignment(
    assignment: CoordinatorAssignment,
    channelId: string,
    recentMessages: ChatChannelMessage[],
    initiatedByUserId?: string,
  ): Promise<void> {
    const agent = this.deps.channelService.get(assignment.agent);
    if (!agent) return;
    if (!this.mayAssign(agent, channelId, initiatedByUserId)) {
      console.log(`[GroupChatService] Refused ${assignment.action} for ${agent.name}: ${initiatedByUserId ?? 'no member'} may not interact with it`);
      return;
    }

    switch (assignment.action) {
      case 'respond':
        await this.generateChatResponse(agent, channelId, recentMessages, assignment.task, initiatedByUserId);
        break;
      case 'command': {
        // If the coordinator gave no specific task, this is a conversational
        // follow-up (e.g. "do it", "can u run it") — not a real command.
        // Respond in the group chat instead of injecting into the agent's
        // private session, which produces useless responses like
        // "I don't have visibility into the group chat."
        if (!assignment.task || assignment.task.length < 10) {
          await this.generateChatResponse(agent, channelId, recentMessages, assignment.task, initiatedByUserId);
        } else {
          await this.commandAgent(agent, channelId, assignment.task, initiatedByUserId);
        }
        break;
      }
      case 'todo':
        await this.addToTodo(agent, channelId, assignment.task || 'Unnamed task');
        break;
      case 'work':
        await this.startWork(agent, channelId, assignment.task || 'Work task', initiatedByUserId);
        break;
      case 'cancel':
        if (this.deps.resumeAgentWork) {
          const cancelMsg = assignment.task
            ? `[System] The user has cancelled your current task: ${assignment.task}. Stop what you are doing immediately.`
            : '[System] The user has cancelled your current task. Stop what you are doing immediately.';
          await this.deps.resumeAgentWork(agent.id, cancelMsg, undefined, { actingUserId: initiatedByUserId ?? null });
          console.log(`[GroupChatService] Sent cancel directive to agent ${agent.name}`);
        }
        break;
    }

    // Update active conversation
    const convs = this.activeConversations.get(channelId) || [];
    const existingIdx = convs.findIndex(c => c.agentChannelId === agent.id);
    const conv: ActiveConversation = {
      agentChannelId: agent.id,
      agentName: agent.name,
      lastSpokeAt: Date.now(),
      lastSpokeMessageIndex: 0,
      taskDescription: assignment.task,
    };
    if (existingIdx >= 0) {
      convs[existingIdx] = conv;
    } else {
      convs.push(conv);
    }
    this.activeConversations.set(channelId, convs);
  }

  /**
   * Whether a room's assignment may reach this agent, checked on EVERY assignment (the coordinator's, a fallback's, a
   * direct message's): the member who sent the message must be allowed to interact with it (RoleService, which
   * applies job privacy), and a private job's agent takes nothing from a room, only from its own channel.
   */
  private mayAssign(agent: Channel, channelId: string, initiatedByUserId: string | undefined): boolean {
    if (this.deps.isPrivateAgent?.(agent.id) && agent.id !== channelId) return false;
    if (!this.deps.canInteractWithAgent) return true;
    if (!initiatedByUserId) return !this.deps.isPrivateAgent?.(agent.id);
    return this.deps.canInteractWithAgent(initiatedByUserId, agent.id, agent.categoryId);
  }

  /**
   * Build a context string describing the agent's current/recent work state.
   * This ensures the agent always knows what it's doing (or has done) regardless
   * of whether it's currently in 'working' status.
   */
  private buildWorkContext(rt: AgentRuntimeState | null | undefined): string {
    if (!rt) return '';

    const parts: string[] = [];

    if (rt.status === 'working') {
      if (rt.objective) {
        parts.push(`You are currently working on: ${rt.objective}.`);
      } else {
        parts.push(`You are currently busy working on a task.`);
      }
    } else if (rt.status === 'needs_help') {
      if (rt.objective) parts.push(`You were working on: ${rt.objective} but need help.`);
      if (rt.error) parts.push(`Error encountered: ${rt.error}.`);
    } else if (rt.status === 'idle') {
      // Idle but has objective/result — work recently completed
      if (rt.objective && rt.result) {
        parts.push(`You recently completed: ${rt.objective}. Result: ${rt.result}.`);
      } else if (rt.objective) {
        parts.push(`Your current objective: ${rt.objective}.`);
      }
      if (rt.error) parts.push(`Last error encountered: ${rt.error}.`);
    } else if (rt.status === 'completed') {
      if (rt.objective) parts.push(`You completed: ${rt.objective}.`);
      if (rt.result) parts.push(`Result: ${rt.result}.`);
    }

    if (rt.activeModality) {
      parts.push(`Active modality: ${rt.activeModality}.`);
    }

    if (parts.length === 0) return '';
    return '\n\n' + parts.join(' ') + ' If asked about your current work or status, be truthful about this.';
  }

  // =========================================================================
  // Action: Respond
  // =========================================================================

  /**
   * Read agent's persistent memory files (context.md, todo.md) for rich self-knowledge.
   * Falls back to summary if FileService unavailable.
   */
  private async getAgentMemory(agentChannelId: string): Promise<{ contextMd: string | null; todoMd: string | null }> {
    if (!this.deps.fileService) return { contextMd: null, todoMd: null };
    let contextMd: string | null = null;
    let todoMd: string | null = null;
    try { contextMd = await this.deps.fileService.readAgentContext(agentChannelId); } catch { /* ignore */ }
    try { todoMd = await this.deps.fileService.readAgentTodo(agentChannelId); } catch { /* ignore */ }
    return { contextMd, todoMd };
  }

  private async generateChatResponse(
    agent: Channel,
    channelId: string,
    recentMessages: ChatChannelMessage[],
    task: string | null,
    initiatedByUserId?: string,
  ): Promise<void> {
    // Send typing indicator
    this.deps.broadcast(
      { type: 'chat:agent_typing', channelId, agentChannelId: agent.id, agentName: agent.name },
      'chat',
    );

    // Route through full agent runtime (ToolLoopRunner) only if agent has an active loop.
    // Without an active loop, resume() falls through to run() which starts a full work
    // session — wrong for a simple chat response. Use bare API call instead.
    const hasLoop = this.deps.hasActiveLoop?.(agent.id) ?? false;
    if (this.deps.resumeAgentWork && hasLoop) {
      try {
        // Register respond watcher so we can intercept the response
        this.respondWatchers.set(agent.id, {
          agentChannelId: agent.id,
          chatChannelId: channelId,
          recentMessages,
          resolved: false,
        });

        // Build a lean prompt — only new human messages, no operator noise
        const channelName = this.deps.channelService.get(channelId)?.name || 'group chat';
        const agentsInChannel = this.deps.channelService.getAgentsInChannel(channelId).filter((a) => !this.deps.isPrivateAgent?.(a.id));
        const otherAgents = agentsInChannel.filter(a => a.id !== agent.id);

        // Filter: only human messages (no operator, no agent responses — agent already has those in its history)
        const humanMessages = recentMessages.filter(m => !m.agentChannelId && m.userId !== 'operator');
        // Take only the last few that are new/relevant
        const relevantMessages = humanMessages.slice(-5);
        const formattedMessages = relevantMessages.map(m => `${m.userName}: ${m.content}`).join('\n');

        const parts: string[] = [`#${channelName}`];
        if (otherAgents.length > 0) {
          parts.push(`(also here: ${otherAgents.map(a => a.name).join(', ')})`);
        }
        if (task) parts.push(`Task: ${task}`);
        parts.push('', formattedMessages);

        const prompt = parts.join('\n');

        const authToken = this.deps.getAuthToken?.();
        await this.deps.resumeAgentWork(agent.id, prompt, authToken, { silent: true, actingUserId: initiatedByUserId ?? null });
        // Response will be captured by onAgentResponse via claude:response event
        return;
      } catch (err) {
        console.error(`[GroupChatService] Full runtime respond failed for ${agent.name}:`, err);
        // Clean up watcher on error
        this.respondWatchers.delete(agent.id);
        // Fall through to bare API call fallback
      }
    }

    // Fallback: bare one-shot API call (no tools, no memory)
    console.log(`[GroupChatService] Using a bare model call for ${agent.name}`);
    try {
      const cfg = agent.agentConfig;
      const systemPrompt = cfg?.systemPrompt || 'You are a helpful AI agent.';
      const summary = this.deps.summaryService.get(agent.id) || '';

      const agentsInChannel = this.deps.channelService.getAgentsInChannel(channelId);
      const otherAgents = agentsInChannel.filter(a => a.id !== agent.id);
      const rosterLine = otherAgents.length > 0
        ? `\nOther agents in this channel: ${otherAgents.map(a => a.name).join(', ')}`
        : '';

      const system = `You are ${agent.name}. ${systemPrompt}${summary ? `\n\nAbout you: ${summary}` : ''}${rosterLine}\nYou are responding in group chat #${this.deps.channelService.get(channelId)?.name || 'general'}. Keep responses concise.\n\nYou are an AI agent running inside a Linux container with access to a browser, terminal, file system, and Claude Code CLI. When given a task, you CAN use these tools — but right now you are just chatting conversationally. If the user asks you to do something, tell them you can and will do it (the system will start a work session for you). Never claim you lack capabilities you actually have.`;

      // Only include human messages — no operator noise, no agent echoes
      const humanMessages = recentMessages.filter(m => !m.agentChannelId && m.userId !== 'operator');
      const formattedMessages = humanMessages.slice(-5).map(m => `${m.userName}: ${m.content}`).join('\n');

      const taskLine = task ? `\nTask: ${task}` : '';
      const userPrompt = `${formattedMessages}${taskLine}`;

      if (!this.deps.model) throw new Error('no AI is configured on this server');
      const channelName = this.deps.channelService.get(channelId)?.name;
      const reply = await this.deps.model.text({
        role: 'reply',
        caller: agent.name,
        system,
        user: userPrompt,
        ...(cfg?.model ? { model: cfg.model } : {}),
        maxTokens: 1024,
        timeoutMs: 30000,
        cacheSystem: true,
        authToken: this.deps.getAuthToken?.(),
        context: {
          agentId: agent.id,
          agentLabel: agent.name,
          channelId,
          ...(channelName ? { channelLabel: channelName } : {}),
        },
      });

      if (reply) {
        const message = this.deps.channelService.addChatMessage(channelId, agent.id, agent.name, reply, { agentChannelId: agent.id });
        this.deps.broadcast({ type: 'chat:message', channelId, message }, 'chat');
        this.deps.summaryService.regenerate(agent.id).catch(() => {});
      }
    } catch (err) {
      console.error(`[GroupChatService] Chat response failed for ${agent.name}:`, err);
      // Nothing to answer on is not a blip: say what fixes it instead of "right now".
      const sorry = err instanceof NoModelProviderError ? err.message : "Sorry, I couldn't respond right now.";
      const errorMsg = this.deps.channelService.addChatMessage(channelId, agent.id, agent.name, sorry, { agentChannelId: agent.id });
      this.deps.broadcast({ type: 'chat:message', channelId, message: errorMsg }, 'chat');
    }
  }

  // =========================================================================
  // Action: Todo
  // =========================================================================

  private async addToTodo(agent: Channel, channelId: string, item: string): Promise<void> {
    if (this.deps.fileService) {
      try {
        await this.deps.fileService.appendToAgentTodo(agent.id, item);
      } catch (err) {
        console.error(`[GroupChatService] Failed to add todo for ${agent.name}:`, err);
      }
    }

    // Post confirmation in chat
    const rt = agent.agentRuntime;
    const confirmText = rt?.status === 'working' && rt?.objective
      ? `Currently working on: ${rt.objective}. Queued: ${item}`
      : `Added to my list: ${item}`;

    const message = this.deps.channelService.addChatMessage(
      channelId,
      agent.id,
      agent.name,
      confirmText,
      { agentChannelId: agent.id },
    );
    this.deps.broadcast({ type: 'chat:message', channelId, message }, 'chat');
  }

  // =========================================================================
  // Action: Work
  // =========================================================================

  private async startWork(
    agent: Channel,
    channelId: string,
    description: string,
    initiatedByUserId?: string,
  ): Promise<void> {
    // Hard status gate (code, not prompt)
    const rt = agent.agentRuntime;
    if (rt?.status !== 'idle') {
      if (rt?.status === 'needs_help') {
        await this.commandAgent(agent, channelId, description, initiatedByUserId);
      } else {
        await this.addToTodo(agent, channelId, description);
      }
      return;
    }

    // Post announcement in chat
    const announceMsg = this.deps.channelService.addChatMessage(
      channelId,
      agent.id,
      agent.name,
      `I'll handle this — working on: ${description}`,
      { agentChannelId: agent.id },
    );
    this.deps.broadcast({ type: 'chat:message', channelId, message: announceMsg }, 'chat');

    // Register group chat watcher
    this.watchers.set(agent.id, {
      agentChannelId: agent.id,
      chatChannelId: channelId,
      initiatedByUserId: initiatedByUserId || '',
      taskDescription: description,
      startedAt: Date.now(),
    });

    // Start ToolLoopRunner
    if (this.deps.startAgentWork) {
      try {
        const authToken = this.deps.getAuthToken?.();
        const channelName = this.deps.channelService.get(channelId)?.name || 'group chat';

        // Persist task assignment to agent's context.md so it survives conversation compression
        if (this.deps.fileService) {
          try {
            await this.deps.fileService.appendToAgentContext(agent.id, 'facts',
              `Task assigned from #${channelName}: ${description}`);
          } catch (err) {
            console.error(`[GroupChatService] Failed to write context for ${agent.name}:`, err);
          }
        }

        // Build structured prompt with chat context
        const recentMessages = this.deps.channelService.getChatMessages(channelId, { limit: 20 });
        recentMessages.reverse();
        const chatContext = recentMessages.map(m => {
          const prefix = m.agentChannelId ? `[Agent ${m.userName}]` : `[${m.userName}]`;
          return `${prefix}: ${m.content}`;
        }).join('\n');

        // Find the most recent user message that triggered this assignment
        const originalMessage = initiatedByUserId
          ? [...recentMessages].reverse().find(m => m.userId === initiatedByUserId && !m.agentChannelId)
          : null;

        const prompt = [
          `You have been assigned a task from group chat #${channelName}.`,
          '',
          '## Your Task',
          description,
          '',
          ...(originalMessage ? [
            '## Original Request',
            `${originalMessage.userName} said: "${originalMessage.content}"`,
            '',
          ] : []),
          '## Group Chat Context',
          'Use the following recent conversation for additional context:',
          chatContext,
          '',
          'Begin working on this task now.',
        ].join('\n');

        await this.deps.startAgentWork(agent.id, prompt, authToken, initiatedByUserId ?? null);

        // On completion: post results summary and unregister watcher
        // This happens via onAgentComplete callback (wired in server setup)
      } catch (err) {
        console.error(`[GroupChatService] startWork failed for ${agent.name}:`, err);
        const errorMsg = this.deps.channelService.addChatMessage(
          channelId,
          agent.id,
          agent.name,
          `I ran into an error working on: ${description}. Error: ${err instanceof Error ? err.message : String(err)}`,
          { agentChannelId: agent.id },
        );
        this.deps.broadcast({ type: 'chat:message', channelId, message: errorMsg }, 'chat');
        this.watchers.delete(agent.id);
      }
    }
  }

  // =========================================================================
  // Action: Command (inject message into running/paused agent)
  // =========================================================================

  private async commandAgent(
    agent: Channel,
    channelId: string,
    directive: string,
    initiatedByUserId?: string,
  ): Promise<void> {
    const rt = agent.agentRuntime;
    const status = rt?.status || 'idle';

    // If agent is idle, treat as a new work task
    if (status === 'idle') {
      await this.startWork(agent, channelId, directive, initiatedByUserId);
      return;
    }

    // Agent is working/paused — resume with the directive
    if (!this.deps.resumeAgentWork) {
      // Fallback: can't inject, just acknowledge in chat
      await this.generateChatResponse(agent, channelId,
        this.deps.channelService.getChatMessages(channelId, { limit: 20 }).reverse(),
        `The user wants you to: ${directive}. You are currently ${status}. Acknowledge and explain you'll handle it.`);
      return;
    }

    // Post acknowledgment in group chat
    const ackMsg = this.deps.channelService.addChatMessage(
      channelId,
      agent.id,
      agent.name,
      `On it — I'll handle that.`,
      { agentChannelId: agent.id },
    );
    this.deps.broadcast({ type: 'chat:message', channelId, message: ackMsg }, 'chat');

    // Register respondWatcher so onAgentResponse() captures the command result
    const recentMessages = this.deps.channelService.getChatMessages(channelId, { limit: 20 });
    recentMessages.reverse();
    this.respondWatchers.set(agent.id, {
      agentChannelId: agent.id,
      chatChannelId: channelId,
      recentMessages,
      resolved: false,
    });

    // Inject the directive into the agent's running session, with chat context
    try {
      const authToken = this.deps.getAuthToken?.();
      const chatName = this.deps.channelService.get(channelId)?.name || 'general';

      // Include recent chat context so the agent knows what's being discussed
      const recentMessages = this.deps.channelService.getChatMessages(channelId, { limit: 20 });
      recentMessages.reverse();
      const chatContext = recentMessages.map(m => {
        const prefix = m.agentChannelId ? `[Agent ${m.userName}]` : `[${m.userName}]`;
        return `${prefix}: ${m.content}`;
      }).join('\n');

      const injectedMessage = `[Command from group chat #${chatName}] ${directive}\n\nRecent chat context:\n${chatContext}`;
      await this.deps.resumeAgentWork(agent.id, injectedMessage, authToken, { actingUserId: initiatedByUserId ?? null });
    } catch (err) {
      this.respondWatchers.delete(agent.id);
      console.error(`[GroupChatService] commandAgent failed for ${agent.name}:`, err);
      const errorMsg = this.deps.channelService.addChatMessage(
        channelId,
        agent.id,
        agent.name,
        `Couldn't process that command right now: ${err instanceof Error ? err.message : String(err)}`,
        { agentChannelId: agent.id },
      );
      this.deps.broadcast({ type: 'chat:message', channelId, message: errorMsg }, 'chat');
    }
  }

  /**
   * Check if an agent is currently handling a group chat "respond" action.
   * Used to suppress broadcasting to the agent's own chat.
   */
  hasRespondWatcher(agentChannelId: string): boolean {
    return this.respondWatchers.has(agentChannelId);
  }

  /**
   * Called when an agent emits a text response (claude:response / end_turn).
   * If a RespondWatcher is active, posts the text as a chat message.
   */
  onAgentResponse(agentChannelId: string, text: string): void {
    const watcher = this.respondWatchers.get(agentChannelId);
    if (!watcher) return; // Not a group chat respond — ignore
    if (watcher.resolved) return; // Already posted — prevent duplicates

    watcher.resolved = true;

    // Post the agent's response as a chat message
    const agent = this.deps.channelService.get(agentChannelId);
    const agentName = agent?.name || 'Agent';
    const message = this.deps.channelService.addChatMessage(
      watcher.chatChannelId,
      agentChannelId,
      agentName,
      text.slice(0, 4000),
      { agentChannelId },
    );
    this.deps.broadcast({ type: 'chat:message', channelId: watcher.chatChannelId, message }, 'chat');

    // Note: conversation history sync is handled by ToolLoopRunner (which persists
    // the user prompt and assistant response automatically). Do NOT double-persist
    // here — that causes the agent to see its own response twice and echo duplicates.
  }

  /**
   * Called when an agent finishes work (from ToolLoopRunner onDone callback).
   */
  onAgentComplete(agentChannelId: string, result?: string): void {
    // Handle respond watchers: agent finished a "respond" action
    const respondWatcher = this.respondWatchers.get(agentChannelId);
    if (respondWatcher) {
      // If the response wasn't posted yet (e.g. agent called task_complete without
      // a text-only end_turn), post the result as the chat message
      if (!respondWatcher.resolved && result) {
        const agent = this.deps.channelService.get(agentChannelId);
        const agentName = agent?.name || 'Agent';
        const message = this.deps.channelService.addChatMessage(
          respondWatcher.chatChannelId,
          agentChannelId,
          agentName,
          result.slice(0, 4000),
          { agentChannelId },
        );
        this.deps.broadcast({ type: 'chat:message', channelId: respondWatcher.chatChannelId, message }, 'chat');
      }
      this.respondWatchers.delete(agentChannelId);
      return; // Don't fall through to work watcher logic
    }

    const watcher = this.watchers.get(agentChannelId);
    if (!watcher) return;

    // Post results to chat
    const resultText = result
      ? `Done with: ${watcher.taskDescription}\nResult: ${result}`
      : `Done with: ${watcher.taskDescription}`;

    const message = this.deps.channelService.addChatMessage(
      watcher.chatChannelId,
      agentChannelId,
      this.deps.channelService.get(agentChannelId)?.name || 'Agent',
      resultText.slice(0, 4000),
      { agentChannelId },
    );
    this.deps.broadcast({ type: 'chat:message', channelId: watcher.chatChannelId, message }, 'chat');

    // Mark matching TODOs as done
    this.markTodoDone(agentChannelId, watcher.taskDescription).catch(() => {});

    // Unregister watcher
    this.watchers.delete(agentChannelId);

    // Regenerate summary
    this.deps.summaryService.regenerate(agentChannelId).catch(() => {});
  }

  /**
   * Mark a TODO as done by finding the closest matching open task.
   * Uses simple substring matching on the task description.
   */
  private async markTodoDone(agentChannelId: string, completedTask: string): Promise<void> {
    if (!this.deps.fileService) return;

    const todoContent = await this.deps.fileService.readAgentTodo(agentChannelId);
    if (!todoContent) return;

    // Extract open TODO items
    const lines = todoContent.split('\n');
    const openTodos: { index: number; text: string }[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].match(/^- \[ \] /)) {
        openTodos.push({ index: i, text: lines[i].replace(/^- \[ \] /, '') });
      }
    }
    if (openTodos.length === 0) return;

    // Use LLM to match the completed task to the correct TODO item
    let matchIdx = -1;
    try {
      if (!this.deps.model) return;

      const matchTool = {
        name: 'match_todo',
        description: 'Match a completed task to the correct TODO item.',
        input_schema: {
          type: 'object' as const,
          required: ['index'],
          properties: {
            index: { type: 'number' as const, description: '0-based index of the matching TODO item, or -1 if no match' },
          },
        },
      };

      const agentChannel = this.deps.channelService.getAllAgentChannels().find(c => c.id === agentChannelId);
      const answer = await this.deps.model.structured({
        role: 'routing',
        caller: agentChannel?.name ?? 'Group Chat Todo Match',
        system: 'Match a completed task to the correct TODO item. Return the 0-based index of the matching item, or -1 if no match.',
        user: JSON.stringify({ todos: openTodos.map(t => t.text), completedTask }),
        tool: matchTool,
        maxTokens: 256,
        model: 'claude-haiku-4-5-20251001',
        timeoutMs: 5000,
        cacheSystem: true,
        authToken: this.deps.getAuthToken?.(),
        context: { agentId: agentChannelId },
      });
      matchIdx = typeof answer.index === 'number' ? answer.index : -1;
    } catch (err) {
      console.warn(`[GroupChatService] TODO match failed:`, err);
      return;
    }

    if (matchIdx < 0 || matchIdx >= openTodos.length) return;

    const lineIdx = openTodos[matchIdx].index;
    lines[lineIdx] = lines[lineIdx].replace('- [ ] ', '- [x] ');

    // Move to Done section if it exists
    const doneIdx = lines.findIndex(l => l.trim() === '## Done');
    if (doneIdx >= 0 && lineIdx < doneIdx) {
      const [removed] = lines.splice(lineIdx, 1);
      const newDoneIdx = lines.findIndex(l => l.trim() === '## Done');
      if (newDoneIdx >= 0) {
        lines.splice(newDoneIdx + 1, 0, removed);
      }
    }

    await this.deps.fileService.writeAgentTodo(agentChannelId, lines.join('\n'));
  }

  // =========================================================================
  // Group Chat Watch Mode
  // =========================================================================

  private checkWatchers(channelId: string, message: ChatChannelMessage): void {
    for (const [agentId, watcher] of this.watchers) {
      if (watcher.chatChannelId !== channelId) continue;

      // Forward if:
      // 1. Message @mentions the agent
      // 2. Message is from the user who initiated the task
      // 3. Message contains cancellation language
      const agent = this.deps.channelService.get(agentId);
      const agentName = agent?.name?.toLowerCase() || '';
      const content = message.content.toLowerCase();

      const isMentioned = content.includes(`@${agentName}`);
      const isFromInitiator = message.userId === watcher.initiatedByUserId;
      // Only check short messages for cancellation (long messages aren't cancellation requests)
      const isCancellation = message.content.length < 80 &&
        /\b(stop|wait|cancel|never\s*mind|abort|hold\s*on|quit|enough|pause|halt|nvm)\b/i.test(message.content);

      if (isMentioned || (isFromInitiator && isCancellation)) {
        this.forwardGroupChatMessage(agentId, message);
      }
    }
  }

  private forwardGroupChatMessage(agentChannelId: string, message: ChatChannelMessage): void {
    // This would inject into ToolLoopRunner via its mid-run message mechanism
    // For now, log it — the full implementation requires ToolLoopRunner.injectMessage()
    console.log(`[GroupChatService] Forwarding to ${agentChannelId}: [${message.userName}]: ${message.content}`);
  }

  // =========================================================================
  // Conversation Continuity
  // =========================================================================

  private updateActiveConversations(channelId: string, recentMessages: ChatChannelMessage[]): void {
    const convs = this.activeConversations.get(channelId) || [];

    // Update lastSpokeMessageIndex for all conversations
    for (const conv of convs) {
      let found = false;
      for (let i = recentMessages.length - 1; i >= 0; i--) {
        if (recentMessages[i].agentChannelId === conv.agentChannelId) {
          conv.lastSpokeMessageIndex = recentMessages.length - 1 - i;
          found = true;
          break;
        }
      }
      if (!found) {
        conv.lastSpokeMessageIndex = recentMessages.length;
      }
    }

    // Expire old conversations
    const now = Date.now();
    const filtered = convs.filter(c => {
      const elapsed = now - c.lastSpokeAt;
      return elapsed < CONVERSATION_EXPIRY_MS && c.lastSpokeMessageIndex < CONVERSATION_EXPIRY_MESSAGES;
    });

    this.activeConversations.set(channelId, filtered);
  }
}
