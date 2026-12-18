/**
 * AgentService - Facade over ChannelService for backward compatibility.
 *
 * All reads come from ChannelService (chatChannels + agent_runtime tables).
 * All writes go through ChannelService methods.
 */
import type {
  Agent,
  Channel,
  Category,
  AgentStatus,
  CreateAgentInput,
  UpdateAgentInput,
  CreateCategoryInput,
  UpdateCategoryInput,
  CreateAgentGroupInput,
  UpdateAgentGroupInput,
  ChatMessage,
  Modality,
  UpdateChannelInput,
} from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import type { AgentCompressionStateRow } from '../db/schema.js';
import type { ChannelService } from './ChannelService.js';

export class AgentService {
  constructor(private db: DrizzleDb, private channelService: ChannelService) {}

  // =========================================================================
  // Agent CRUD — all reads from ChannelService, writes through ChannelService
  // =========================================================================

  get(id: string): Agent | null {
    const channel = this.channelService.get(id);
    if (!channel || !channel.enabledFeatures.includes('agent')) return null;
    return this.channelService.channelToAgent(channel);
  }

  list(options?: {
    serverId?: string;
    status?: AgentStatus;
    categoryId?: string | null;
    groupId?: string | null;
    limit?: number;
    offset?: number;
  }): Agent[] {
    let channels = this.channelService.listAgentChannels(options?.serverId);

    // Apply filters
    if (options?.status) {
      channels = channels.filter(c => (c.agentRuntime?.status ?? 'idle') === options.status);
    }
    const filterCategoryId = options?.categoryId !== undefined ? options.categoryId : options?.groupId;
    if (filterCategoryId !== undefined) {
      channels = channels.filter(c => c.categoryId === filterCategoryId);
    }

    // Apply pagination
    let result = channels;
    if (options?.offset) result = result.slice(options.offset);
    if (options?.limit) result = result.slice(0, options.limit);

    return result.map(c => this.channelService.channelToAgent(c));
  }

  create(input: CreateAgentInput, createdBy?: string): Agent {
    const channel = this.channelService.createFromAgentInput(input, createdBy);
    console.log(`[AgentService] Agent created: ${channel.id} (name: ${channel.name})`);
    return this.channelService.channelToAgent(channel);
  }

  /**
   * Ensure an agent view exists for a unified channel.
   * Compatibility bridge for client code that reads via /api/agents.
   */
  ensureAgentFromChannel(channel: Channel): Agent {
    return this.channelService.channelToAgent(channel);
  }

  update(id: string, input: UpdateAgentInput): Agent | null {
    const channel = this.channelService.get(id);
    if (!channel) return null;

    // Split input into channel updates vs runtime updates
    const channelUpdates: UpdateChannelInput = {};
    const runtimeUpdates: Record<string, unknown> = {};
    let agentConfigChanged = false;
    const cfg = { ...(channel.agentConfig || {}) };

    // Channel-level fields
    if (input.name !== undefined) channelUpdates.name = input.name;
    if (input.jobTitle !== undefined) channelUpdates.description = input.jobTitle;
    if (input.categoryId !== undefined) {
      channelUpdates.categoryId = input.categoryId;
    } else if (input.groupId !== undefined) {
      channelUpdates.categoryId = input.groupId;
    }
    if (input.sortOrder !== undefined) channelUpdates.sortOrder = input.sortOrder;

    // AgentConfig fields (stored in chatChannels.agentConfig JSON)
    if (input.systemPrompt !== undefined) { cfg.systemPrompt = input.systemPrompt; agentConfigChanged = true; }
    if (input.model !== undefined) { cfg.model = input.model; agentConfigChanged = true; }
    if (input.config !== undefined) { cfg.config = input.config; agentConfigChanged = true; }
    if (input.character !== undefined) { cfg.character = input.character; agentConfigChanged = true; }
    if (input.monitoringIntervalMs !== undefined) { cfg.monitoringIntervalMs = input.monitoringIntervalMs; agentConfigChanged = true; }
    if (input.rawSystemPrompt !== undefined) { cfg.rawSystemPrompt = input.rawSystemPrompt; agentConfigChanged = true; }

    if (agentConfigChanged) channelUpdates.agentConfig = cfg;

    // Runtime fields (stored in agent_runtime table)
    if (input.status !== undefined) runtimeUpdates.status = input.status;
    if (input.statusSummary !== undefined) runtimeUpdates.statusSummary = input.statusSummary;
    if (input.objective !== undefined) runtimeUpdates.objective = input.objective;
    if (input.result !== undefined) runtimeUpdates.result = input.result;
    if (input.error !== undefined) runtimeUpdates.error = input.error;
    if (input.currentNode !== undefined) runtimeUpdates.currentNode = input.currentNode;
    if (input.currentNodeType !== undefined) runtimeUpdates.currentNodeType = input.currentNodeType;
    if (input.activeModality !== undefined) runtimeUpdates.activeModality = input.activeModality;
    if (input.executionType !== undefined) runtimeUpdates.executionType = input.executionType;
    if (input.capabilities !== undefined) runtimeUpdates.capabilities = input.capabilities;
    if (input.lastSeen !== undefined) runtimeUpdates.lastSeen = input.lastSeen;
    if (input.monitoringIntervalMs !== undefined) {
      runtimeUpdates.nextCheckAt = input.monitoringIntervalMs ? Date.now() + input.monitoringIntervalMs : null;
    }

    // Apply updates through ChannelService (single source of truth)
    if (Object.keys(channelUpdates).length > 0) {
      this.channelService.update(id, channelUpdates);
    }
    if (Object.keys(runtimeUpdates).length > 0) {
      this.channelService.updateRuntime(id, runtimeUpdates as Parameters<ChannelService['updateRuntime']>[1]);
    }

    return this.get(id);
  }

  delete(id: string): boolean {
    const agent = this.get(id);
    if (!agent) return false;
    if (agent.undeletable) return false;

    this.channelService.delete(id);
    return true;
  }

  // =========================================================================
  // Agent Lifecycle
  // =========================================================================

  /** Mark agent as started (clears error, updates lastSeen). Status is derived by ActivityMonitor. */
  start(id: string): Agent | null {
    return this.update(id, { lastSeen: new Date() });
  }

  /** Clear agent execution state. Status is set by ActivityMonitor.forceIdle(). */
  stop(id: string): Agent | null {
    return this.update(id, {
      currentNode: null,
      currentNodeType: null,
      activeModality: null,
    });
  }

  heartbeat(id: string): Agent | null {
    return this.update(id, { lastSeen: new Date() });
  }

  // =========================================================================
  // OpenClaw
  // =========================================================================

  updateOpenClawInfo(id: string, port: number | null, pid: number | null): Agent | null {
    const channel = this.channelService.updateOpenClawInfo(id, port, pid);
    if (!channel) return null;
    return this.get(id);
  }

  listOpenClawAgents(serverId?: string): Agent[] {
    const channels = this.channelService.listOpenClawChannels(serverId);
    return channels.map(c => this.channelService.channelToAgent(c));
  }

  // =========================================================================
  // Bulk Operations
  // =========================================================================

  resetWorkingAgents(): number {
    return this.channelService.resetWorkingAgents();
  }

  countByStatus(serverId?: string): Record<AgentStatus, number> {
    const allAgents = this.list({ serverId });
    const counts: Record<AgentStatus, number> = { idle: 0, working: 0, needs_help: 0, completed: 0 };
    for (const agent of allAgents) {
      counts[agent.status]++;
    }
    return counts;
  }

  // =========================================================================
  // Categories — delegate to ChannelService
  // =========================================================================

  createCategory(input: CreateCategoryInput): Category { return this.channelService.createCategory(input); }
  getCategory(id: string): Category | null { return this.channelService.getCategory(id); }
  listCategories(serverId?: string): Category[] { return this.channelService.listCategories(serverId); }
  updateCategory(id: string, input: UpdateCategoryInput): Category | null { return this.channelService.updateCategory(id, input); }
  deleteCategory(id: string): boolean { return this.channelService.deleteCategory(id); }
  ensureDefaultCategory(serverId: string): Category { return this.channelService.ensureDefaultCategory(serverId); }

  // Backward-compatible aliases
  /** @deprecated Use createCategory */
  createGroup(input: CreateAgentGroupInput): Category { return this.createCategory(input); }
  /** @deprecated Use getCategory */
  getGroup(id: string): Category | null { return this.getCategory(id); }
  /** @deprecated Use listCategories */
  listGroups(serverId?: string): Category[] { return this.listCategories(serverId); }
  /** @deprecated Use updateCategory */
  updateGroup(id: string, input: UpdateAgentGroupInput): Category | null { return this.updateCategory(id, input); }
  /** @deprecated Use deleteCategory */
  deleteGroup(id: string): boolean { return this.deleteCategory(id); }

  // =========================================================================
  // Conversations & Messages — delegate to ChannelService
  // =========================================================================

  getOrCreateConversation(agentId: string): string {
    return this.channelService.getOrCreateConversation(agentId);
  }

  getMessages(agentId: string): ChatMessage[] {
    return this.channelService.getConversationMessages(agentId);
  }

  addMessage(agentId: string, role: 'user' | 'assistant' | 'system', content: string, metadata?: Record<string, unknown>): ChatMessage {
    return this.channelService.addConversationMessage(agentId, role, content, metadata);
  }

  updateMessageMetadata(messageId: string, metadataUpdate: Record<string, unknown>): boolean {
    return this.channelService.updateMessageMetadata(messageId, metadataUpdate);
  }

  clearConversation(agentId: string): boolean {
    return this.channelService.clearConversation(agentId);
  }

  deleteMessage(messageId: string): boolean {
    return this.channelService.deleteMessage(messageId);
  }

  // =========================================================================
  // Monitoring — delegate to ChannelService
  // =========================================================================

  getMonitoringConfig(agentId: string): { intervalMs: number | null; nextCheckAt: number | null } | null {
    return this.channelService.getMonitoringConfig(agentId);
  }

  setMonitoringConfig(agentId: string, intervalMs: number | null): { intervalMs: number | null; nextCheckAt: number | null } | null {
    return this.channelService.setMonitoringConfig(agentId, intervalMs);
  }

  scheduleNextCheck(agentId: string): number | null {
    return this.channelService.scheduleNextCheck(agentId);
  }

  getAgentsDueForMonitoring(): Agent[] {
    const channels = this.channelService.getChannelsDueForMonitoring();
    return channels.map(c => this.channelService.channelToAgent(c));
  }

  clearMonitoringTimer(agentId: string): void {
    this.channelService.clearMonitoringTimer(agentId);
  }

  // =========================================================================
  // Compression State — delegate to ChannelService
  // =========================================================================

  getCompressionState(agentId: string): AgentCompressionStateRow | null {
    return this.channelService.getCompressionState(agentId);
  }

  upsertCompressionState(agentId: string, updates: {
    lastSummarizedIndex?: number;
    lastMaskingMessageCount?: number;
    totalCompressions?: number;
    lastCompressionAt?: number | null;
  }): void {
    this.channelService.upsertCompressionState(agentId, updates);
  }
}
