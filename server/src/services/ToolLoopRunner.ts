/**
 * Tool Loop Runner
 *
 * Main orchestrator that creates ToolAgentLoop instances with server-side dependencies.
 * Replaces the simple AgentRunner with full tool execution capabilities.
 *
 * Responsibilities:
 * - Creates and manages ToolAgentLoop per agent
 * - Wires up server-side services (terminal, files, SSH)
 * - Broadcasts tool events via ServerEventBus
 * - Handles Claude API calls via the API service
 */

import { assertMayActOnJob, type JobActGuard } from './privacy/JobPrivacy.js';
import { EventEmitter } from 'events';
import type { AgentService } from './AgentService.js';
import type { JobService } from './JobService.js';
import type { TodoService } from './CanonicalTaskExecutionStateService.js';
import type { ServerSettingsService } from './ServerSettingsService.js';
import type { Config } from '../config.js';
import type { TaskStore } from '../edition/contracts.js';
import type { TerminalService } from './TerminalService.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';
import type { ActivityMonitor } from './ActivityMonitor.js';
import type { FileService } from './FileService.js';
import type { SSHService } from './SSHService.js';
import type { WorktreeAccessGuard } from './WorktreeAccessGuard.js';
import {
  ToolAgentLoop,
  type Message,
  type ContentBlock,
  type ToolResult,
  type ToolCall,
} from '@runhq/server-runtime';
import { ClaudeApiService } from './ClaudeApiService.js';
import { mimeFromExt } from './ServerToolExecutor.js';
import { toLLMMessages } from './conversationFilter.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { MonitoringService } from './MonitoringService.js';
import type { MCPClientManager } from './MCPClientManager.js';
import { createAgentLoop } from './agentLoopFactory.js';

import * as fs from 'fs';
import * as nodePath from 'path';

// ============================================================================
// Helpers
// ============================================================================

const ATTACHED_MEDIA_REGEX = /\[attached-media:([^\]]+)\]/g;
// Match absolute image paths on their own line (e.g. "- /app/data/todo/uploads/img-xxx.png")
const ABSOLUTE_IMAGE_PATH_REGEX = /(?:^|\n)\s*-?\s*(\/[^\s]+\.(?:png|jpg|jpeg|gif|webp))\b/gi;
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

/**
 * Parse a message for [attached-media:...] markers and absolute image file paths,
 * read image files, and return content blocks with inline base64 images.
 * Returns the original string if no images are found.
 */
function resolveAttachedMedia(message: string, dataDir: string, agentId: string): string | ContentBlock[] {
  const mediaMatches = [...message.matchAll(ATTACHED_MEDIA_REGEX)];

  // Also find absolute image paths (from todo/comment attachments)
  const absoluteMatches = [...message.matchAll(ABSOLUTE_IMAGE_PATH_REGEX)];

  if (mediaMatches.length === 0 && absoluteMatches.length === 0) return message;

  const blocks: ContentBlock[] = [];
  // Strip markers from text and add as text block
  let textOnly = message.replace(ATTACHED_MEDIA_REGEX, '');
  // Strip absolute image paths that we'll inline as images
  const resolvedAbsolutePaths = new Set<string>();
  for (const match of absoluteMatches) {
    const absPath = match[1];
    if (fs.existsSync(absPath)) {
      resolvedAbsolutePaths.add(absPath);
      textOnly = textOnly.replace(absPath, `${absPath} [image also attached inline below]`);
    }
  }
  textOnly = textOnly.trim();
  if (textOnly) {
    blocks.push({ type: 'text', text: textOnly });
  }

  // Resolve [attached-media:...] markers (relative paths under agent session dir)
  for (const match of mediaMatches) {
    const relativePath = match[1];
    const ext = relativePath.substring(relativePath.lastIndexOf('.')).toLowerCase();
    if (!IMAGE_EXTS.includes(ext)) continue;

    const fullPath = nodePath.resolve(dataDir, 'sessions', agentId, relativePath);
    try {
      const data = fs.readFileSync(fullPath).toString('base64');
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mimeFromExt(ext), data },
      });
    } catch (err) {
      console.warn(`[ToolLoopRunner] Failed to read attached image ${fullPath}:`, err);
      blocks.push({ type: 'text', text: `[Failed to load image: ${relativePath}]` });
    }
  }

  // Resolve absolute image paths (from todo/comment attachments)
  for (const absPath of resolvedAbsolutePaths) {
    const ext = absPath.substring(absPath.lastIndexOf('.')).toLowerCase();
    try {
      const data = fs.readFileSync(absPath).toString('base64');
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mimeFromExt(ext), data },
      });
    } catch (err) {
      console.warn(`[ToolLoopRunner] Failed to read absolute image ${absPath}:`, err);
      blocks.push({ type: 'text', text: `[Failed to load image: ${absPath}]` });
    }
  }

  return blocks.length > 0 ? blocks : message;
}

// ============================================================================
// Types
// ============================================================================

/**
 * @deprecated Use ServerEventBus instead. Kept for reference only.
 */
export interface ToolLoopCallbacks {
  // Streaming
  onChunk: (agentId: string, chunk: string) => void;

  // Tool events
  onToolStart: (agentId: string, tool: { name: string; input: Record<string, unknown> }) => void;
  onToolEnd: (agentId: string, tool: { name: string }, result: ToolResult) => void;
  onServerTool?: (agentId: string, toolName: string, input: Record<string, unknown>, result: unknown) => void;

  // Claude events
  onThinking: (agentId: string, text: string) => void;
  onResponse: (agentId: string, text: string) => void;

  // Message events (for broadcasting user/assistant messages to all clients)
  onMessage: (agentId: string, message: { role: 'user' | 'assistant'; content: string; senderId: string; senderName: string }) => void;

  // State events
  onStateChange: (agentId: string, state: 'running' | 'waiting_for_user' | 'waiting_for_choice' | 'waiting_for_credentials' | 'complete' | 'error', data?: unknown) => void;

  // Instance events (for terminal tab creation)
  onInstanceCreated?: (agentId: string, instance: { instanceId: string; modalityType: string; label: string; state: Record<string, unknown> }) => void;

  // Lifecycle
  onDone: (agentId: string) => void;
  onError: (agentId: string, error: string) => void;
}

export interface ToolLoopRunnerDeps {
  config: Config;
  apiUrl: string | null;
  agentService: AgentService;
  serverSettingsService: ServerSettingsService;
  jobService?: JobService;
  todoService?: TodoService;
  canonicalTaskApi?: TaskStore;
  terminalService?: TerminalService;
  terminalSessionManager?: TerminalSessionManager;
  fileService?: FileService;
  sshService?: SSHService;
  dataDir: string;
  eventBus: ServerEventBus;
  monitoringService?: MonitoringService;
  activityMonitor?: ActivityMonitor;
  mcpClientManager?: MCPClientManager;
  onDeclareRunning?: (jobId: string, reason: string, heartbeatMs?: number) => void;
  onSetJobStatus?: (jobId: string, status: string, summary: string) => void;
  onResetToolCount?: (jobId: string) => void;
  workflowService?: import('../workflow/service.js').WorkflowService;
  /**
   * Deny-glob guard (Task 12) — forwarded through createAgentLoop to
   * ServerToolExecutor so job-scoped chat/agent turns honour the job's
   * project Worktree Access Rules on the project-file tools, the same as
   * workflow File nodes. No-op for trusted/native jobs or rules-off.
   */
  accessGuard?: WorktreeAccessGuard;
  /** Option B — sandboxed file ops, forwarded via createAgentLoop to ServerToolExecutor. */
  sandboxedFileOps?: import('./SandboxedFileOps.js').SandboxedFileOps;
  /**
   * Who may drive an agent's loop (services/privacy/JobPrivacy.ts): a private browser job's agent is driven by its member
   * alone (`senderInfo.senderId`), never by RunHQ itself (no sender: group chat, monitoring, automations), whoever
   * called. Absent: nothing is private.
   */
  privacy?: JobActGuard & { privateJobOf(id: string | null | undefined): string | null };
}

type SenderInfo = {
  senderId: string;
  senderName: string;
  senderEmail?: string;
};

// ============================================================================
// Tool Loop Runner
// ============================================================================

export class ToolLoopRunner {
  public events = new EventEmitter();
  private loops = new Map<string, ToolAgentLoop>();
  private running = new Set<string>();
  private conversations = new Map<string, Message[]>();
  private abortControllers = new Map<string, AbortController>(); // For aborting in-flight API calls
  private emittedAssistantTexts = new Map<string, Set<string>>(); // Per-turn server-side dedup safety net
  private silentAgents = new Set<string>(); // Agents doing silent group chat responds — don't persist to agent chat
  private authTokens = new Map<string, string>();              // agentId -> auth token for API calls
  private compressionInFlight = new Set<string>();             // guards against concurrent compression
  private lastAutoUpdateMsgCount = new Map<string, number>(); // agentId -> message count at last auto-update
  private delegatedTerminals = new Map<string, string>();     // agentId -> terminalId the agent delegated to via stop_chat
  private activeJobIds = new Map<string, string>();          // agentId -> jobId currently being executed
  private pendingToolMessages = new Map<string, string>();   // "agentId:toolName:toolId" -> messageId for tool:end updates

  constructor(private deps: ToolLoopRunnerDeps) {}

  getDeps(): ToolLoopRunnerDeps { return this.deps; }

  isRunning(agentId: string): boolean { return this.running.has(agentId); }

  /** Number of agents currently executing a tool loop */
  runningCount(): number { return this.running.size; }

  hasActiveLoop(agentId: string): boolean { return this.loops.has(agentId); }

  getAuthTokenForAgent(agentId: string): string | undefined {
    return this.authTokens.get(agentId) || undefined;
  }

  getDelegatedTerminalId(agentId: string): string | null {
    return this.delegatedTerminals.get(agentId) ?? null;
  }

  getActiveJobId(agentId: string): string | null {
    return this.activeJobIds.get(agentId) ?? null;
  }

  getLatestAuthToken(): string | undefined {
    // Return the most recently stored auth token from any agent
    for (const token of this.authTokens.values()) {
      if (token) return token;
    }
    return undefined;
  }

  /**
   * Store an auth token from an external source (e.g. WebSocket client auth).
   * Used so services like GroupChatService can make API calls even when
   * no agent has been directly interacted with yet.
   */
  setExternalAuthToken(key: string, token: string): void {
    this.authTokens.set(key, token);
  }

  isConfigured(): boolean {
    return this.deps.apiUrl !== null && this.deps.apiUrl.length > 0;
  }

  getConversation(agentId: string): Message[] {
    let conv = this.conversations.get(agentId);
    if (conv) return conv;

    // Load from database. Filter out system-role rows here — those are
    // workflow status events (run started, step finished, edge traversed,
    // …) that chatLogBroadcaster persists for chat-UI display only. The
    // Anthropic Messages API rejects 'system' as a message role
    // ("Unexpected role 'system'") — it only accepts 'user' and 'assistant';
    // the system prompt is a top-level parameter, not a message turn.
    const dbMessages = this.deps.agentService.getMessages(agentId);
    conv = toLLMMessages(dbMessages);
    this.conversations.set(agentId, conv);
    return conv;
  }

  /** Refuses (JobPrivacyError) unless `senderId` may act on the job behind `agentId` (JobActGuard). */
  private assertMayDrive(agentId: string, senderId: string | null | undefined): void {
    const privacy = this.deps.privacy;
    if (!privacy || !privacy.hasPrivateJobs()) return;
    const jobId = privacy.privateJobOf(agentId);
    if (jobId) assertMayActOnJob(privacy, senderId ?? null, jobId, 'message');
  }

  async run(agentId: string, prompt: string, authToken?: string, senderInfo?: SenderInfo, options?: { silent?: boolean; hideUserMessage?: boolean; jobId?: string; actingUserId?: string | null }): Promise<void> {
    const actor = options?.actingUserId !== undefined ? options.actingUserId : senderInfo?.senderId;
    this.assertMayDrive(agentId, actor);
    if (options?.jobId) this.assertMayDrive(options.jobId, actor);
    if (!this.deps.apiUrl) {
      this.deps.agentService.update(agentId, { error: 'API not configured' });
      this.deps.agentService.addMessage(agentId, 'assistant', 'Error: API URL not configured');
      this.deps.eventBus.emit('agent:error',agentId, 'API URL not configured');
      return;
    }

    if (this.running.has(agentId)) return;

    // Store auth token for incremental summaries and auto-compression
    this.authTokens.set(agentId, authToken || '');

    // Track which job this agent is executing. If no jobId is provided,
    // clear any stale mapping from a prior run.
    if (options?.jobId) {
      this.activeJobIds.set(agentId, options.jobId);
    } else {
      this.activeJobIds.delete(agentId);
    }

    if (options?.silent) {
      this.silentAgents.add(agentId);
    } else {
      this.silentAgents.delete(agentId);
    }

    const agent = this.deps.agentService.get(agentId);
    if (!agent) {
      this.deps.eventBus.emit('agent:error',agentId, 'Agent not found');
      return;
    }

    // Load existing conversation from DB (always fresh, not from cache).
    // The cache can be stale if messages were added via queueMessage HTTP endpoint
    // without updating the in-memory cache.
    this.conversations.delete(agentId);
    const existingMessages = [...this.getConversation(agentId)];

    // Persist and broadcast user message BEFORE starting the loop
    // When silent/hideUserMessage, skip persisting/broadcasting the trigger message
    if (!options?.silent && !options?.hideUserMessage) {
      // Include sender info for multiplayer identification
      // NOTE: We do NOT push to the in-memory conversation here because ToolAgentLoop.start()
      // will add the user message. We only persist to DB and broadcast.
      const metadata = senderInfo ? {
        senderId: senderInfo.senderId,
        senderName: senderInfo.senderName,
        senderEmail: senderInfo.senderEmail,
      } : undefined;
      this.deps.agentService.addMessage(agentId, 'user', prompt, metadata);
      // Broadcast with sender info so other clients can display correct name
      // senderInfo is required for proper multiplayer identification
      if (senderInfo) {
        this.deps.eventBus.emit('agent:message', agentId, { role: 'user', content: prompt, senderId: senderInfo.senderId, senderName: senderInfo.senderName }, senderInfo.senderId);
      }
    }

    // Resolve task-level attribution fields. All best-effort — a missing job
    // record must not fail the run.
    //
    // IMPORTANT: use job.todoId (stable workspace task ID), NOT options.jobId
    // (per-execution ID). A single workspace task can have multiple job
    // executions (retries, resumes, follow-ups). Passing jobId as taskId would
    // fragment spend across executions of the same task on the admin /usage page.
    let taskId: string | undefined;
    let taskLabel: string | undefined;
    let channelId: string | undefined;
    if (options?.jobId && this.deps.jobService) {
      const job = this.deps.jobService.get(options.jobId);
      if (job?.todoId) {
        taskId = job.todoId;
        taskLabel = job.name ?? job.objective ?? undefined;
      }
      channelId = job?.channelId ?? undefined;
    }

    // Delegate construction (system prompt composition, tool filtering, MCP,
    // ServerToolExecutor, ToolAgentLoop) to the shared factory. The factory
    // also creates and threads the AbortController through ClaudeApiService,
    // matching the legacy behaviour exactly. apiUrl narrowed: the early
    // return at the top of run() guarantees non-null here.
    const { loop, abortController } = await createAgentLoop(
      { ...this.deps, apiUrl: this.deps.apiUrl! },
      {
        agent,
        jobId: options?.jobId,
        taskId,
        taskLabel,
        channelId,
        authToken,
        promptOptions: { jobId: options?.jobId },
      },
    );

    this.abortControllers.set(agentId, abortController);
    this.emittedAssistantTexts.set(agentId, new Set());

    // Wire up events
    this.wireUpEvents(agentId, loop);

    // Store and start
    this.loops.set(agentId, loop);
    this.running.add(agentId);
    if (!options?.silent && !options?.hideUserMessage) {
      this.deps.agentService.update(agentId, { objective: prompt.slice(0, 500) });
    }

    try {
      const resolvedPrompt = resolveAttachedMedia(prompt, this.deps.dataDir, agentId);
      await loop.start(resolvedPrompt, existingMessages.length > 0 ? existingMessages : undefined);
    } catch (err) {
      // Don't report abort errors as failures - they're expected when stop is called
      if (err instanceof Error && err.name === 'AbortError') {
        console.log(`[ToolLoopRunner] Agent ${agentId} was aborted`);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.agentService.update(agentId, { error: msg });
      this.deps.agentService.addMessage(agentId, 'assistant', `Error: ${msg}`);
      this.deps.eventBus.emit('agent:state-change',agentId, 'error', { error: msg });
      this.deps.eventBus.emit('agent:error',agentId, msg);
    } finally {
      this.running.delete(agentId);
      this.abortControllers.delete(agentId);
    }
  }

  async resume(agentId: string, message: string, authToken?: string, senderInfo?: SenderInfo, options?: { silent?: boolean; hideUserMessage?: boolean; actingUserId?: string | null }): Promise<void> {
    this.assertMayDrive(agentId, options?.actingUserId !== undefined ? options.actingUserId : senderInfo?.senderId);
    const loop = this.loops.get(agentId);

    if (loop) {
      this.running.add(agentId);
      if (options?.silent) {
        this.silentAgents.add(agentId);
      } else {
        this.silentAgents.delete(agentId);
        if (!options?.hideUserMessage) {
          this.deps.agentService.update(agentId, { objective: message.slice(0, 500) });
        }
      }
      this.emittedAssistantTexts.set(agentId, new Set());

      // Update auth token if provided (may have refreshed)
      if (authToken) this.authTokens.set(agentId, authToken);

      // Persist and broadcast user message with sender info for multiplayer
      // NOTE: We do NOT push to the in-memory conversation here because ToolAgentLoop.resume()
      // will add the user message via addUserMessage(). We only persist to DB and broadcast.
      // When silent=true or hideUserMessage=true, skip persisting/broadcasting the trigger —
      // the message only needs to reach the in-memory loop, not the agent's visible chat history.
      if (!options?.silent && !options?.hideUserMessage) {
        const metadata = senderInfo ? {
          senderId: senderInfo.senderId,
          senderName: senderInfo.senderName,
          senderEmail: senderInfo.senderEmail,
        } : undefined;
        this.deps.agentService.addMessage(agentId, 'user', message, metadata);
        // Broadcast with sender info so other clients can display correct name
        // senderInfo is required for proper multiplayer identification
        if (senderInfo) {
          this.deps.eventBus.emit('agent:message', agentId, { role: 'user', content: message, senderId: senderInfo.senderId, senderName: senderInfo.senderName }, senderInfo.senderId);
        }
      }

      try {
        const resolvedMessage = resolveAttachedMedia(message, this.deps.dataDir, agentId);
        await loop.resume(resolvedMessage);
      } catch (err) {
        // Don't report abort errors as failures - they're expected when stop is called
        if (err instanceof Error && err.name === 'AbortError') {
          console.log(`[ToolLoopRunner] Agent ${agentId} was aborted during resume`);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.agentService.update(agentId, { error: msg });
        this.deps.agentService.addMessage(agentId, 'assistant', `Error: ${msg}`);
        this.deps.eventBus.emit('agent:state-change',agentId, 'error', { error: msg });
        this.deps.eventBus.emit('agent:error',agentId, msg);
      } finally {
        this.running.delete(agentId);
      }
    } else {
      // No existing loop - start fresh
      return this.run(agentId, message, authToken, senderInfo);
    }
  }

  /**
   * Queue a message to be injected into the agent's running loop.
   * Called when users send messages while the agent is mid-execution.
   *
   * Returns true when a live loop existed and the message was queued onto it;
   * false when no active loop. Callers should fall back to spawning a fresh
   * turn via routeChatMessage so idle-agent chat doesn't silently drop.
   */
  queueMessage(agentId: string, message: string, senderInfo?: SenderInfo): boolean {
    const loop = this.loops.get(agentId);
    if (!loop) {
      console.log(`[ToolLoopRunner] No active loop for agent ${agentId}; caller should spawn a new turn`);
      return false;
    }

    // Prefix with sender name and urgency marker so the agent prioritizes it
    const sender = senderInfo?.senderName || 'User';
    const prefix = `[NEW MESSAGE from ${sender} while you were working - read and adjust your approach]\n`;
    const resolvedMessage = resolveAttachedMedia(`${prefix}${message}`, this.deps.dataDir, agentId);
    loop.queueUserMessage(resolvedMessage);
    console.log(`[ToolLoopRunner] Queued message for agent ${agentId}: ${message.substring(0, 50)}...`);
    return true;
  }

  stop(agentId: string): void {
    // Abort any in-flight API calls first
    const abortController = this.abortControllers.get(agentId);
    if (abortController) {
      abortController.abort();
      this.abortControllers.delete(agentId);
    }

    // Stop the loop
    const loop = this.loops.get(agentId);
    if (loop) {
      loop.stop();
    }
    this.running.delete(agentId);
    this.emittedAssistantTexts.delete(agentId);
    // Reset tool count before clearing the job mapping — any in-flight tools are now dead
    const stoppedJobId = this.activeJobIds.get(agentId);
    if (stoppedJobId && this.deps.onResetToolCount) {
      this.deps.onResetToolCount(stoppedJobId);
    }
    this.activeJobIds.delete(agentId);
  }

  /**
   * Drop every piece of in-memory state this runner holds for the channel —
   * the loop, the cached conversation, auth token, compression bookkeeping,
   * delegated terminal, and the active-job mapping — WITHOUT touching anything
   * persisted.
   *
   * This is what releasing a channel's live resources means (see
   * `ChannelTeardownService`): closing a job frees the compute it was holding,
   * but the conversation is the record of the work and must survive. Callers
   * that genuinely want the history erased use {@link clear}.
   */
  releaseRuntimeState(agentId: string): void {
    // Reset tool count before clearing the job mapping
    const clearedJobId = this.activeJobIds.get(agentId);
    if (clearedJobId && this.deps.onResetToolCount) {
      this.deps.onResetToolCount(clearedJobId);
    }
    this.loops.delete(agentId);
    this.conversations.delete(agentId);
    this.emittedAssistantTexts.delete(agentId);
    this.authTokens.delete(agentId);
    this.compressionInFlight.delete(agentId);
    this.lastAutoUpdateMsgCount.delete(agentId);
    this.delegatedTerminals.delete(agentId);
    this.activeJobIds.delete(agentId);
  }

  /**
   * Release the runtime state AND erase the channel's persisted conversation.
   *
   * Destructive by design — for the paths whose whole purpose is a reset:
   * deleting an agent, `POST /agents/:id/reinitialize`, `POST /agents/:id/restart`,
   * and the no-auth-token fallback of `POST /agents/:id/compress`. Anything that
   * merely stops a channel's live work wants {@link releaseRuntimeState}.
   */
  clear(agentId: string): void {
    this.releaseRuntimeState(agentId);
    // The compression watermark indexes into the conversation we are about to
    // delete, so it is only reset alongside it.
    this.deps.agentService.upsertCompressionState(agentId, {
      lastSummarizedIndex: 0,
      lastMaskingMessageCount: 0,
    });
    this.deps.agentService.clearConversation(agentId);
  }

  /**
   * Compress conversation: summarize into context.md, then replace in-memory messages
   * with a summary + recent messages. Does NOT call this.clear() — the loop, auth token,
   * and abort controller all stay alive.
   */
  async compressConversation(agentId: string, authToken: string): Promise<{ success: boolean; error?: string }> {
    const KEEP_RECENT = 6; // keep last N messages verbatim in the loop

    if (!this.deps.apiUrl) {
      return { success: false, error: 'API URL not configured' };
    }

    const loop = this.loops.get(agentId);

    // Get messages from active loop or fall back to DB
    let messages: { role: string; content: string | unknown }[];
    if (loop) {
      loop.applyObservationMasking(3);
      messages = loop.getMessages();
    } else {
      // Filter out chat-UI-only system rows (workflow status events) before
      // building a compressible message stream — they aren't conversational
      // turns and would crash the Anthropic call downstream.
      messages = toLLMMessages(this.deps.agentService.getMessages(agentId));
    }

    if (messages.length < 4) {
      return { success: false, error: 'Not enough messages to compress' };
    }

    // Split: messages to summarize vs messages to keep verbatim
    const toSummarize = messages.slice(0, Math.max(0, messages.length - KEEP_RECENT));
    const toKeep = messages.slice(Math.max(0, messages.length - KEEP_RECENT));

    // Format messages for summarization (truncate each to 500 chars)
    const formattedHistory = toSummarize.map(m => {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      return `${m.role.toUpperCase()}: ${content.substring(0, 500)}`;
    }).join('\n\n');

    // Read existing context
    let existingContext: string | null = null;
    if (this.deps.fileService) {
      try {
        existingContext = await this.deps.fileService.readAgentContext(agentId);
        if (existingContext) {
          existingContext = existingContext
            .replace(/^#\s+(Worker|Conversation|Agent)\s+Context\s*\n+/i, '')
            .replace(/^_?Last updated:.*_?\s*\n+/i, '')
            .replace(/\n*##\s+Recent Conversation[\s\S]*$/i, '')
            .replace(/\n*##\s+Session Log[\s\S]*?(?=\n##\s|$)/i, '')
            .trim();
          if (!existingContext) existingContext = null;
        }
      } catch {
        // No existing context
      }
    }

    // Summarization prompt — general-purpose for agents that use terminal, SSH, files, chat, etc.
    const summaryPrompt = `Compress this agent's conversation into a structured context file.
The agent uses tools like terminals, SSH, file operations, and chat.

${existingContext ? `EXISTING CONTEXT:\n${existingContext}\n\n---\n\n` : ''}CONVERSATION TO SUMMARIZE:
${formattedHistory}

---

CRITICAL: Output this EXACT markdown structure. Do NOT rename/add/omit sections. Write "None." for empty sections.
${existingContext ? 'Merge existing context with new info. Update outdated data. Do not repeat.\n' : ''}
## Purpose
(Agent's role/job in 1-2 sentences)

## Key Information
(Bullet points: credentials, servers, URLs, configs, paths, technical details discovered)

## Completed Work
(Bullet points: what was accomplished, commands run, files modified)

## Current State
(What the agent is currently doing, active terminals, pending tasks)

## Lessons Learned
(Bullet points: gotchas, errors hit, workarounds found, things to remember)

## Next Steps
(What the agent should do next to continue its task)

Preserve ALL technical details (IPs, ports, domains, commands, paths, credentials info). Under 1500 words.`;

    try {
      const claudeService = new ClaudeApiService(this.deps.apiUrl, authToken);
      const response = await claudeService.callWithTools({
        system: 'You summarize agent conversations concisely while preserving all technical context.',
        messages: [{ role: 'user', content: summaryPrompt }],
        tools: [],
        maxTokens: 3000,
      });

      let summary = '';
      for (const block of response.content) {
        if (block.type === 'text' && 'text' in block) {
          summary += block.text;
        }
      }

      if (!summary) {
        return { success: false, error: 'No summary generated' };
      }

      // Build updated context.md
      const timestamp = new Date().toISOString();
      const contextContent = `# Agent Context\n\n_Last updated: ${timestamp}_\n\n${summary}`;

      // Write to context.md
      if (this.deps.fileService) {
        await this.deps.fileService.writeFile(agentId, 'context.md', contextContent);
      }

      // Replace in-memory messages: summary user message + kept recent messages
      const summaryMessage: Message = {
        role: 'user',
        content: `[System: Context was compressed. ${toSummarize.length} earlier messages were summarized into context.md. Your persistent memory has been updated. Continue with your current task.]`,
      };
      const newMessages: Message[] = [summaryMessage, ...toKeep as Message[]];

      // Update active loop if it exists (agent is running)
      if (loop) {
        loop.replaceMessages(newMessages);

        // Update system prompt so it picks up the new context.md
        if (this.deps.fileService) {
          const newContext = await this.deps.fileService.readAgentContext(agentId);
          if (newContext) {
            const agent = this.deps.agentService.get(agentId);
            const serverDefaultPrompt = this.deps.serverSettingsService.getEffectiveSystemPrompt(agent?.serverId || '');
            const newSystemPrompt = serverDefaultPrompt + `\n\n## Your Persistent Memory (context.md)\n\n${newContext}`;
            loop.updateSystemPrompt(newSystemPrompt);
          }
        }
      }

      // Clear DB messages — only persist the summary message (not the raw kept messages).
      // The kept messages exist in the in-memory loop for the current session.
      // context.md has the full summary for agent knowledge across restarts.
      // Raw kept messages contain internal routing data (group chat context, operator
      // prefixes) that should never be shown in the UI.
      this.deps.agentService.clearConversation(agentId);
      this.deps.agentService.addMessage(agentId, 'user', typeof summaryMessage.content === 'string' ? summaryMessage.content : JSON.stringify(summaryMessage.content));

      // Update in-memory conversation cache (loop still has full kept messages)
      this.conversations.set(agentId, newMessages.map(m => ({ role: m.role, content: m.content })));

      // Reset compression state
      this.deps.agentService.upsertCompressionState(agentId, {
        lastSummarizedIndex: 0,
        totalCompressions: (this.deps.agentService.getCompressionState(agentId)?.totalCompressions || 0) + 1,
        lastCompressionAt: Date.now(),
      });

      console.log(`[ToolLoopRunner] Compressed ${toSummarize.length} messages for agent ${agentId}, kept ${toKeep.length} recent`);
      return { success: true };

    } catch (error) {
      console.error(`[ToolLoopRunner] Failed to compress conversation for ${agentId}:`, error);
      return { success: false, error: String(error) };
    }
  }

  /**
   * Generate an incremental summary: summarize older messages, write to context.md,
   * AND replace in-memory messages so context actually shrinks.
   */
  private async generateIncrementalSummary(agentId: string): Promise<void> {
    if (this.compressionInFlight.has(agentId)) return;

    const loop = this.loops.get(agentId);
    if (!loop) return;

    const authToken = this.authTokens.get(agentId);
    if (!authToken || !this.deps.apiUrl) return;

    const messages = loop.getMessages();
    const KEEP_RECENT = 10;

    // Need at least KEEP_RECENT + 5 messages to have anything worth summarizing
    const summarizeEnd = messages.length - KEEP_RECENT;
    if (summarizeEnd < 5) return;

    const toSummarize = messages.slice(0, summarizeEnd);
    const toKeep = messages.slice(summarizeEnd);

    const formattedWindow = toSummarize
      .map(m => {
        const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        return `${m.role.toUpperCase()}: ${content.substring(0, 500)}`;
      })
      .join('\n\n');

    this.compressionInFlight.add(agentId);

    try {
      const claudeService = new ClaudeApiService(this.deps.apiUrl, authToken);
      const response = await claudeService.callWithTools({
        system: 'You summarize agent activity concisely. Output only the summary, no preamble.',
        messages: [{
          role: 'user',
          content: `Summarize these agent actions in 200-400 words. The agent uses terminals, SSH, file operations, and chat. Focus on: what was attempted, what succeeded/failed, key technical findings, current state.\n\n${formattedWindow}`,
        }],
        tools: [],
        maxTokens: 1000,
      });

      let summary = '';
      for (const block of response.content) {
        if (block.type === 'text' && 'text' in block) {
          summary += block.text;
        }
      }

      if (!summary) {
        console.warn(`[ToolLoopRunner] Incremental summary returned empty for ${agentId}`);
        return;
      }

      // Write summary to context.md
      if (this.deps.fileService) {
        let existing = '';
        try {
          existing = await this.deps.fileService.readAgentContext(agentId) || '';
        } catch { /* no existing context */ }

        const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
        const logEntry = `\n### ${timestamp}\n${summary}\n`;

        let updatedContext: string;
        if (existing.includes('## Session Log')) {
          updatedContext = existing.replace(
            /(## Session Log\n)/,
            `$1${logEntry}`
          );
        } else {
          updatedContext = existing.trimEnd() + `\n\n## Session Log\n${logEntry}`;
        }
        await this.deps.fileService.writeFile(agentId, 'context.md', updatedContext);

        // Update the loop's system prompt so it has the new context.md
        const agent = this.deps.agentService.get(agentId);
        const serverDefaultPrompt = this.deps.serverSettingsService.getEffectiveSystemPrompt(agent?.serverId || '');
        const newSystemPrompt = serverDefaultPrompt + `\n\n## Your Persistent Memory (context.md)\n\n${updatedContext}`;
        loop.updateSystemPrompt(newSystemPrompt);
      }

      // Replace in-memory messages: summary + kept recent messages
      const summaryMessage: Message = {
        role: 'user',
        content: `[System: ${toSummarize.length} older messages were summarized into context.md. Continue with your current task.]`,
      };
      const newMessages: Message[] = [summaryMessage, ...toKeep];
      loop.replaceMessages(newMessages);

      // Update DB: clear old messages, persist new set
      this.deps.agentService.clearConversation(agentId);
      for (const msg of newMessages) {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        this.deps.agentService.addMessage(agentId, msg.role, content);
      }
      this.conversations.set(agentId, newMessages.map(m => ({ role: m.role, content: m.content })));

      this.deps.agentService.upsertCompressionState(agentId, {
        lastSummarizedIndex: 0, // Reset since messages were replaced
        totalCompressions: (this.deps.agentService.getCompressionState(agentId)?.totalCompressions || 0) + 1,
        lastCompressionAt: Date.now(),
      });

      console.log(`[ToolLoopRunner] Incremental summary: compressed ${toSummarize.length} messages for ${agentId}, kept ${toKeep.length} recent`);
    } catch (error) {
      console.error(`[ToolLoopRunner] Incremental summary failed for ${agentId}:`, error);
    } finally {
      this.compressionInFlight.delete(agentId);
    }
  }

  /**
   * Auto-update context.md when an agent session ends.
   * Extracts a short summary of what was accomplished and appends it.
   */
  private async autoUpdateContextOnSessionEnd(agentId: string): Promise<void> {
    const authToken = this.authTokens.get(agentId);
    if (!authToken || !this.deps.apiUrl || !this.deps.fileService) return;

    // Try to get messages from the loop first, fall back to DB
    const loop = this.loops.get(agentId);
    let assistantTexts: string[] = [];

    if (loop) {
      const messages = loop.getMessages();
      if (messages.length < 4) return;

      for (let i = messages.length - 1; i >= 0 && assistantTexts.length < 20; i--) {
        const msg = messages[i];
        if (msg.role === 'assistant') {
          const text = typeof msg.content === 'string'
            ? msg.content
            : Array.isArray(msg.content)
              ? (msg.content as any[]).filter(b => b.type === 'text').map(b => b.text || '').join(' ')
              : '';
          if (text.trim()) {
            assistantTexts.push(text.substring(0, 300));
          }
        }
      }
    } else {
      // Fallback: read from DB
      const dbMessages = this.deps.agentService.getMessages(agentId);
      if (dbMessages.length < 4) return;

      for (let i = dbMessages.length - 1; i >= 0 && assistantTexts.length < 20; i--) {
        const msg = dbMessages[i];
        if (msg.role === 'assistant' && msg.content.trim()) {
          assistantTexts.push(msg.content.substring(0, 300));
        }
      }
    }

    if (assistantTexts.length < 2) return;

    try {
      const claudeService = new ClaudeApiService(this.deps.apiUrl, authToken);
      const response = await claudeService.callWithTools({
        system: 'You are a concise summarizer. Output only bullet points, no preamble.',
        messages: [{
          role: 'user',
          content: `Extract 2-5 bullet points of what this agent accomplished in this session. Be specific about actions taken and outcomes. If nothing notable happened, respond with "No notable updates."\n\nAgent messages (most recent first):\n${assistantTexts.join('\n---\n')}`,
        }],
        tools: [],
        maxTokens: 500,
      });

      let summary = '';
      for (const block of response.content) {
        if (block.type === 'text' && 'text' in block) {
          summary += block.text;
        }
      }

      if (!summary || summary.includes('No notable updates')) return;

      // Append to context.md under ## Session Log
      let existing = '';
      try {
        existing = await this.deps.fileService.readAgentContext(agentId) || '';
      } catch { /* no existing context */ }

      const timestamp = new Date().toISOString().replace('T', ' ').substring(0, 19);
      const logEntry = `\n### ${timestamp} (auto)\n${summary}\n`;

      let updatedContext: string;
      if (existing.includes('## Session Log')) {
        updatedContext = existing.replace(
          /(## Session Log\n)/,
          `$1${logEntry}`
        );
      } else {
        updatedContext = existing.trimEnd() + `\n\n## Session Log\n${logEntry}`;
      }

      await this.deps.fileService.writeFile(agentId, 'context.md', updatedContext);
      console.log(`[ToolLoopRunner] Auto-updated context.md for ${agentId} on session end`);
    } catch (error) {
      console.warn(`[ToolLoopRunner] Auto-update context.md failed for ${agentId}:`, error);
    }
  }

  private wireUpEvents(agentId: string, loop: ToolAgentLoop): void {
    const { eventBus } = this.deps;
    const agentService = this.deps.agentService;

    // Tool events (skip broadcast+persistence for silent group chat responds)
    loop.on('tool:start', (toolCall: ToolCall) => {
      // Notify ActivityMonitor of tool activity
      if (this.deps.activityMonitor) {
        this.deps.activityMonitor.onActivity(agentId);
      }

      if (this.silentAgents.has(agentId)) return;
      eventBus.emit('agent:tool-start', agentId, { name: toolCall.name, input: toolCall.input });
      const msg = agentService.addMessage(agentId, 'assistant', '', { toolName: toolCall.name, toolInput: toolCall.input });
      // Track message ID so tool:end can update it with the result
      this.pendingToolMessages.set(`${agentId}:${toolCall.name}:${toolCall.id}`, msg.id);
    });

    loop.on('tool:end', (toolCall: ToolCall, result: ToolResult) => {
      // Notify ActivityMonitor of continued tool activity
      if (this.deps.activityMonitor) {
        this.deps.activityMonitor.onActivity(agentId);
      }

      if (this.silentAgents.has(agentId)) return;
      eventBus.emit('agent:tool-end', agentId, { name: toolCall.name }, result);
      // Persist tool result to the matching tool:start message
      const key = `${agentId}:${toolCall.name}:${toolCall.id}`;
      const messageId = this.pendingToolMessages.get(key);
      if (messageId) {
        this.pendingToolMessages.delete(key);
        agentService.updateMessageMetadata(messageId, {
          toolResult: {
            success: result.success,
            output: result.output,
            error: result.error,
            exitCode: result.exitCode,
            summary: result.summary,
          },
        });
      }
    });

    // Server-side tool events (Claude's built-in tools like web_search)
    loop.on('server_tool:used', (toolName: string, input: Record<string, unknown>, result: unknown) => {
      if (this.silentAgents.has(agentId)) return;
      eventBus.emit('agent:server-tool', agentId, toolName, input, result);
    });

    // Claude events
    // Keep server-side dedup as a safety net for any upstream regressions.
    // Silent agents: skip ALL broadcasts and persistence — only keep in-memory conversation
    // so the loop has context, but nothing leaks to the agent's 1:1 chat view.
    loop.on('claude:thinking', (text: string, costInfo?: { costCents: number; balanceCents: number; inputTokens?: number; outputTokens?: number }) => {
      if (!this.shouldEmitAssistantText(agentId, text)) return;
      if (!this.silentAgents.has(agentId)) {
        const costMeta = costInfo?.costCents ? { costCents: costInfo.costCents, inputTokens: costInfo.inputTokens, outputTokens: costInfo.outputTokens } : undefined;
        eventBus.emit('agent:thinking', agentId, text, costInfo?.costCents, costInfo?.inputTokens, costInfo?.outputTokens);
        agentService.addMessage(agentId, 'assistant', text, { isThinking: true, ...costMeta });
      }
      const conv = this.conversations.get(agentId) || [];
      conv.push({ role: 'assistant', content: text });
      this.conversations.set(agentId, conv);
    });

    loop.on('claude:response', (text: string, costInfo?: { costCents: number; balanceCents: number; inputTokens?: number; outputTokens?: number }) => {
      if (!this.shouldEmitAssistantText(agentId, text)) return;
      // Always emit for EventEmitter listeners (e.g. GroupChatService)
      this.events.emit('agent:response', agentId, text);
      if (!this.silentAgents.has(agentId)) {
        const costMeta = costInfo?.costCents ? { costCents: costInfo.costCents, inputTokens: costInfo.inputTokens, outputTokens: costInfo.outputTokens } : undefined;
        eventBus.emit('agent:response', agentId, text, costInfo?.costCents, costInfo?.inputTokens, costInfo?.outputTokens);
        eventBus.emit('agent:chunk', agentId, text);
        agentService.addMessage(agentId, 'assistant', text, costMeta);
      }
      const conv = this.conversations.get(agentId) || [];
      conv.push({ role: 'assistant', content: text });
      this.conversations.set(agentId, conv);
    });

    // State events (skip for silent group chat responds — don't change agent status)
    loop.on('state:running', () => {
      if (this.silentAgents.has(agentId)) return;
      eventBus.emit('agent:state-change', agentId, 'running');
    });

    loop.on('state:waiting_for_user', (question: string, reason?: string, delegatedTerminalId?: string | null) => {
      if (this.silentAgents.has(agentId)) return;
      // Track which terminal the agent delegated to (for CC hook matching)
      if (delegatedTerminalId) {
        this.delegatedTerminals.set(agentId, delegatedTerminalId);
      }
      // Set currentNodeType to 'ask' only when there's an explicit question (ask_user tool).
      // Empty question means end_turn (agent just finished talking) — not "needs help".
      agentService.update(agentId, { currentNodeType: question ? 'ask' : null });
      eventBus.emit('agent:state-change', agentId, 'waiting_for_user', { question, reason });
      eventBus.emit('agent:done', agentId);

      // Auto-update context.md when enough messages have accumulated since last update.
      // The loop pauses (not stops) on every user turn, so this is the primary trigger
      // for conversational agents that never call task_complete.
      const currentMsgCount = loop.getMessages().length;
      const lastUpdateAt = this.lastAutoUpdateMsgCount.get(agentId) || 0;
      if (currentMsgCount - lastUpdateAt >= 6) {
        this.lastAutoUpdateMsgCount.set(agentId, currentMsgCount);
        this.autoUpdateContextOnSessionEnd(agentId).catch(err => {
          console.warn(`[ToolLoopRunner] Auto-update context on pause failed:`, err);
        });
      }
    });

    loop.on('state:waiting_for_choice', (choiceInfo) => {
      if (this.silentAgents.has(agentId)) return;
      eventBus.emit('agent:state-change', agentId, 'waiting_for_choice', choiceInfo);
      eventBus.emit('agent:done', agentId);
    });

    loop.on('state:waiting_for_credentials' as any, (credentialInfo: { requestId: string; domain: string; isLogin?: boolean; hint?: string }) => {
      if (this.silentAgents.has(agentId)) return;
      eventBus.emit('agent:state-change', agentId, 'waiting_for_credentials', credentialInfo);
      eventBus.emit('agent:done', agentId);
    });

    loop.on('state:complete', (summary: string) => {
      if (this.silentAgents.has(agentId)) return;
      agentService.update(agentId, { result: summary });
      eventBus.emit('agent:state-change', agentId, 'complete', { summary });
      eventBus.emit('agent:done', agentId);
    });

    loop.on('state:error', (error: string) => {
      if (this.silentAgents.has(agentId)) return;
      agentService.update(agentId, { error });
      agentService.addMessage(agentId, 'assistant', `Error: ${error}`);
      eventBus.emit('agent:state-change', agentId, 'error', { error });
      eventBus.emit('agent:error', agentId, error);
    });

    loop.on('state:usage_limit' as any, (details: import('@runhq/server-runtime').CreditLimitDetails) => {
      if (this.silentAgents.has(agentId)) return;
      // Persist with structured metadata so the rich bubble renders after refresh too,
      // not just on the live WebSocket event. Content field is a plain-text fallback.
      agentService.addMessage(agentId, 'assistant', details.message, { usageLimitInfo: details });
      eventBus.emit('agent:state-change', agentId, 'usage_limit', details);
      eventBus.emit('agent:error', agentId, details.message);
    });

    // Proactive compression at 80% — summarize + replace messages before hitting the limit
    loop.on('context:compress_proactive', (info: { percentUsed: number }) => {
      if (this.compressionInFlight.has(agentId)) return;
      console.log(`[ToolLoopRunner] Proactive compression triggered for ${agentId} at ${info.percentUsed}%`);
      this.generateIncrementalSummary(agentId).catch(err => {
        console.error(`[ToolLoopRunner] Proactive compression failed:`, err);
      });
    });

    // Emergency compression when Claude API returns "too long" error
    loop.on('context:needs_compression', async (info: { errorMessage: string }) => {
      if (this.compressionInFlight.has(agentId)) {
        console.log(`[ToolLoopRunner] Compression already in flight for ${agentId}, skipping`);
        return;
      }

      const authToken = this.authTokens.get(agentId);
      if (!authToken) {
        console.error(`[ToolLoopRunner] No auth token for auto-compression of ${agentId}`);
        // Emergency fallback: truncate to last 6 messages so the loop can resume
        const messages = loop.getMessages();
        if (messages.length > 6) {
          const kept = messages.slice(-6);
          loop.replaceMessages([
            { role: 'user', content: '[System: Emergency context truncation — earlier messages were dropped to fit within limits. Check context.md for history.]' },
            ...kept,
          ]);
          console.log(`[ToolLoopRunner] Emergency truncation for ${agentId}: ${messages.length} -> ${kept.length + 1} messages`);
          loop.resume('[System] Context was truncated. Continue your task.');
        }
        return;
      }

      console.log(`[ToolLoopRunner] Auto-compressing conversation for ${agentId} due to: ${info.errorMessage}`);
      this.compressionInFlight.add(agentId);

      try {
        const result = await this.compressConversation(agentId, authToken);
        if (result.success) {
          // Resume the loop — messages were already replaced in compressConversation
          loop.resume('[System] Context compressed. Your persistent memory (context.md) has been updated. Continue your task.');
        } else {
          // Compression failed — try emergency truncation as fallback
          console.warn(`[ToolLoopRunner] Compression failed for ${agentId}, attempting emergency truncation`);
          const messages = loop.getMessages();
          if (messages.length > 6) {
            const kept = messages.slice(-6);
            loop.replaceMessages([
              { role: 'user', content: '[System: Emergency context truncation — compression failed, earlier messages were dropped.]' },
              ...kept,
            ]);
            loop.resume('[System] Context was truncated due to compression failure. Continue your task.');
          } else {
            eventBus.emit('agent:error', agentId, `Auto-compression failed: ${result.error}`);
          }
        }
      } catch (err) {
        console.error(`[ToolLoopRunner] Auto-compression error:`, err);
        eventBus.emit('agent:error', agentId, `Auto-compression error: ${err}`);
      } finally {
        this.compressionInFlight.delete(agentId);
      }
    });

    // Handle observation masking events for logging
    loop.on('context:observation_masked', (info: { maskedCount: number; messageCount: number }) => {
      console.log(`[ToolLoopRunner] Observation masking for ${agentId}: masked ${info.maskedCount} items across ${info.messageCount} messages`);
    });

    // Lifecycle
    loop.on('loop:stop', (reason: string) => {
      this.running.delete(agentId);
      this.silentAgents.delete(agentId);
      this.emittedAssistantTexts.delete(agentId);
      if (reason === 'complete') {
        eventBus.emit('agent:done', agentId);
      }
      this.events.emit('agent:done', agentId);

      // Auto-update context.md on non-error stops (fire-and-forget)
      if (reason !== 'error') {
        this.autoUpdateContextOnSessionEnd(agentId).catch(err => {
          console.warn(`[ToolLoopRunner] Auto-update context on session end failed:`, err);
        });
      }
    });
  }

  private shouldEmitAssistantText(agentId: string, text: string): boolean {
    const normalized = text
      .replace(/\u200b/g, '')
      .trim()
      .replace(/\s+/g, ' ');

    if (!normalized) return false;

    let emitted = this.emittedAssistantTexts.get(agentId);
    if (!emitted) {
      emitted = new Set<string>();
      this.emittedAssistantTexts.set(agentId, emitted);
    }

    if (emitted.has(normalized)) {
      console.log(`[ToolLoopRunner] Skipping duplicate assistant text for ${agentId}: "${normalized.substring(0, 80)}..."`);
      return false;
    }

    emitted.add(normalized);
    return true;
  }

  // =========================================================================
  // Monitoring (delegated to MonitoringService)
  // =========================================================================

  rescheduleMonitoring(agentId: string): void {
    this.deps.monitoringService?.rescheduleMonitoring(agentId);
  }

  async triggerMonitoring(agentId: string, authToken?: string): Promise<void> {
    if (!this.deps.monitoringService) throw new Error('MonitoringService not configured');
    return this.deps.monitoringService.triggerMonitoring(agentId, authToken);
  }

  cleanupMonitoring(agentId: string): void {
    this.deps.monitoringService?.cleanupMonitoring(agentId);
  }
}
