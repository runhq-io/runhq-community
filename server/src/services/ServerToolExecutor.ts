/**
 * Server Tool Executor
 *
 * Dispatches tool calls to server-side services (terminal, files, SSH).
 * Implements the ToolExecutor interface from @runhq/server-runtime.
 */

import type { AgentService } from './AgentService.js';
import type { JobService } from './JobService.js';
import type { TodoService } from './CanonicalTaskExecutionStateService.js';
import type { Config } from '../config.js';
import type { TaskStore } from '../edition/contracts.js';
import type { TerminalService } from './TerminalService.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';
import type { FileService } from './FileService.js';
import type { SSHService } from './SSHService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { ActivityLogEntry } from '@runhq/server-protocol';
import { isOpenStatus, isDeployedStatus, isStatusRegression } from '@runhq/server-protocol';
import type { WorkflowService } from '../workflow/service.js';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import type { WorkflowEngineRef } from '../workflow/executors/base.js';
import { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';
import {
  type ClaudeService,
  type ToolResult,
  type ToolExecutor,
} from '@runhq/server-runtime';
import { handleModifyWorkflow } from '../workflow/modifyWorkflowTool.js';
import { handleInspectWorkflow } from '../workflow/inspectWorkflowTool.js';
import type { WorkflowEditTarget } from '../workflow/editTarget.js';
import type { ActiveLoopHandle } from '../workflow/engine.js';
import { handleAskUser, buildAskUserMessage, type AskUserInput } from '../workflow/tools/askUser.js';
import type { WorktreeAccessGuard } from './WorktreeAccessGuard.js';

// ============================================================================
// Helpers
// ============================================================================

// Escape special regex characters
export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Strip ANSI escape codes from terminal output
export function stripAnsi(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
            .replace(/\x1b\][^\x07]*\x07/g, '')  // OSC sequences
            .replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, ''); // DCS, SOS, PM, APC
}

export function mimeFromExt(ext: string): string {
  const map: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp',
  };
  return map[ext] || 'image/png';
}

// ============================================================================
// Server Tool Executor
// ============================================================================

export class ServerToolExecutor implements ToolExecutor {
  constructor(
    private agentId: string,
    private jobId: string | null,
    private deps: {
      terminalService?: TerminalService;
      terminalSessionManager?: TerminalSessionManager;
      fileService?: FileService;
      sshService?: SSHService;
      agentService: AgentService;
      config: Config;
      jobService?: JobService;
      todoService?: TodoService;
      canonicalTaskApi?: TaskStore;
      eventBus?: ServerEventBus;
      onInstanceCreated?: (agentId: string, instance: { instanceId: string; modalityType: string; label: string; state: Record<string, unknown> }) => void;
      claudeService?: ClaudeService;
      onDeclareRunning?: (jobId: string, reason: string, heartbeatMs?: number) => void;
      onSetJobStatus?: (jobId: string, status: string, summary: string) => void;
      mcpClientManager?: import('./MCPClientManager.js').MCPClientManager;
      /** WorkflowService — required for graph mutation tools. */
      workflowService?: WorkflowService;
      /** Run ID of the current workflow run — stamped on workflow.graph.mutated events. */
      runId?: string;
      /** ID of the currently-executing workflow node — used to guard self-deletion. */
      currentNodeId?: string;
      /** Posts a message to the job's chat channel (for destructive-op confirmation prompts). */
      chatPoster?: AgentChatPoster;
      /** WorkflowEngine reference — used for active-loop confirmation and event emission. */
      engine?: WorkflowEngineRef;
      /**
       * Typed destructive-op approval store. When wired, destructive
       * modify_workflow batches are gated on an explicit
       * approve/reject decision recorded via
       * POST /api/workflow-approvals/:token rather than the agent
       * interpreting a free-text chat reply. Optional — when absent the
       * handler falls back to the legacy free-text await.
       */
      approvalStore?: import('../workflow/destructiveOpApproval.js').PendingApprovalStore;
      /**
       * Deny-glob guard (Task 12). When wired, `read_project_file` /
       * `list_project_files` / `write_project_file` / `append_to_project_file`
       * check the requested path against the job's project Worktree Access
       * Rules before touching `fileService` — closing the same gap the File
       * workflow node and its agentic file_* tools close. No-op for
       * trusted/native jobs or when rules are disabled.
       *
       * Task 12 fix pass: project-scope search/find tools (`find_files` /
       * `search_files` with `scope: 'project'`, plus `find_project_files` /
       * `search_project`) don't reject the call — they SILENTLY FILTER denied
       * entries out of the result set via `accessGuard.isDenied` (see
       * `filterDeniedResults` below), since a search returning "some matches,
       * minus the ones you can't see" is the correct contract, not an error.
       */
      accessGuard?: WorktreeAccessGuard;
      /**
       * Option B — sandboxed file ops. When wired, a CONFINED (untrusted) job's
       * project-file tools run their fs op INSIDE the job's bwrap confinement
       * (same view as the PTY) instead of being denied by
       * `accessGuard.assertFileToolsPermitted` (Option A). Trusted jobs are
       * unaffected (they use `fileService` directly). Absent → Option A fallback.
       */
      sandboxedFileOps?: import('./SandboxedFileOps.js').SandboxedFileOps;
      /**
       * Surface-scoped dispatch handlers for tools that are not part of the
       * universal registry — e.g. workflow-node-local tools (terminal_run
       * pre-bound to a specific terminalId, file_read pre-bound to a sandbox
       * root, `route(edgeId)` with a per-run edge enum).
       *
       * Checked FIRST in `execute()` — additional handlers shadow universal
       * tool names by design. This lets workflow-node executors expose a
       * `terminal_run` that pre-binds terminalId+cwd while still using the
       * intuitive tool name the LLM expects, without colliding entries in
       * the loop's tool list. Callers that want the universal tool simply
       * omit it from `additionalToolHandlers`.
       */
      additionalToolHandlers?: ReadonlyMap<string, (input: Record<string, unknown>) => Promise<ToolResult>>;
      /** Workflow edit target — when supplied, preferred over job-mode construction in modify_workflow dispatch. */
      target?: WorkflowEditTarget;
      /** Active-loop handle used by destructive-op confirmation. Template mode supplies this directly. */
      awaiter?: ActiveLoopHandle;
      /** Editor chat channel id — required when target.kind === 'template'. */
      editorChannelId?: string;
      /**
       * Resolver for the awaiter — called lazily at modify_workflow dispatch
       * time. Preferred over `awaiter` when both are absent, allowing AgentRun
       * to wire the handle after loop construction without a forward-reference.
       */
      awaiterResolver?: () => ActiveLoopHandle | null;
      /**
       * Existing Secret Variable NAMES for the workflow's project — forwarded
       * to `modify_workflow` so successful applies warn about referenced
       * secrets that don't exist (see ModifyWorkflowHandlerDeps.listSecretNames).
       */
      listSecretNames?: () => readonly string[];
    }
  ) {
    this.target = deps.target;
    this.awaiter = deps.awaiter;
    this.editorChannelId = deps.editorChannelId;
    this.awaiterResolver = deps.awaiterResolver;
  }

  private readonly target?: WorkflowEditTarget;
  private readonly awaiter?: ActiveLoopHandle;
  private readonly editorChannelId?: string;
  private readonly awaiterResolver?: () => ActiveLoopHandle | null;

  /**
   * Per-turn ask-XOR-build structural guard.
   *
   * Set to `true` while `ask_user` is blocking on `awaitNextUserMessage`.
   * `modify_workflow` checks this flag and rejects if it is set — the model
   * emitted both tools in the same response batch, which runs them in
   * parallel (both are 'pure' resource group in ToolAgentLoop). Rejecting
   * `modify_workflow` surfaces an explicit error back to the model rather
   * than silently building a graph the user hasn't parameterised yet.
   *
   * The flag resets to `false` after `ask_user` resolves (user replied or
   * run aborted), so the NEXT turn's `modify_workflow` call is unblocked.
   */
  private _askUserInFlight = false;

  private get taskReadService(): WorkspaceTaskReadService | null {
    if (!this.deps.todoService || !this.deps.canonicalTaskApi) return null;
    return new WorkspaceTaskReadService(
      this.deps.config,
      this.deps.canonicalTaskApi,
      this.deps.todoService,
      this.deps.jobService,
      this.deps.eventBus,
    );
  }

  private get canonicalTaskApi(): TaskStore | null {
    if (!this.deps.todoService) return null;
    return this.deps.canonicalTaskApi ?? null;
  }

  private toActivityEntryFromCanonicalComment(comment: { id: string; taskId: string; content: string; createdById?: string | null; createdByName?: string | null; createdAt: string; attachments?: any[] | null }) {
    return {
      id: comment.id,
      todoId: comment.taskId,
      type: 'comment' as const,
      content: comment.content,
      attachments: (comment.attachments ?? []).map((attachment) => ({
        filename: attachment.storageKey?.split('/').pop() || attachment.id,
        mimeType: attachment.mimeType,
        originalName: attachment.originalName ?? undefined,
        storageProvider: attachment.storageProvider,
        storageKey: attachment.storageKey,
        canonicalAttachmentId: attachment.id,
        url: attachment.url ?? null,
      })),
      createdBy: comment.createdById ?? null,
      createdByName: comment.createdByName ?? null,
      createdAt: Date.parse(comment.createdAt),
    };
  }

  private toActivityEntryFromCanonicalActivity(entry: { id: string; taskId: string; type: string; content?: string | null; metadata?: Record<string, unknown> | null; createdById?: string | null; createdByName?: string | null; createdAt: string }) {
    return {
      id: entry.id,
      todoId: entry.taskId,
      type: entry.type as any,
      content: entry.content ?? null,
      metadata: entry.metadata ?? null,
      createdBy: entry.createdById ?? null,
      createdByName: entry.createdByName ?? null,
      createdAt: Date.parse(entry.createdAt),
    };
  }

  private async readTask(taskId: string) {
    if (!this.taskReadService) return null;
    return this.taskReadService.get(taskId);
  }

  /**
   * Resolve the projectId for the current job. The terminal session manager
   * uses this to route PTY spawns through the per-project filesystem sandbox
   * when the project has it enabled.
   */
  private resolveProjectId(): string | undefined {
    if (!this.jobId || !this.deps.jobService) return undefined;
    return this.deps.jobService.get(this.jobId)?.projectId ?? undefined;
  }

  private async getTaskForMutation(taskId: string) {
    const task = await this.readTask(taskId);
    if (!task || !this.deps.todoService) return { task: null, executionState: null };
    const executionState = task.canonicalTaskId
      ? this.deps.todoService.getCanonicalTaskExecutionState(task.id)
        ?? this.deps.todoService.getCanonicalTaskExecutionState(task.canonicalTaskId)
      : null;
    return { task, executionState };
  }

  async execute(toolName: string, input: Record<string, unknown>): Promise<ToolResult> {
    try {
      // Surface-scoped tools first — they shadow universal tool names by
      // design so workflow-node executors can pre-bind context (terminalId,
      // sandbox root) without colliding tool-list entries. See the
      // constructor's additionalToolHandlers comment.
      const handler = this.deps.additionalToolHandlers?.get(toolName);
      if (handler) {
        return await handler(input);
      }

      // MCP tools (namespaced as mcp__{server}__{tool})
      if (this.deps.mcpClientManager?.isMCPToolCall(toolName)) {
        try {
          const result = await this.deps.mcpClientManager.executeTool(this.agentId, toolName, input);
          return { success: true, message: result };
        } catch (err) {
          return { success: false, error: `MCP tool error: ${err instanceof Error ? err.message : String(err)}` };
        }
      }

      // Terminal tools
      if (toolName === 'terminal_run') {
        return await this.executeTerminalRunTool(input);
      }
      if (toolName === 'terminal_open') {
        return await this.executeTerminalOpenTool(input);
      }
      if (toolName === 'terminal_write') {
        return await this.executeTerminalWriteTool(input);
      }
      if (toolName === 'terminal_read') {
        return await this.executeTerminalReadTool(input);
      }
      if (toolName === 'terminal_key') {
        return await this.executeTerminalKeyTool(input);
      }
      if (toolName === 'terminal_close') {
        return await this.executeTerminalCloseTool(input);
      }
      if (toolName === 'terminal_list') {
        return await this.executeTerminalListTool(input);
      }

      // SSH tools
      if (toolName.startsWith('ssh_')) {
        return await this.executeSSHTool(toolName, input);
      }

      // File tools
      if (['write_file', 'read_file', 'list_files', 'delete_file', 'find_files', 'search_files'].includes(toolName)) {
        // Option A (fail closed): host-process file tools are DENIED for a
        // confined (untrusted) agent — the server process is unsandboxed and
        // TOCTOU-racy in pure Node. The agent must do file I/O through the
        // race-safe bwrap PTY. (Follow-up B routes these through bwrap.)
        this.deps.accessGuard?.assertFileToolsPermitted(this.jobId);
        return await this.executeFileTool(toolName, input);
      }

      // Project file tools
      if (['read_project_file', 'list_project_files', 'write_project_file', 'append_to_project_file'].includes(toolName)) {
        // Option B: a confined job runs the op INSIDE its bwrap sandbox.
        const confined = this.tryConfinedFileTool(toolName, input);
        if (confined) return confined;
        // Option A fallback: confined but no sandboxed path wired → deny.
        this.deps.accessGuard?.assertFileToolsPermitted(this.jobId);
        return await this.executeProjectFileTool(toolName, input);
      }

      // User interaction tools
      if (toolName === 'ask_user') {
        // Workflow context: when engine + chatPoster + runId are wired, route
        // to the blocking handler that posts the question and awaits the user's
        // chat reply via activeLoop.awaitNextUserMessage — same primitive
        // modify_workflow uses for destructive-op confirmation. The LLM
        // receives { userReply, question } in the same tool turn and can
        // continue reasoning without an external resume.
        //
        // Legacy CLI-agent context (no workflow engine wired): fall back to
        // the existing `waitingForUser: true` pause signal that ToolAgentLoop
        // consumes to halt the loop for an external chat-resume dance.
        // Resolve the blocking active-loop handle the SAME way
        // modify_workflow's destructive-op confirmation does (see the
        // `awaiter: this.awaiter ?? this.awaiterResolver?.()` dispatch
        // below): prefer the workflow engine's active loop, but fall back
        // to the design-loop awaiter. The job-scoped DESIGN loop
        // (sendJobDesignMessage) has NO engine — the old engine-only gate
        // silently dropped the question, so the user saw the agent's
        // preamble, never the question, and the build stalled forever.
        // jobId doubles as the synthetic runId in the design loop
        // (editTarget.runId = jobId), exactly as modify_workflow uses it.
        const askActiveLoop =
          (this.deps.engine?.getActiveLoop?.(this.jobId ?? '') as
            | { awaitNextUserMessage(jobId: string): Promise<string> }
            | undefined) ??
          (this.awaiter as { awaitNextUserMessage?(jobId: string): Promise<string> } | undefined) ??
          (this.awaiterResolver?.() as { awaitNextUserMessage?(jobId: string): Promise<string> } | null | undefined) ??
          undefined;
        if (
          this.deps.chatPoster &&
          this.jobId &&
          askActiveLoop &&
          typeof askActiveLoop.awaitNextUserMessage === 'function'
        ) {
          // Per-turn ask-XOR-build guard: mark ask_user in-flight so that
          // a concurrent modify_workflow call in the same tool batch is
          // rejected before it builds an unparameterised graph.
          this._askUserInFlight = true;
          try {
            const out = await handleAskUser(input as { question: string; reason?: string; options?: string[] }, {
              jobId: this.jobId,
              runId: this.deps.runId ?? this.jobId,
              agentId: this.agentId,
              chatPoster: this.deps.chatPoster,
              activeLoop: askActiveLoop as { awaitNextUserMessage(jobId: string): Promise<string> },
            });
            return { success: true, output: JSON.stringify(out) };
          } finally {
            this._askUserInFlight = false;
          }
        }

        // No awaiter (legacy run-incapable ToolLoopRunner, or any job with no
        // engine/awaiter wired): the loop pauses via `waitingForUser` and
        // resumes on the user's next chat message. CRITICAL: post the question
        // FIRST so it is NEVER silently dropped. Before this, the legacy path
        // returned a bare `{ success:true, waitingForUser:true }` and the
        // question survived only as invisible tool-call metadata — the user
        // saw the agent stop with no question and no way to answer.
        // Uses the SAME builder as the
        // design-loop handler so the rich question UI (options → choiceRequest
        // buttons, questions[] → wizard) renders identically.
        const built = buildAskUserMessage(input as unknown as AskUserInput);
        if ('error' in built) {
          return { success: false, error: built.error };
        }
        let posted = false;
        if (this.deps.chatPoster && this.jobId) {
          try {
            posted = this.deps.chatPoster.post({
              jobId: this.jobId,
              agentId: this.agentId,
              message: built.message,
              ...(built.metadata ? { metadata: built.metadata } : {}),
            });
          } catch (err) {
            console.warn('[ServerToolExecutor] ask_user chatPoster.post failed:', err);
          }
        }
        // The legacy ToolLoopRunner wires no chatPoster but always has
        // agentService. Post directly to the agent's conversation store (the
        // store the job panel renders) and broadcast for live clients.
        if (!posted && this.agentId) {
          try {
            this.deps.agentService.addMessage(this.agentId, 'assistant', built.message, built.metadata);
            this.deps.eventBus?.emit('agent:message', this.agentId, {
              role: 'assistant',
              content: built.message,
              senderId: this.agentId,
              senderName: this.deps.agentService.get(this.agentId)?.name ?? 'Agent',
              ...(built.metadata ? { metadata: built.metadata } : {}),
            });
            posted = true;
          } catch (err) {
            console.warn('[ServerToolExecutor] ask_user fallback post failed:', err);
          }
        }
        if (!posted) {
          // Genuinely headless (no chat surface at all) — nothing to ask.
          console.warn('[ServerToolExecutor] ask_user: no chat surface to post the question (headless job)');
        }
        return { success: true, waitingForUser: true };
      }

      if (toolName === 'ask_choice') {
        return {
          success: true,
          choiceRequest: {
            question: input.question as string,
            options: input.options as string[],
            context: input.context as string | undefined,
            allowCustom: input.allowCustom !== false,
          },
        };
      }

      if (toolName === 'task_complete') {
        return {
          success: true,
          completed: true,
          summary: input.summary as string,
        };
      }

      if (toolName === 'stop_chat') {
        // Track which terminal the agent was last using before pausing,
        // so the CC hook only resumes for output from that specific terminal
        const sessions = this.deps.terminalSessionManager?.getSessionsForAgent(this.agentId) ?? [];
        const lastActive = sessions
          .filter(s => s.detectedCli)
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
        return {
          success: true,
          stopped: true,
          delegatedTerminalId: lastActive?.id ?? null,
        };
      }

      if (toolName === 'job_status') {
        return await this.executeJobStatusTool(input);
      }

      // Memory tools
      if (toolName === 'remember') {
        return await this.executeRememberTool(input);
      }

      if (toolName === 'forget') {
        return await this.executeForgetTool(input);
      }

      // Task management tools (file-based)
      if (toolName === 'add_task') {
        return await this.executeAddTaskTool(input);
      }
      if (toolName === 'complete_task') {
        return await this.executeCompleteTaskTool(input);
      }
      if (toolName === 'list_tasks') {
        return await this.executeListTasksTool(input);
      }

      // Project task tools (database-backed)
      if (toolName === 'task_get') {
        return await this.executeTaskGetTool(input);
      }
      if (toolName === 'task_status') {
        return await this.executeTaskStatusTool(input);
      }
      if (toolName === 'task_comment') {
        return await this.executeTaskCommentTool(input);
      }
      if (toolName === 'task_list') {
        return await this.executeTaskListTool(input);
      }

      // Reject hallucinated task_update tool — no such tool exists
      if (toolName === 'task_update') {
        return {
          success: false,
          error: 'task_update does not exist. To change task status, use task_status. To add a comment, use task_comment. You cannot modify task title or description.',
        };
      }

      // Configuration tools
      if (toolName === 'update_config') {
        return await this.executeUpdateConfigTool(input);
      }

      // Operator tools
      if (['propose_workers', 'find_project_files', 'search_project'].includes(toolName)) {
        // find_project_files / search_project are host-process file tools.
        if (toolName !== 'propose_workers') {
          const confined = this.tryConfinedFileTool(toolName, input); // Option B
          if (confined) return confined;
          this.deps.accessGuard?.assertFileToolsPermitted(this.jobId); // Option A fallback
        }
        return await this.executeOperatorTool(toolName, input);
      }

      // Workflow graph mutation tool
      if (toolName === 'modify_workflow') {
        // Per-turn ask-XOR-build structural guard: if ask_user is
        // currently blocking in the same tool batch, reject this call. Both
        // tools are in the 'pure' resource group and execute concurrently —
        // without this guard the model would build an unparameterised graph
        // while simultaneously waiting for user answers about those parameters.
        if (this._askUserInFlight) {
          return {
            success: false,
            error: 'design policy: cannot call modify_workflow in the same turn as ask_user — pick one (ask XOR build per turn)',
          };
        }
        return await this.executeModifyWorkflow(input);
      }

      // Read-only workflow inspection tool — companion to modify_workflow,
      // bound to the SAME edit target + WorkflowService.
      if (toolName === 'inspect_workflow') {
        return await this.executeInspectWorkflow(input);
      }

      return { success: false, error: `Unknown tool: ${toolName}` };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // ============================================================================
  // Terminal Tool Implementations
  // ============================================================================

  // Helper to get terminal session by ID or most recent for agent
  private getTerminalSession(sessionId?: string): string | null {
    if (!this.deps.terminalSessionManager) return null;

    if (sessionId) {
      return this.deps.terminalSessionManager.hasSession(sessionId) ? sessionId : null;
    }

    // Get most recent session for this agent
    const sessions = this.deps.terminalSessionManager.getSessionsForAgent(this.agentId);
    if (sessions.length === 0) return null;

    // Return most recently active session
    return sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0].id;
  }

  // Helper to convert key names to escape sequences
  private keyToSequence(key: string): string {
    const sequences: Record<string, string> = {
      'Ctrl+C': '\x03',
      'Ctrl+D': '\x04',
      'Ctrl+Z': '\x1a',
      'Ctrl+L': '\x0c',
      'Tab': '\t',
      'Escape': '\x1b',
      'ArrowUp': '\x1b[A',
      'ArrowDown': '\x1b[B',
      'ArrowRight': '\x1b[C',
      'ArrowLeft': '\x1b[D',
      'Enter': '\r',
      'Backspace': '\x7f',
      'Delete': '\x1b[3~',
      'Home': '\x1b[H',
      'End': '\x1b[F',
    };
    return sequences[key] || '';
  }

  // terminal_run - Run a command and wait for completion
  //
  // Uses PTY with intelligent output detection:
  // 1. Monitors output stream for changes
  // 2. Detects when output stops (idle detection)
  // 3. Extends timeout when progress patterns detected (downloading, loading, etc.)
  // 4. Recognizes shell prompt to confirm command finished
  //
  // If `interactive: true` is passed, runs without waiting (fire-and-forget for user observation).
  private async executeTerminalRunTool(input: Record<string, unknown>): Promise<ToolResult> {
    const command = input.command as string;
    const interactive = input.interactive as boolean | undefined;
    const timeout = (input.timeout as number | undefined) || 60000; // Default 60s max

    // Block dangerous commands
    const blockedPatterns = [
      /^ssh\s/i,           // SSH commands should use ssh_* tools
      /^scp\s/i,           // SCP should use ssh_* tools
      /^rm\s+-rf?\s+\//,   // Dangerous rm commands
      /^sudo\s+rm/i,       // Sudo rm
      /^:(){ :|:& };:/,    // Fork bomb
    ];

    for (const pattern of blockedPatterns) {
      if (pattern.test(command)) {
        return { success: false, error: `Blocked command: ${command.substring(0, 50)}. Use appropriate tools instead.` };
      }
    }

    // Interactive mode: run in PTY without waiting (user observes output)
    if (interactive) {
      return this.executeTerminalRunInteractive(command);
    }

    // Smart PTY execution with intelligent output detection
    if (this.deps.terminalSessionManager) {
      return this.executeTerminalRunSmart(command, timeout);
    }

    // Fallback: use TerminalService.run() (exec-based)
    if (!this.deps.terminalService) {
      return { success: false, error: 'Terminal service not available' };
    }

    try {
      // As the job it runs for, in its worktree (a private browser job: only ever its own tree).
      const worktree = this.jobId ? this.deps.jobService?.get(this.jobId)?.gitWorktreePath ?? undefined : undefined;
      const result = await this.deps.terminalService.run(command, timeout, { jobId: this.jobId, cwd: worktree });
      return {
        success: result.exitCode === 0,
        output: result.output,
        exitCode: result.exitCode,
        error: result.exitCode !== 0 ? `Command exited with code ${result.exitCode}` : undefined,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Smart PTY command execution with intelligent output detection
  // Uses regex for fast path, inference for ambiguous long-running cases
  private async executeTerminalRunSmart(command: string, maxTimeout: number): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal session manager not available' };
    }

    // Get or create session
    const existingSessions = this.deps.terminalSessionManager.getSessionsForAgent(this.agentId);
    let sessionId: string;

    // Build a short label from the command (e.g., "Run: npm run dev")
    const cmdLabel = `Run: ${command.length > 40 ? command.slice(0, 37) + '...' : command}`;

    let isNewSession = false;
    if (existingSessions.length > 0) {
      sessionId = existingSessions[existingSessions.length - 1].id;
      // Ensure reused session is associated with the current job
      if (this.jobId) {
        this.deps.terminalSessionManager.setSessionJobId(sessionId, this.jobId);
      }
      console.log(`[ToolLoopRunner] Reusing terminal session ${sessionId} for smart exec`);
    } else {
      sessionId = this.deps.terminalSessionManager.createSession(this.agentId, {
        label: cmdLabel,
        jobId: this.jobId ?? undefined,
        projectId: this.resolveProjectId(),
        source: 'agent:terminal-exec-smart',
      });
      isNewSession = true;
      console.log(`[ToolLoopRunner] Created terminal session ${sessionId} for smart exec`);

      // Wait for shell to initialize
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    // Only broadcast instance creation for genuinely new sessions.
    // Re-broadcasting for existing sessions floods the client with duplicate events.
    if (isNewSession && this.deps.onInstanceCreated) {
      const session = this.deps.terminalSessionManager.getSession(sessionId);
      this.deps.onInstanceCreated(this.agentId, {
        instanceId: sessionId,
        modalityType: 'terminal',
        label: session?.label || cmdLabel,
        state: { cwd: process.cwd(), command },
      });
    }

    // Get buffer position before command (to extract only new output)
    const bufferBefore = this.deps.terminalSessionManager.getOutputBuffer(sessionId) || '';
    const startPosition = bufferBefore.length;

    // Command completion marker - the primary signal that a command has finished.
    // We append a unique echo after the command so we get a definitive completion
    // signal with exit code, instead of relying on fragile idle/prompt detection.
    const markerId = Math.random().toString(16).slice(2, 10);
    const DONE_MARKER = `__RUNHQ_DONE_${markerId}`;
    const markerPattern = new RegExp(`${DONE_MARKER}:(\\d+)__`);

    // Send command wrapped with completion marker
    // The semicolon ensures the echo runs after the command regardless of exit code
    this.deps.terminalSessionManager.write(sessionId, `${command}; echo "${DONE_MARKER}:$?__"\n`);
    this.deps.terminalSessionManager.setLastCommand(sessionId, command);

    // Timing state
    const commandStartTime = Date.now();
    let lastOutputTime = Date.now();
    let hasReceivedOutput = false;
    const outputChunks: string[] = [];

    // Progress patterns - when detected, we wait longer (regex fast path)
    const progressPatterns = [
      /downloading/i,
      /installing/i,
      /loading/i,
      /fetching/i,
      /compiling/i,
      /building/i,
      /\[\s*[=\->#]+\s*\]/,  // Progress bars like [=====>  ]
      /\d+%/,                 // Percentage indicators
      /\.\.\./,              // Ellipsis (loading...)
      /waiting/i,
      /processing/i,
      /extracting/i,
      /unpacking/i,
    ];

    // Shell prompt patterns - indicates command finished
    const promptPatterns = [
      /[$#>❯]\s*$/,                    // Common prompt endings
      /\n[^\n]*[$#>❯]\s*$/,            // Prompt on new line
      /PS [A-Z]:\\[^>]*>\s*$/i,        // PowerShell prompt
      /\n\w+@[\w\-]+[:\s][^\n]*[$#]\s*$/, // user@host:path$ style
    ];

    // Configuration
    // Idle/inference detection is now a FALLBACK — the command marker is the primary signal.
    // These timeouts are intentionally very generous since they only matter if the marker
    // somehow fails (e.g., command replaces the shell via exec, or the echo is swallowed).
    // The marker handles 99% of cases; these are safety nets for the remaining 1%.
    const FALLBACK_IDLE_TIMEOUT = 30000;  // 30s of silence before fallback kicks in
    const FALLBACK_IDLE_TIMEOUT_PROGRESS = 60000; // 60s when progress patterns detected
    const FALLBACK_MIN_ELAPSED = 15000;   // Don't even consider idle fallback until 15s elapsed
    const INFERENCE_THRESHOLD = 20000;    // 20s before using inference (fallback only)
    const INFERENCE_COOLDOWN = 10000;     // 10s between inference calls
    const MIN_OUTPUT_WAIT = 100;          // Minimum wait after command sent

    let lastInferenceTime = 0;
    let inferenceDecision: 'wait' | 'done' | null = null;
    let outputChunkCount = 0;

    // Helper to ask Claude about terminal state
    const askInference = async (output: string): Promise<'wait' | 'done'> => {
      if (!this.deps.claudeService) {
        return 'done'; // No inference available, default to done
      }

      const timeSinceCommand = Math.round((Date.now() - commandStartTime) / 1000);
      const timeSinceOutput = Math.round((Date.now() - lastOutputTime) / 1000);

      const prompt = `Analyze this terminal output and determine if the command is still running or has completed.

Command: ${command}
Time since command started: ${timeSinceCommand}s
Time since last output: ${timeSinceOutput}s

Last 2000 chars of output:
\`\`\`
${output.slice(-2000)}
\`\`\`

Respond with ONLY one word: "WAIT" if the command is still running/processing, or "DONE" if it has completed or is waiting for user input.`;

      try {
        const response = await this.deps.claudeService.callWithTools({
          system: 'You analyze terminal output to determine if a command has finished. Respond with only WAIT or DONE.',
          messages: [{ role: 'user', content: prompt }],
          tools: [],
          maxTokens: 10,
        });

        const text = response.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map(b => b.text)
          .join('')
          .trim()
          .toUpperCase();

        console.log(`[ToolLoopRunner] Inference decision: ${text}`);
        return text.includes('WAIT') ? 'wait' : 'done';
      } catch (err) {
        console.error('[ToolLoopRunner] Inference failed:', err);
        return 'done'; // Default to done on error
      }
    };

    return new Promise((resolve) => {
      let resolved = false;

      const outputHandler = (sid: string, data: string) => {
        if (sid !== sessionId || resolved) return;

        outputChunks.push(data);
        outputChunkCount++;
        lastOutputTime = Date.now();
        hasReceivedOutput = true;
        // Reset inference decision when new output arrives
        inferenceDecision = null;
      };

      this.deps.terminalSessionManager!.on('output', outputHandler);

      const checkComplete = async () => {
        if (resolved) return;

        const elapsed = Date.now() - commandStartTime;
        const idleTime = Date.now() - lastOutputTime;
        const combinedOutput = outputChunks.join('');

        // Check for max timeout
        if (elapsed >= maxTimeout) {
          finish('timeout');
          return;
        }

        // Must have received some output and waited minimum time
        if (!hasReceivedOutput || elapsed < MIN_OUTPUT_WAIT) {
          setTimeout(checkComplete, 50);
          return;
        }

        // PRIMARY: Check for our completion marker — definitive signal
        const markerMatch = markerPattern.exec(stripAnsi(combinedOutput));
        if (markerMatch) {
          const exitCode = parseInt(markerMatch[1], 10);
          // Brief delay to capture any trailing output (prompt, etc.)
          setTimeout(() => {
            if (!resolved) finish('marker', exitCode);
          }, 100);
          return;
        }

        // FALLBACK: Check if we see a shell prompt (command definitely finished)
        // This handles edge cases where the marker echo somehow fails
        const hasPrompt = promptPatterns.some(p => p.test(combinedOutput));
        if (hasPrompt && combinedOutput.length > command.length + 10) {
          setTimeout(() => {
            if (!resolved) finish('prompt');
          }, 100);
          return;
        }

        // FALLBACK: Continuous output detection — if process has been steadily producing
        // output for several seconds without a completion marker, it's likely interactive
        // (REPL, CLI tool waiting for input, long-running server with constant output).
        // Bail out early instead of blocking for the full 60s timeout.
        const INTERACTIVE_DETECT_ELAPSED = 2000;  // 2s minimum before detection
        const INTERACTIVE_DETECT_CHUNKS = 10;     // Must have received many output chunks
        if (elapsed >= INTERACTIVE_DETECT_ELAPSED && outputChunkCount >= INTERACTIVE_DETECT_CHUNKS && idleTime < 2000) {
          finish('interactive');
          return;
        }

        // FALLBACK: Idle detection — only kicks in after a generous minimum elapsed time.
        // The marker is the primary signal; this handles the rare case where it fails entirely.
        if (elapsed >= FALLBACK_MIN_ELAPSED) {
          const hasProgress = progressPatterns.some(p => p.test(combinedOutput.slice(-500)));
          const idleTimeout = hasProgress ? FALLBACK_IDLE_TIMEOUT_PROGRESS : FALLBACK_IDLE_TIMEOUT;

          if (idleTime >= idleTimeout) {
            // Try inference before giving up
            const shouldUseInference =
              elapsed >= INFERENCE_THRESHOLD &&
              this.deps.claudeService &&
              (Date.now() - lastInferenceTime) >= INFERENCE_COOLDOWN;

            if (shouldUseInference && inferenceDecision === null) {
              lastInferenceTime = Date.now();
              console.log(`[ToolLoopRunner] Fallback: using inference after ${elapsed}ms (idle: ${idleTime}ms)`);

              const cleanOutput = stripAnsi(combinedOutput);
              inferenceDecision = await askInference(cleanOutput);

              if (inferenceDecision === 'wait') {
                setTimeout(checkComplete, 500);
                return;
              }
            }

            finish('idle');
            return;
          }
        }

        // Keep checking
        setTimeout(checkComplete, 50);
      };

      const finish = (reason: string, exitCode?: number) => {
        if (resolved) return;
        resolved = true;

        this.deps.terminalSessionManager!.off('output', outputHandler);

        // Get full buffer and extract new output (after our command)
        const fullBuffer = this.deps.terminalSessionManager!.getOutputBuffer(sessionId) || '';
        let output = fullBuffer.slice(startPosition);

        // Clean up: remove the echoed command from the start
        // The command echo now includes our marker suffix, so match the full wrapped command
        const commandEchoPattern = new RegExp(`^[\\s\\S]*?${escapeRegex(command)}[^\\n]*\\r?\\n`);
        output = output.replace(commandEchoPattern, '');

        // Strip ANSI escape codes for cleaner output
        output = stripAnsi(output);

        // Remove the completion marker line from the output
        output = output.replace(new RegExp(`\\n?${DONE_MARKER}:\\d+__\\n?`, 'g'), '\n');

        // Remove trailing prompt if present
        for (const pattern of promptPatterns) {
          output = output.replace(pattern, '');
        }

        output = output.trim();

        const totalTime = Date.now() - commandStartTime;
        const idleTime = Date.now() - lastOutputTime;
        const isInteractive = reason === 'interactive';
        const timedOut = reason === 'timeout' || reason === 'max_timeout';
        const success = isInteractive ? true : (timedOut ? false : (exitCode === undefined ? true : exitCode === 0));
        console.log(`[ToolLoopRunner] Smart exec finished: reason=${reason}, exitCode=${exitCode ?? 'unknown'}, outputLen=${output.length}, totalTime=${totalTime}ms, idleSince=${idleTime}ms`);

        resolve({
          success,
          output: isInteractive
            ? `Command started an interactive process (output is streaming in terminal session "${sessionId}"). Use terminal_read with sessionId "${sessionId}" to check output, or terminal_write to send input.`
            : timedOut
              ? (output
                ? `Command is still running (timed out after ${Math.round(totalTime / 1000)}s). Output so far:\n${output}\n\nDo NOT re-run this command. Use terminal_read with sessionId "${sessionId}" to check progress.`
                : `Command is still running (timed out after ${Math.round(totalTime / 1000)}s, no output yet). Do NOT re-run this command. Use terminal_read with sessionId "${sessionId}" to check progress.`)
              : output || (success
                ? '(command completed successfully with no output - this is normal for many commands)'
                : `(command failed with exit code ${exitCode})`),
          exitCode: isInteractive ? undefined : (timedOut ? undefined : exitCode),
          sessionId,
        });
      };

      // Start checking
      setTimeout(checkComplete, MIN_OUTPUT_WAIT);

      // Safety timeout
      setTimeout(() => {
        if (!resolved) finish('max_timeout');
      }, maxTimeout + 1000);
    });
  }

  // Run command in interactive PTY session
  // Used when agent needs to run something in a visible terminal (e.g., for user observation)
  private async executeTerminalRunInteractive(command: string): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal session manager not available' };
    }

    try {
      // Build a short label from the command
      const cmdLabel = `Run: ${command.length > 40 ? command.slice(0, 37) + '...' : command}`;

      // Check for existing session for this agent - reuse if available
      const existingSessions = this.deps.terminalSessionManager.getSessionsForAgent(this.agentId);
      let sessionId: string;

      let isNewSession = false;
      if (existingSessions.length > 0) {
        // Reuse the most recent session
        sessionId = existingSessions[existingSessions.length - 1].id;
        // Ensure reused session is associated with the current job
        if (this.jobId) {
          this.deps.terminalSessionManager.setSessionJobId(sessionId, this.jobId);
        }
        console.log(`[ToolLoopRunner] Reusing terminal session ${sessionId} for agent ${this.agentId}`);
      } else {
        // Create new interactive PTY session
        sessionId = this.deps.terminalSessionManager.createSession(this.agentId, {
          label: cmdLabel,
          jobId: this.jobId ?? undefined,
          projectId: this.resolveProjectId(),
          source: 'agent:terminal-write',
        });
        isNewSession = true;
        console.log(`[ToolLoopRunner] Created terminal session ${sessionId} for agent ${this.agentId}`);
      }

      // Only broadcast instance creation for genuinely new sessions
      if (isNewSession && this.deps.onInstanceCreated) {
        const session = this.deps.terminalSessionManager.getSession(sessionId);
        this.deps.onInstanceCreated(this.agentId, {
          instanceId: sessionId,
          modalityType: 'terminal',
          label: session?.label || cmdLabel,
          state: {
            cwd: process.cwd(),
            command,
          },
        });
      }

      // Write the command to the PTY (with newline to execute)
      this.deps.terminalSessionManager.write(sessionId, command + '\n');
      this.deps.terminalSessionManager.setLastCommand(sessionId, command);

      // Don't wait for output - the user sees it in the terminal UI
      // The command is running in the visible PTY session
      return {
        success: true,
        output: `Terminal opened with session ${sessionId}. Command is executing and output is visible in the terminal tab.`,
        sessionId,
      };
    } catch (error) {
      console.error('[ToolLoopRunner] Failed to run in terminal session:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // terminal_open - Open an interactive terminal session
  // Waits briefly to capture initial shell output (prompt, banner) so Claude has real content
  private async executeTerminalOpenTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal service not available' };
    }

    const cwd = input.cwd as string | undefined;
    const command = input.command as string | undefined;
    const label = input.label as string | undefined;  // undefined → manager assigns terminal_<N>

    // Check for existing idle terminals to suggest reuse
    const existingSessions = this.deps.terminalSessionManager.getSessionsForAgent(this.agentId);
    const idleSessions = existingSessions.filter(s => {
      const idleSec = (Date.now() - s.lastActivityAt) / 1000;
      return idleSec > 5; // Consider idle if no activity for 5s
    });

    try {
      const sessionId = this.deps.terminalSessionManager.createSession(this.agentId, {
        cwd,
        label,
        jobId: this.jobId ?? undefined,
        projectId: this.resolveProjectId(),
        source: 'agent:terminal-create',
      });
      console.log(`[ToolLoopRunner] Created terminal session ${sessionId} for agent ${this.agentId}`);

      // Broadcast instance creation so client creates a visible terminal tab
      if (this.deps.onInstanceCreated) {
        const session = this.deps.terminalSessionManager.getSession(sessionId);
        this.deps.onInstanceCreated(this.agentId, {
          instanceId: sessionId,
          modalityType: 'terminal',
          label: session?.label ?? label ?? 'terminal_unknown',
          state: {
            cwd: cwd || process.cwd(),
          },
        });
      }

      // Get buffer position and send a marker to prove shell is ready
      const bufferBefore = this.deps.terminalSessionManager.getOutputBuffer(sessionId) || '';
      const startPosition = bufferBefore.length;

      // Run initial command if provided, otherwise send a marker
      if (command) {
        this.deps.terminalSessionManager.write(sessionId, command + '\n');
        this.deps.terminalSessionManager.setLastCommand(sessionId, command);
      } else {
        // Send pwd to show current directory - proves shell is responsive
        this.deps.terminalSessionManager.write(sessionId, 'pwd\n');
      }

      // Use smart detection to capture output
      const output = await this.captureSmartOutput(
        sessionId,
        startPosition,
        command || 'shell initialization',
        command ? 5000 : 2000,
        { shortIdle: !command }
      );

      // Verify session still exists (shell may have exited during init)
      if (!this.deps.terminalSessionManager.hasSession(sessionId)) {
        console.error(`[ToolLoopRunner] Terminal session ${sessionId} exited immediately after creation`);
        return {
          success: false,
          error: 'Terminal session exited immediately. The shell may have failed to start or crashed during initialization.',
        };
      }

      let resultOutput = output || `Terminal session ${sessionId} is now active and ready at ${cwd || process.cwd()}`;

      // Append reuse hint if idle terminals existed before this one was created
      if (idleSessions.length > 0) {
        const idleList = idleSessions.map(s => {
          const desc = s.lastCommand ? `${s.id} (last: ${s.lastCommand})` : s.id;
          return desc;
        }).join(', ');
        resultOutput += `\n\nNote: ${idleSessions.length} idle terminal(s) already existed: ${idleList}. Consider reusing with terminal_write instead of opening new ones.`;
      }

      return {
        success: true,
        output: resultOutput,
        sessionId,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Smart output capture - reuses the same detection logic as executeTerminalRunSmart
  // Used by terminal_open and terminal_write to capture actual output
  private async captureSmartOutput(
    sessionId: string,
    startPosition: number,
    context: string, // command or description for logging/inference
    maxTimeout: number,
    options: { useInference?: boolean; shortIdle?: boolean } = {}
  ): Promise<string> {
    if (!this.deps.terminalSessionManager) return '';

    const commandStartTime = Date.now();
    let lastOutputTime = Date.now();
    let hasReceivedOutput = false;
    const outputChunks: string[] = [];

    // Same patterns as smart exec
    const progressPatterns = [
      /downloading/i, /installing/i, /loading/i, /fetching/i,
      /compiling/i, /building/i, /\[\s*[=\->#]+\s*\]/, /\d+%/,
      /\.\.\./, /waiting/i, /processing/i, /extracting/i, /unpacking/i,
    ];

    const promptPatterns = [
      /[$#>❯]\s*$/,
      /\n[^\n]*[$#>❯]\s*$/,
      /PS [A-Z]:\\[^>]*>\s*$/i,
      /\n\w+@[\w\-]+[:\s][^\n]*[$#]\s*$/,
    ];

    // Shorter timeouts for quick captures
    const BASE_IDLE_TIMEOUT = options.shortIdle ? 300 : 500;
    const PROGRESS_IDLE_TIMEOUT = options.shortIdle ? 1500 : 3000;
    const INFERENCE_THRESHOLD = 10000;
    const INFERENCE_COOLDOWN = 5000;

    let lastInferenceTime = 0;
    let inferenceDecision: 'wait' | 'done' | null = null;

    const askInference = async (output: string): Promise<'wait' | 'done'> => {
      if (!this.deps.claudeService || !options.useInference) return 'done';

      const timeSinceStart = Math.round((Date.now() - commandStartTime) / 1000);
      const timeSinceOutput = Math.round((Date.now() - lastOutputTime) / 1000);

      try {
        const response = await this.deps.claudeService.callWithTools({
          system: 'You analyze terminal output to determine if a command has finished. Respond with only WAIT or DONE.',
          messages: [{
            role: 'user',
            content: `Terminal context: ${context}\nTime since start: ${timeSinceStart}s\nTime since last output: ${timeSinceOutput}s\n\nOutput:\n\`\`\`\n${output.slice(-2000)}\n\`\`\`\n\nRespond WAIT or DONE.`
          }],
          tools: [],
          maxTokens: 10,
        });

        const text = response.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map(b => b.text).join('').trim().toUpperCase();
        return text.includes('WAIT') ? 'wait' : 'done';
      } catch {
        return 'done';
      }
    };

    return new Promise((resolve) => {
      let resolved = false;

      const outputHandler = (sid: string, data: string) => {
        if (sid !== sessionId || resolved) return;
        outputChunks.push(data);
        lastOutputTime = Date.now();
        hasReceivedOutput = true;
        inferenceDecision = null;
      };

      this.deps.terminalSessionManager!.on('output', outputHandler);

      const checkComplete = async () => {
        if (resolved) return;

        const elapsed = Date.now() - commandStartTime;
        const idleTime = Date.now() - lastOutputTime;
        const combinedOutput = outputChunks.join('');

        if (elapsed >= maxTimeout) { finish('timeout'); return; }
        if (!hasReceivedOutput || elapsed < 100) { setTimeout(checkComplete, 50); return; }

        // Prompt detected = done
        if (promptPatterns.some(p => p.test(combinedOutput)) && combinedOutput.length > 10) {
          setTimeout(() => { if (!resolved) finish('prompt'); }, 100);
          return;
        }

        // Idle detection with progress awareness
        const hasProgress = progressPatterns.some(p => p.test(combinedOutput.slice(-500)));
        const idleTimeout = hasProgress ? PROGRESS_IDLE_TIMEOUT : BASE_IDLE_TIMEOUT;

        if (idleTime >= idleTimeout) {
          // Optional inference for long-running
          if (options.useInference && elapsed >= INFERENCE_THRESHOLD &&
              (Date.now() - lastInferenceTime) >= INFERENCE_COOLDOWN && inferenceDecision === null) {
            lastInferenceTime = Date.now();
            inferenceDecision = await askInference(stripAnsi(combinedOutput));
            if (inferenceDecision === 'wait') { setTimeout(checkComplete, 500); return; }
          }
          finish('idle');
          return;
        }

        setTimeout(checkComplete, 50);
      };

      const finish = (reason: string) => {
        if (resolved) return;
        resolved = true;
        this.deps.terminalSessionManager!.off('output', outputHandler);

        const fullBuffer = this.deps.terminalSessionManager!.getOutputBuffer(sessionId) || '';
        let output = fullBuffer.slice(startPosition);
        output = stripAnsi(output);
        for (const p of promptPatterns) output = output.replace(p, '');
        output = output.trim();
        if (output.length > 3000) output = '...' + output.slice(-3000);

        console.log(`[ToolLoopRunner] captureSmartOutput: reason=${reason}, len=${output.length}, elapsed=${Date.now() - commandStartTime}ms`);
        resolve(output);
      };

      setTimeout(checkComplete, 100);
      setTimeout(() => { if (!resolved) finish('max_timeout'); }, maxTimeout + 500);
    });
  }

  // terminal_write - Send input to a terminal session and capture response
  private async executeTerminalWriteTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal service not available' };
    }

    const sessionId = this.getTerminalSession(input.sessionId as string | undefined);
    if (!sessionId) {
      return { success: false, error: 'No terminal session found. Use terminal_open first.' };
    }

    const rawText = input.input as string;
    if (!rawText) {
      return { success: false, error: 'No input provided' };
    }

    // Unescape common escape sequences - Claude sends literal \n, \t, etc. in JSON
    // but the PTY needs actual control characters
    const text = rawText.replace(/\\n/g, '\r').replace(/\\t/g, '\t').replace(/\\r/g, '\r');

    // Get buffer position before input
    const bufferBefore = this.deps.terminalSessionManager.getOutputBuffer(sessionId) || '';
    const startPosition = bufferBefore.length;

    // Mark the clean log position before writing so we can track output deltas
    this.deps.terminalSessionManager.markWritePosition(sessionId);

    const success = this.deps.terminalSessionManager.write(sessionId, text);
    if (!success) {
      return { success: false, error: 'Failed to write to terminal', sessionId };
    }

    // Track as lastCommand if the input contains a newline (i.e., executing a command)
    if (text.includes('\r') || text.includes('\n')) {
      const cmd = text.replace(/[\r\n]$/, '').trim();
      if (cmd) {
        this.deps.terminalSessionManager.setLastCommand(sessionId, cmd);
      }
    }

    // Use smart detection to capture response (reuses same logic as terminal_run)
    const output = await this.captureSmartOutput(
      sessionId,
      startPosition,
      `terminal input: ${text.slice(0, 50)}`,
      5000,
      { shortIdle: true }
    );

    return {
      success: true,
      output: output || `Input sent to terminal ${sessionId} (no immediate output - command may still be processing)`,
      sessionId,
    };
  }

  // terminal_read - Read current output from a terminal session
  private async executeTerminalReadTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal service not available' };
    }

    const sessionId = this.getTerminalSession(input.sessionId as string | undefined);
    if (!sessionId) {
      return { success: false, error: 'No terminal session found. Use terminal_open first.' };
    }

    // Use the pre-stripped clean log instead of re-processing the full 512KB raw buffer
    const session = this.deps.terminalSessionManager.getSession(sessionId);
    if (!session) {
      return { success: false, error: 'Session not found' };
    }

    const clean = session.cleanLog;
    const tail = (input.tail as number) || 10000;
    const body = clean.length > tail ? clean.slice(-tail) : clean;

    // Prepend session context so the agent always knows what this terminal is for
    const header = [
      `Session: ${sessionId}`,
      `Label: ${session.label}`,
      session.lastCommand ? `Last command: ${session.lastCommand}` : null,
    ].filter(Boolean).join(' | ');

    // Signal to loop detection that this terminal is running an AI CLI
    const isActiveAiCli = !!session.detectedCli && (Date.now() - session.lastActivityAt < 10_000);

    // For AI CLI terminals, include output delta info so the agent knows
    // whether what it's reading is new output or stale pre-write content
    let deltaNote = '';
    if (session.detectedCli) {
      const newBytes = this.deps.terminalSessionManager.getNewOutputSinceWrite(sessionId);
      if (newBytes < 20) {
        deltaNote = `\n[AI CLI STATUS: No new output since your last input — CLI is still processing. Wait and check again.]`;
      }
    }

    return {
      success: true,
      output: body
        ? `[${header}]${deltaNote}\n${body}`
        : '(terminal buffer is empty - no output yet)',
      sessionId,
      hasActiveAiCli: isActiveAiCli || undefined,
    };
  }

  // terminal_key - Send special keys to a terminal session
  private async executeTerminalKeyTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal service not available' };
    }

    const sessionId = this.getTerminalSession(input.sessionId as string | undefined);
    if (!sessionId) {
      return { success: false, error: 'No terminal session found. Use terminal_open first.' };
    }

    const key = input.key as string;
    if (!key) {
      return { success: false, error: 'No key specified' };
    }

    const keySequence = this.keyToSequence(key);
    if (!keySequence) {
      return { success: false, error: `Unknown key: ${key}` };
    }

    const success = this.deps.terminalSessionManager.write(sessionId, keySequence);

    return {
      success,
      output: success ? `Sent ${key}` : 'Failed to send key',
      sessionId,
    };
  }

  // terminal_close - Close a terminal session
  private async executeTerminalCloseTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal service not available' };
    }

    const sessionId = this.getTerminalSession(input.sessionId as string | undefined);
    if (!sessionId) {
      return { success: false, error: 'No terminal session found' };
    }

    this.deps.terminalSessionManager.close(sessionId);

    return {
      success: true,
      output: `Terminal session ${sessionId} has been closed and is no longer available`,
    };
  }

  // terminal_list - List all open terminal sessions for this agent
  private async executeTerminalListTool(_input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.terminalSessionManager) {
      return { success: false, error: 'Terminal service not available' };
    }

    const sessions = this.deps.terminalSessionManager.getSessionsForAgent(this.agentId);

    if (sessions.length === 0) {
      return {
        success: true,
        output: 'No open terminal sessions',
        terminals: [],
      };
    }

    const terminalList = sessions.map(s => ({
      id: s.id,
      label: s.label,
      cwd: s.cwd,
      lastCommand: s.lastCommand,
      createdAt: new Date(s.createdAt).toISOString(),
      lastActivity: new Date(s.lastActivityAt).toISOString(),
    }));

    return {
      success: true,
      output: `Open terminals (${sessions.length}):\n${terminalList.map(s => {
        const labelStr = ` (${s.label})`;
        const cmdStr = s.lastCommand ? ` | last cmd: ${s.lastCommand}` : '';
        return `- ${s.id}${labelStr} | cwd: ${s.cwd}${cmdStr} | created: ${s.createdAt}`;
      }).join('\n')}`,
      terminals: terminalList,
    };
  }

  // SSH tool execution
  private async executeSSHTool(toolName: string, input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.sshService) {
      return { success: false, error: 'SSH service not available' };
    }

    switch (toolName) {
      case 'ssh_connect': {
        const host = input.host as string;
        const username = input.username as string;
        const port = (input.port as number) || 22;
        const result = await this.deps.sshService.connect(this.agentId, host, username, port);
        return result;
      }

      case 'ssh_run': {
        const command = input.command as string;
        const timeout = input.timeout as number | undefined;
        const result = await this.deps.sshService.run(this.agentId, command, timeout);
        return {
          success: result.exitCode === 0,
          output: result.output + (result.stderr ? `\nSTDERR: ${result.stderr}` : ''),
          exitCode: result.exitCode,
          error: result.exitCode !== 0 ? `SSH command exited with code ${result.exitCode}` : undefined,
        };
      }

      case 'ssh_disconnect': {
        await this.deps.sshService.disconnect(this.agentId);
        return { success: true, message: 'Disconnected from SSH server' };
      }

      default:
        return { success: false, error: `Unknown SSH tool: ${toolName}` };
    }
  }

  /**
   * Deny-glob guard (Task 12 fix pass): silently drop entries covered by the
   * job's project Worktree Access Rules, for tools whose contract is "return
   * whatever matched" (project-scope search/find) rather than "operate on
   * exactly this one path" (which uses `accessGuard.assertPathAllowed`
   * instead, in `executeProjectFileTool`). No-op — returns `entries`
   * unchanged, same array reference — when `accessGuard` isn't wired or the
   * job is trusted/native/rules-off (all handled inside
   * `WorktreeAccessGuard.isDenied`), so trusted callers see zero behavior
   * change.
   */
  private filterDeniedResults<T>(entries: T[], getPath: (entry: T) => string): T[] {
    if (!this.deps.accessGuard) return entries;
    return entries.filter(entry => !this.deps.accessGuard!.isDenied(this.jobId, getPath(entry)));
  }

  /**
   * Search-oracle fix (P1): `filterDeniedResults` above only trims denied
   * entries out of the RESULT array after `fileService` has already
   * read/stat'd them — for `search_project`/`search_files` that means a
   * denied `.env` was read and searched (perturbing `searchFiles`' internal
   * state/timing) before its match was discarded. This returns a `deny`
   * predicate — backed by the same `accessGuard.isDenied` — to pass INTO
   * `FileService.findFiles`/`searchFiles` so a denied path is skipped before
   * it's ever stat'd or read, not just before it's returned. `undefined` when
   * no `accessGuard` is wired, matching every other no-op case here (trusted
   * job, rules-off, etc. are all handled inside `isDenied` itself).
   */
  private denyPredicate(): ((relPath: string) => boolean) | undefined {
    if (!this.deps.accessGuard) return undefined;
    return (relPath: string) => this.deps.accessGuard!.isDenied(this.jobId, relPath);
  }

  // File tool execution
  private async executeFileTool(toolName: string, input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.fileService) {
      return { success: false, error: 'File service not available' };
    }

    const fs = this.deps.fileService;

    switch (toolName) {
      case 'write_file': {
        const path = input.path as string;
        const content = input.content as string;
        const append = input.append as boolean | undefined;
        await fs.writeFile(this.agentId, path, content, append);
        return { success: true, message: `File written: ${path}` };
      }

      case 'read_file': {
        const path = input.path as string;
        const content = await fs.readFile(this.agentId, path);
        return { success: true, content };
      }

      case 'list_files': {
        const path = input.path as string | undefined;
        const files = await fs.listFiles(this.agentId, path);
        return { success: true, files };
      }

      case 'delete_file': {
        const path = input.path as string;
        await fs.deleteFile(this.agentId, path);
        return { success: true, message: `File deleted: ${path}` };
      }

      case 'find_files': {
        const pattern = input.pattern as string;
        const scope = (input.scope as 'server' | 'project') || 'server';
        // Fix pass (Finding 2): an untrusted, rules-enabled job with NO
        // resolvable root must be refused BEFORE fileService touches disk —
        // otherwise `root` below is `undefined` and FileService falls back to
        // the shared dataDir/projectDir (every sibling project's parent),
        // scanning/reading file contents that filterDeniedResults only
        // cleans up AFTER the fact. Only 'project' scope can reach that
        // shared root; 'server' scope reads the agent's own session dir.
        if (scope === 'project' && this.deps.accessGuard?.requiresRootButHasNone(this.jobId)) {
          return { success: true, files: [] };
        }
        // Task 19 (P1): root project-scope lookups at the JOB's own
        // worktree/startingFolder, not the shared dataDir, so a sibling
        // project can't be reached (see WorktreeAccessGuard.jobRoot). No-op
        // for 'server' scope (FileService ignores root there) and a no-op
        // when no accessGuard is wired.
        const root = this.deps.accessGuard?.jobRoot(this.jobId);
        // Search-oracle fix (P1): pass `deny` so a denied path (e.g. .env)
        // is dropped before findFiles ever stats it, not just filtered from
        // the result afterward. 'server' scope can't reach a deny-glob path
        // (own session dir), so only thread it for 'project' scope.
        let matches = await fs.findFiles(this.agentId, pattern, scope, root, scope === 'project' ? this.denyPredicate() : undefined);
        // Deny-glob guard (Task 12 fix pass): kept as an additional layer —
        // 'server' scope reads the agent's own session dir (safe, not
        // project-scoped); only 'project' scope can reach a deny-glob path
        // (e.g. .env), so only filter that.
        if (scope === 'project') {
          matches = this.filterDeniedResults(matches, m => m.path);
        }
        return {
          success: true,
          files: matches.map(m => ({ name: m.path.split('/').pop() || '', path: m.path, isDirectory: false, size: m.size })),
        };
      }

      case 'search_files': {
        const pattern = input.pattern as string;
        const glob = input.glob as string | undefined;
        const scope = (input.scope as 'server' | 'project') || 'server';
        const contextLines = (input.context_lines as number) || 2;
        // Fix pass (Finding 2): see find_files above — refuse before touching
        // disk rather than read-then-filter for a no-root untrusted job.
        if (scope === 'project' && this.deps.accessGuard?.requiresRootButHasNone(this.jobId)) {
          return { success: true, matches: [] };
        }
        // Task 19 (P1): see find_files above.
        const root = this.deps.accessGuard?.jobRoot(this.jobId);
        // Search-oracle fix (P1): `deny` (project scope only) drops a denied
        // file (e.g. .env) BEFORE it's read/searched, closing the oracle
        // where a denied file's content perturbed searchFiles' internal
        // state and thereby which allowed matches came back.
        let matches = await fs.searchFiles(this.agentId, pattern, {
          glob,
          scope,
          contextLines,
          root,
          deny: scope === 'project' ? this.denyPredicate() : undefined,
        });
        if (scope === 'project') {
          matches = this.filterDeniedResults(matches, m => m.file);
        }
        return { success: true, matches };
      }

      default:
        return { success: false, error: `Unknown file tool: ${toolName}` };
    }
  }

  /**
   * Option B: for a CONFINED (untrusted) job with sandboxed file ops wired, run
   * the project-file tool's fs operation INSIDE the job's bwrap sandbox (the
   * same view as the PTY) and return a tool-shaped result. Returns `null` when
   * not applicable (trusted job, or no sandboxed ops wired) so the caller falls
   * through to the direct `fileService` path (trusted) or the Option-A denial.
   */
  private tryConfinedFileTool(toolName: string, input: Record<string, unknown>): ToolResult | null {
    const ops = this.deps.sandboxedFileOps;
    if (!ops || !this.deps.accessGuard?.isConfined(this.jobId)) return null;
    const jid = this.jobId;
    const p = String((input.path as string | undefined) ?? '');
    try {
      switch (toolName) {
        case 'read_project_file':
          return { success: true, content: ops.read(null, jid, p).content };
        case 'write_project_file':
          ops.write(null, jid, p, String(input.content ?? ''));
          return { success: true, message: `Project file written: ${p}` };
        case 'append_to_project_file':
          ops.append(null, jid, p, String(input.content ?? ''));
          return { success: true, message: `Content appended to: ${p}` };
        case 'list_project_files': {
          const dir = p.trim() ? p.replace(/\/$/, '') : '.';
          const entries = ops.list(null, jid, dir);
          return {
            success: true,
            files: entries.map((e) => ({ name: e.name, path: dir === '.' ? e.name : `${dir}/${e.name}`, isDirectory: e.isDir })),
          };
        }
        case 'find_project_files': {
          const files = ops.find(null, jid, String(input.pattern ?? '*'));
          return { success: true, files: files.map((f) => ({ name: f.path.split('/').pop() ?? f.path, path: f.path, isDirectory: false, size: f.size })) };
        }
        case 'search_project':
          return { success: true, matches: ops.search(null, jid, String(input.query ?? input.pattern ?? '')) };
        default:
          return null;
      }
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  }

  // Project file tool execution
  private async executeProjectFileTool(toolName: string, input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.fileService) {
      return { success: false, error: 'File service not available' };
    }

    const fs = this.deps.fileService;

    // Deny-glob guard (Task 12): checked BEFORE any fileService call so a
    // denied path never reaches fs, for both reads and mutations. Thrown
    // WorktreeAccessDeniedError is caught by the top-level try/catch in
    // execute() and surfaced as a clean { success: false, error } — same
    // contract as every other failure this executor returns.
    //
    // Task 19 (P1): `root` structurally confines every one of these tools to
    // the JOB's own worktree/startingFolder instead of the shared dataDir —
    // without it, `getProjectPath()`/`resolveProjectPath()` resolved against
    // `config.dataDir`, which contains every project, so an untrusted job's
    // read_project_file('../other-project/creds.json')-style path (or even
    // an in-bounds `.env` lookup for the WRONG project) could reach a
    // sibling. The deny-glob check above still applies WITHIN the job's own
    // root. `jobRoot` also correctly roots TRUSTED jobs at their own project
    // (previously they hit dataDir too) — a strict improvement, not a
    // behavior change for anything that mattered.
    const root = this.deps.accessGuard?.jobRoot(this.jobId);
    // TOCTOU re-check: `assertPathAllowed` on the request path is the fast
    // pre-check, but a concurrent symlink swap can redirect the fs op. Pass this
    // to FileService so the SAME deny-check re-runs on the opened fd's real path
    // (see FileService.assertOpenedFdAllowed). No-op for trusted jobs.
    const verifyOpened = (realPath: string): void =>
      this.deps.accessGuard?.assertPathAllowed(this.jobId, realPath);
    switch (toolName) {
      case 'read_project_file': {
        const path = input.path as string;
        this.deps.accessGuard?.assertPathAllowed(this.jobId, path);
        const content = await fs.readProjectFile(path, root, verifyOpened);
        return { success: true, content };
      }

      case 'list_project_files': {
        const path = input.path as string | undefined;
        this.deps.accessGuard?.assertPathAllowed(this.jobId, path ?? '.');
        const files = await fs.listProjectFiles(path, root);
        // Fix pass (Finding 2): the guard above only checks the LISTED
        // directory itself — `fs.listProjectFiles` still returns every
        // child, including a deny-globbed `.env` (name + real size via
        // `fs.stat`) or a symlink alias resolving to one. bwrap masks `.env`
        // from a PTY's own directory listing; this host-side tool must
        // match. Each entry's `path` is already project-root-relative (see
        // FileService.listProjectFiles), so it's exactly what
        // `accessGuard.isDenied` expects. `isDenied` (post the realpath fix
        // above) also catches an `alias.txt -> .env` entry.
        const filtered = this.filterDeniedResults(files, entry => entry.path);
        return { success: true, files: filtered };
      }

      case 'write_project_file': {
        const path = input.path as string;
        const content = input.content as string;
        this.deps.accessGuard?.assertPathAllowed(this.jobId, path);
        await fs.writeProjectFile(path, content, root, verifyOpened);
        return { success: true, message: `Project file written: ${path}` };
      }

      case 'append_to_project_file': {
        const path = input.path as string;
        const content = input.content as string;
        this.deps.accessGuard?.assertPathAllowed(this.jobId, path);
        await fs.appendToProjectFile(path, content, root, verifyOpened);
        return { success: true, message: `Content appended to: ${path}` };
      }

      default:
        return { success: false, error: `Unknown project file tool: ${toolName}` };
    }
  }

  // Memory tool execution
  private async executeRememberTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.fileService) {
      return { success: false, error: 'File service not available' };
    }

    const section = input.section as 'corrections' | 'procedures' | 'facts';
    const content = input.content as string;
    const critical = input.critical as boolean | undefined;

    await this.deps.fileService.appendToAgentContext(this.agentId, section, content, critical);
    return { success: true, remembered: true };
  }

  private async executeForgetTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.fileService) {
      return { success: false, error: 'File service not available' };
    }

    const content = input.content as string;
    const removed = await this.deps.fileService.removeFromAgentContext(this.agentId, content);
    return { success: true, forgotten: removed };
  }

  // Task management tool execution
  private async executeAddTaskTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.fileService) {
      return { success: false, error: 'File service not available' };
    }
    const task = input.task as string;
    await this.deps.fileService.appendToAgentTodo(this.agentId, task);
    return { success: true, output: `Added task: ${task}` };
  }

  private async executeCompleteTaskTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.fileService) {
      return { success: false, error: 'File service not available' };
    }
    const task = input.task as string;
    const content = await this.deps.fileService.readAgentTodo(this.agentId);
    if (!content) return { success: false, error: 'No todo.md found' };

    // Find and move matching task from Current to Done
    const lines = content.split('\n');
    let found = false;
    let taskLine = '';
    const newLines: string[] = [];
    for (const line of lines) {
      if (!found && line.includes('[ ]') && line.toLowerCase().includes(task.toLowerCase())) {
        found = true;
        taskLine = line.replace('- [ ]', '- [x]');
        continue; // Remove from current position
      }
      newLines.push(line);
    }

    if (!found) return { success: false, error: `Task not found: ${task}` };

    // Add to Done section
    const doneIdx = newLines.findIndex(l => l.startsWith('## Done'));
    if (doneIdx !== -1) {
      const insertAt = doneIdx + 1;
      // Replace "(no completed tasks)" placeholder
      if (newLines[insertAt]?.includes('(no completed tasks)')) {
        newLines[insertAt] = taskLine;
      } else {
        newLines.splice(insertAt, 0, taskLine);
      }
    } else {
      newLines.push('## Done', taskLine);
    }

    await this.deps.fileService.writeAgentTodo(this.agentId, newLines.join('\n'));
    return { success: true, output: `Completed: ${task}` };
  }

  private async executeListTasksTool(_input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.fileService) {
      return { success: false, error: 'File service not available' };
    }
    const content = await this.deps.fileService.readAgentTodo(this.agentId);
    if (!content) return { success: true, output: 'No tasks yet.' };
    return { success: true, output: content };
  }

  // Project task tools (database-backed)
  private async executeTaskGetTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.todoService) {
      return { success: false, error: 'Task service not available' };
    }

    const taskId = input.task_id as string;

    const task = await this.readTask(taskId);
    if (!task) {
      return { success: false, error: `Task not found: ${taskId}` };
    }

    let comments: ActivityLogEntry[] = [];
    let activity: ActivityLogEntry[] = [];
    if (task.canonicalTaskId && this.canonicalTaskApi) {
      try {
        const [remoteComments, remoteActivity] = await Promise.all([
          this.canonicalTaskApi.listComments(task.canonicalTaskId),
          this.canonicalTaskApi.listActivity(task.canonicalTaskId),
        ]);
        comments = remoteComments.map((comment) => this.toActivityEntryFromCanonicalComment(comment));
        activity = remoteActivity.map((entry) => this.toActivityEntryFromCanonicalActivity(entry));
      } catch (error) {
        console.warn(`[ServerToolExecutor] Failed to load canonical task feed for ${task.canonicalTaskId}:`, error);
      }
    }

    // Build detailed output
    let output = `# ${task.title}\n`;
    output += `**ID:** ${task.id}\n`;
    output += `**Status:** ${task.status}\n`;
    if (task.description) {
      output += `**Description:** ${task.description}\n`;
    }
    if (task.assignedAgentId) {
      const assignedAgent = this.deps.agentService.get(task.assignedAgentId);
      const assignedName = assignedAgent?.name || task.assignedAgentId;
      output += `**Assigned to:** ${assignedName} (\`${task.assignedAgentId}\`)\n`;
    }
    if (task.jobId) {
      output += `**Active job:** \`${task.jobId}\` (use this as \`job_id\` in job_status to act on the running job)\n`;
    }
    if (task.createdByName) {
      output += `**Created by:** ${task.createdByName}\n`;
    }
    output += `**Created:** ${new Date(task.createdAt).toISOString()}\n`;
    output += `**Updated:** ${new Date(task.updatedAt).toISOString()}\n`;
    if (task.completedAt) {
      output += `**Completed:** ${new Date(task.completedAt).toISOString()}\n`;
    }

    if (task.attachments && task.attachments.length > 0) {
      output += `\n## Attachments (${task.attachments.length})\n`;
      for (const a of task.attachments) {
        output += `- ${a.originalName || a.filename} (${a.mimeType})\n`;
      }
    }

    if (comments.length > 0) {
      output += `\n## Comments (${comments.length})\n`;
      for (const c of comments) {
        const author = c.createdByName || c.createdBy || 'Unknown';
        const time = new Date(c.createdAt).toISOString();
        output += `- **${author}** (${time}): ${c.content}\n`;
        if (c.attachments && c.attachments.length > 0) {
          for (const a of c.attachments) {
            output += `  - Attachment: ${a.originalName || a.filename} (${a.mimeType})\n`;
          }
        }
      }
    }

    if (activity.length > 0) {
      output += `\n## Activity (${activity.length})\n`;
      for (const entry of activity) {
        const actor = entry.createdByName || 'Unknown';
        const time = new Date(entry.createdAt).toISOString();
        const content = entry.content || (entry.metadata ? JSON.stringify(entry.metadata) : '');
        output += `- **${actor}** (${time}): [${entry.type}] ${content}\n`;
      }
    }

    return { success: true, output };
  }

  private async executeJobStatusTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.jobService) {
      return { success: false, error: 'Job service not available' };
    }

    const status = input.status as string;
    const summary = input.summary as string;
    const targetJobId = input.job_id as string | undefined;

    if (!status || !summary) {
      return { success: false, error: 'Both status and summary are required' };
    }

    const validStatuses = ['completed', 'needs_help', 'idle', 'running'];
    if (!validStatuses.includes(status)) {
      return { success: false, error: `Invalid status: ${status}. Must be one of: ${validStatuses.join(', ')}` };
    }

    // Resolve the target job. Three precedence levels:
    //   1. Explicit `job_id` argument — supports cross-agent reviewer flow
    //      (any agent can finalise any job in the project, mirroring the
    //      cross-agent freedom we already give task_status / task_comment).
    //   2. The agent's current execution context (`this.jobId`) — the
    //      common case: agent finishing its own job.
    //   3. Fallback: most recent non-completed job in this channel.
    let activeJob;
    if (targetJobId) {
      activeJob = this.deps.jobService.get(targetJobId);
      if (!activeJob) {
        return { success: false, error: `Job not found: ${targetJobId}` };
      }
    } else if (this.jobId) {
      activeJob = this.deps.jobService.get(this.jobId);
    }
    if (!activeJob) {
      const channelJobs = this.deps.jobService.listByChannel(this.agentId);
      activeJob = channelJobs.find(j => j.status !== 'completed');
    }
    if (!activeJob) {
      return { success: false, error: 'No active job found' };
    }

    // Always route through JobActivityMonitor — it's a global tracker keyed
    // by jobId, not per-agent, so cross-agent writes also flow through here.
    // Crucially this updates the monitor's in-memory state for the target
    // job; otherwise the next monitor evaluation tick (still seeing
    // currentStatus='working' for that job's monitor entry) would revert the
    // DB status back to 'working' on continuing terminal output. The monitor
    // also handles the untracked-job case by firing onStatusChange directly.
    const isOwnJob = !targetJobId || activeJob.id === this.jobId;
    if (this.deps.onSetJobStatus) {
      this.deps.onSetJobStatus(activeJob.id, status, summary.slice(0, 300));
    } else {
      // Fallback path when the monitor callback isn't wired (test fixtures,
      // minimal-config servers). Direct DB update + WS broadcast.
      const updated = this.deps.jobService.updateStatus(activeJob.id, status as any, {
        statusSummary: summary.slice(0, 300),
        result: status === 'completed' ? summary : undefined,
      });
      if (!updated) {
        return { success: false, error: 'Failed to update job status' };
      }
      this.deps.eventBus?.emit('job:change', updated, 'updated');
    }
    console.log(
      `[JobStatus] Agent ${this.agentId.slice(0, 12)} → ${status} (job=${activeJob.id.slice(0, 8)}` +
      `${isOwnJob ? ', own job' : ', cross-agent'}) — "${summary.slice(0, 80)}"`,
    );

    return {
      success: true,
      message: isOwnJob
        ? `Job status updated to ${status}`
        : `Job ${activeJob.id} (${activeJob.name ?? 'unnamed'}) status updated to ${status}`,
    };
  }

  private async executeTaskStatusTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.todoService) {
      return { success: false, error: 'Task service not available' };
    }

    const taskId = input.task_id as string;
    const status = input.status as string;

    const { task: existing, executionState } = await this.getTaskForMutation(taskId);
    if (!existing || !existing.canonicalTaskId || !executionState || !this.canonicalTaskApi) {
      return { success: false, error: `Task not found: ${taskId}` };
    }

    if (!status) {
      return { success: false, error: 'Status is required. Use task_comment to post notes.' };
    }

    // Scheduled (recurring) tasks must not be marked done/deployed — they run repeatedly
    if ((status === 'done' || isDeployedStatus(status)) && existing.type === 'scheduled') {
      return { success: true, message: `Task "${existing.title}" is a recurring scheduled task and cannot be marked ${status}. It will run again at the next scheduled time.` };
    }

    // Discarding a shipping fact (PR merged, deploy N succeeded) is a one-way
    // door — no later deploy restores it — and an agent has no way to confirm
    // it means to. Refuse and say so, rather than silently applying it: an agent
    // reporting "done" on already-deployed work is almost always just wrapping
    // up, and the answer it gets tells it how to proceed if it really is
    // reopening the ticket. Deploy environments aren't resolvable here (no
    // project service on this executor), which only means two deploy statuses
    // can't be ranked against each other — every deploy status still outranks
    // every completion status, so the check holds.
    if (isStatusRegression(existing.status, status)) {
      return {
        success: false,
        error: `Task "${existing.title}" is already ${existing.status}, and "${status}" is earlier in the lifecycle — ` +
          `applying it would discard the record that this work shipped, which no later deploy can restore. ` +
          `Status left unchanged. If this task genuinely needs more work, set it to in_progress instead.`,
      };
    }

    // Setting the status a task already has is not a transition: no update, no
    // `status_change` activity (which would read "In progress → In progress"
    // on the ticket's timeline — agents routinely re-assert in_progress at job
    // start). Same rule as the other status writers (todos.ts, wireUnattendedActions.ts).
    if (status === existing.status) {
      return { success: true, message: `Task "${existing.title}" is already ${status}.` };
    }

    await this.canonicalTaskApi.updateTask(existing.canonicalTaskId, { status });
    const activity = await this.canonicalTaskApi.addActivity(existing.canonicalTaskId, {
      type: 'status_change',
      metadata: { from: existing.status, to: status },
      createdByType: 'agent',
      createdById: this.agentId,
      createdByName: this.deps.agentService.get(this.agentId)?.name || this.agentId,
    });
    const updated = await this.readTask(existing.id);
    if (!updated) return { success: false, error: 'Failed to update task' };
    this.deps.eventBus?.emit('todo:change', updated, 'updated');
    this.deps.eventBus?.emit('activity:created', this.toActivityEntryFromCanonicalActivity(activity));

    return {
      success: true,
      message: `Updated task "${updated.title}" — status: ${updated.status}`,
    };
  }

  private async executeTaskCommentTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.todoService) {
      return { success: false, error: 'Task service not available' };
    }

    const taskId = input.task_id as string;
    const comment = input.comment as string;

    const { task: existing, executionState } = await this.getTaskForMutation(taskId);
    if (!existing || !existing.canonicalTaskId || !executionState || !this.canonicalTaskApi) {
      return { success: false, error: `Task not found: ${taskId}` };
    }

    const agent = this.deps.agentService.get(this.agentId);
    const agentName = agent?.name || this.agentId;

    const result = await this.canonicalTaskApi.addComment(existing.canonicalTaskId, {
      content: comment,
      createdByType: 'agent',
      createdById: this.agentId,
      createdByName: agentName,
    });
    const updated = await this.readTask(existing.id);
    if (updated) this.deps.eventBus?.emit('todo:change', updated, 'updated');
    this.deps.eventBus?.emit('activity:created', this.toActivityEntryFromCanonicalComment(result));

    return {
      success: true,
      message: `Comment added to "${existing.title}"`,
    };
  }

  private async executeTaskListTool(input: Record<string, unknown>): Promise<ToolResult> {
    if (!this.deps.todoService) {
      return { success: false, error: 'Task service not available' };
    }

    const statusFilter = input.status as string | undefined;

    const agent = this.deps.agentService.get(this.agentId);
    if (!agent) {
      return { success: false, error: 'Agent not found' };
    }

    // Get all tasks for this server
    if (!this.taskReadService) {
      return { success: false, error: 'Task service not available' };
    }
    const allTasks = await this.taskReadService.list({ serverId: agent.serverId, includeArchived: true });

    let filtered = allTasks;
    if (statusFilter) {
      // A bare `deployed` filter matches any environment-qualified deploy status.
      filtered = statusFilter === 'deployed'
        ? filtered.filter(t => isDeployedStatus(t.status))
        : filtered.filter(t => t.status === statusFilter);
    } else {
      // By default, hide terminal tasks (deployed/cancelled); done/reviewed/merged
      // are still in flight and remain visible.
      filtered = filtered.filter(t => isOpenStatus(t.status));
    }

    if (filtered.length === 0) {
      return { success: true, output: statusFilter ? `No tasks with status "${statusFilter}".` : 'No active tasks.' };
    }

    // Format output — assigned to me first
    const mine = filtered.filter(t => t.assignedAgentId === this.agentId);
    const others = filtered.filter(t => t.assignedAgentId !== this.agentId);

    // Format each task with task_id + assigned agent + active job_id (when
    // present). Surfacing the job_id is what enables cross-agent flows like
    // `job_status({ job_id: ..., status: 'completed' })` — without this the
    // agent has no way to discover the job a foreign task is running on.
    const formatTask = (t: typeof filtered[number]): string => {
      const meta: string[] = [`task_id: ${t.id}`];
      if (t.assignedAgentId) meta.push(`agent: ${t.assignedAgentId}`);
      if (t.jobId) meta.push(`job_id: ${t.jobId}`);
      return `- [${t.status}] ${t.title} (${meta.join(', ')})${t.description ? `\n  ${t.description}` : ''}\n`;
    };

    let output = '';
    if (mine.length > 0) {
      output += '## Assigned to you\n';
      for (const t of mine) output += formatTask(t);
    }
    if (others.length > 0) {
      if (mine.length > 0) output += '\n';
      output += '## Other tasks\n';
      for (const t of others) output += formatTask(t);
    }

    return { success: true, output };
  }

  // Configuration tool execution
  private async executeUpdateConfigTool(input: Record<string, unknown>): Promise<ToolResult> {
    const monitoring = input.monitoring as {
      interval?: number | null;
      unit?: 'seconds' | 'minutes' | 'hours';
      reason?: string;
    } | undefined;

    const triggers = input.triggers as Record<string, unknown> | undefined;

    const results: string[] = [];

    // Handle monitoring configuration
    if (monitoring !== undefined) {
      let intervalMs: number | null = null;

      if (monitoring.interval !== null && monitoring.interval !== undefined) {
        const unit = monitoring.unit || 'minutes';
        const multipliers: Record<string, number> = {
          seconds: 1000,
          minutes: 60 * 1000,
          hours: 60 * 60 * 1000,
        };
        intervalMs = monitoring.interval * (multipliers[unit] || 60000);

        // Enforce minimum interval of 5 seconds
        if (intervalMs < 5000) {
          intervalMs = 5000;
        }
      }

      // Actually persist to database via AgentService
      this.deps.agentService.setMonitoringConfig(this.agentId, intervalMs);

      if (intervalMs) {
        const humanInterval = monitoring.interval + ' ' + (monitoring.unit || 'minutes');
        results.push(`Monitoring enabled: every ${humanInterval}`);
      } else {
        results.push('Monitoring disabled');
      }
    }

    // Handle trigger configuration (placeholder for future)
    if (triggers) {
      results.push(`Trigger settings noted: ${JSON.stringify(triggers)}`);
    }

    return {
      success: true,
      configUpdated: input,
      message: results.length > 0 ? results.join('. ') : 'No configuration changes made',
    };
  }

  // Operator tool execution (placeholder - needs full implementation)
  private async executeOperatorTool(toolName: string, input: Record<string, unknown>): Promise<ToolResult> {
    switch (toolName) {
      case 'propose_workers': {
        const workers = input.workers as Array<{ name: string; jobTitle: string; description: string; instructions: string }>;
        const context = input.context as string | undefined;
        return {
          success: true,
          workerProposalRequest: { workers, context },
        };
      }

      case 'find_project_files': {
        if (!this.deps.fileService) {
          return { success: false, error: 'File service not available' };
        }
        // Fix pass (Finding 2): always project-scoped — refuse before
        // touching fileService for a no-root untrusted job (see find_files
        // above for the full rationale).
        if (this.deps.accessGuard?.requiresRootButHasNone(this.jobId)) {
          return { success: true, files: [] };
        }
        const pattern = input.pattern as string;
        // Task 19 (P1): see executeProjectFileTool's `root` comment above.
        const root = this.deps.accessGuard?.jobRoot(this.jobId);
        // Search-oracle fix (P1): `deny` drops a denied file (e.g. .env)
        // before findFiles ever stats it, not just from the returned array.
        const matches = this.filterDeniedResults(
          await this.deps.fileService.findFiles(this.agentId, pattern, 'project', root, this.denyPredicate()),
          m => m.path
        );
        return {
          success: true,
          files: matches.map(m => ({ name: m.path.split('/').pop() || '', path: m.path, isDirectory: false, size: m.size })),
        };
      }

      case 'search_project': {
        if (!this.deps.fileService) {
          return { success: false, error: 'File service not available' };
        }
        // Fix pass (Finding 2): always project-scoped — refuse before
        // touching fileService for a no-root untrusted job (see find_files
        // above for the full rationale).
        if (this.deps.accessGuard?.requiresRootButHasNone(this.jobId)) {
          return { success: true, matches: [] };
        }
        const query = input.query as string;
        const filePattern = input.filePattern as string | undefined;
        const caseSensitive = input.caseSensitive as boolean | undefined;
        // Task 19 (P1): see executeProjectFileTool's `root` comment above.
        const root = this.deps.accessGuard?.jobRoot(this.jobId);
        // Search-oracle fix (P1): `deny` drops a denied file (e.g. .env)
        // before searchFiles ever reads it — closing the read-then-filter
        // gap where the denied file's content could perturb the (now-fixed)
        // regex state or otherwise leak via the read itself, not just show
        // up in the result.
        const matches = this.filterDeniedResults(
          await this.deps.fileService.searchFiles(this.agentId, query, {
            glob: filePattern,
            scope: 'project',
            // The tool has advertised this parameter all along while the
            // engine hard-coded case-insensitive; a documented input that is
            // silently dropped is worse than no input at all.
            caseSensitive,
            contextLines: 2,
            root,
            deny: this.denyPredicate(),
          }),
          m => m.file
        );
        return { success: true, matches };
      }

      default:
        return { success: false, error: `Unknown operator tool: ${toolName}` };
    }
  }

  // ---------------------------------------------------------------------------
  // modify_workflow tool
  //
  // Delegates entirely to the shared handleModifyWorkflow handler so the same
  // logic (validation, destructive-op confirmation gate, apply, event emit)
  // applies whether the tool is called from the agent node's ToolAgentLoop or
  // from the terminal/http/file executors' stateAgentLoop.
  // ---------------------------------------------------------------------------

  private async executeModifyWorkflow(rawInput: unknown): Promise<ToolResult> {
    if (!this.deps.workflowService) {
      return { success: false, error: 'modify_workflow requires workflowService dependency (not wired in this context)' };
    }
    // Prefer externally-supplied target (template mode, A6+); fall back to job-mode construction.
    const target: WorkflowEditTarget = this.target
      ? this.target
      : this.jobId || this.deps.runId || this.deps.currentNodeId
        ? { kind: 'job', jobId: this.jobId ?? '', agentEntityId: this.agentId, runId: this.deps.runId ?? '', nodeId: this.deps.currentNodeId ?? '' }
        : (() => { throw new Error('modify_workflow: jobId required in this call site (template-mode wiring comes in task A6/B6)'); })();
    // Diagnostic: capture op shape on entry so we can see what the model
    // proposed when a failure leaves no other trace. (modify_workflow can
    // reject silently — the LLM may then hallucinate success in plain text,
    // and the user sees a stale graph with no clear cause in the logs.)
    try {
      const opsSummary = Array.isArray((rawInput as { ops?: unknown }).ops)
        ? ((rawInput as { ops: Array<{ kind?: string }> }).ops.map((o) => o?.kind ?? '?').join(',') +
           ` (${(rawInput as { ops: unknown[] }).ops.length} ops)`)
        : '(no ops)';
      console.log(`[modify_workflow] CALL target=${target.kind} ops=${opsSummary} input.bytes=${JSON.stringify(rawInput).length}`);
    } catch (_err) { /* logging must never throw */ }

    const result = await handleModifyWorkflow(rawInput, {
      target,
      workflowService: this.deps.workflowService,
      engine: this.deps.engine,
      approvalStore: this.deps.approvalStore,
      chatPoster: this.deps.chatPoster,
      awaiter: this.awaiter ?? this.awaiterResolver?.() ?? undefined,
      // The resolved edit target is the authoritative edit context. Job
      // targets (e.g. the design loop) carry their own `runId`/`nodeId`;
      // prefer them when the executor's per-run deps are absent so the
      // applied nodes get accurate `addedInRunId` provenance instead of an
      // empty string (which the post-apply schema rejects).
      runId:
        this.deps.runId ??
        (target.kind === 'job' ? target.runId : '') ??
        '',
      currentNodeId:
        this.deps.currentNodeId ??
        (target.kind === 'job' ? target.nodeId : '') ??
        '',
      agentId: this.agentId,
      editorChannelId: this.editorChannelId, // Use externally-supplied editorChannelId if present
      onTemplateWorkflowApplied: (agentEntityId, version) => {
        this.deps.eventBus?.emit(
          'agentWorkflow.updated',
          agentEntityId,
          version,
          this.editorChannelId ?? '',
        );
      },
      onJobWorkflowApplied: (jobId, updatedAt) => {
        const channelId = this.deps.jobService?.get(jobId)?.channelId ?? '';
        this.deps.eventBus?.emit('jobWorkflow.updated', jobId, updatedAt, channelId);
      },
      listSecretNames: this.deps.listSecretNames,
    });
    // Diagnostic: record the result so a `success:false` rejection is
    // visible alongside the entry log even when the LLM hallucinates
    // success in its follow-up text.
    try {
      if (!result.success) {
        const errPreview = typeof (result as { error?: unknown }).error === 'string'
          ? ((result as { error: string }).error.slice(0, 400))
          : JSON.stringify((result as { error?: unknown }).error).slice(0, 400);
        console.log(`[modify_workflow] RESULT REJECTED error=${errPreview}`);
      } else {
        const outPreview = typeof (result as { output?: unknown }).output === 'string'
          ? ((result as { output: string }).output.slice(0, 200))
          : JSON.stringify((result as { output?: unknown }).output ?? {}).slice(0, 200);
        console.log(`[modify_workflow] RESULT APPLIED ${outPreview}`);
      }
    } catch (_err) { /* logging must never throw */ }
    return result;
  }

  // ---------------------------------------------------------------------------
  // inspect_workflow tool
  //
  // Read-only companion to modify_workflow. Resolves the SAME edit target the
  // same way executeModifyWorkflow does (externally-supplied template/job
  // target preferred, job-mode construction fallback) and reads the current
  // topology via the SAME WorkflowService. No engine / approval / awaiter:
  // there are no side effects to gate.
  // ---------------------------------------------------------------------------

  private async executeInspectWorkflow(rawInput: unknown): Promise<ToolResult> {
    if (!this.deps.workflowService) {
      return { success: false, error: 'inspect_workflow requires workflowService dependency (not wired in this context)' };
    }
    const target: WorkflowEditTarget = this.target
      ? this.target
      : this.jobId || this.deps.runId || this.deps.currentNodeId
        ? { kind: 'job', jobId: this.jobId ?? '', agentEntityId: this.agentId, runId: this.deps.runId ?? '', nodeId: this.deps.currentNodeId ?? '' }
        : (() => { throw new Error('inspect_workflow: jobId required in this call site'); })();
    return handleInspectWorkflow(rawInput as Record<string, never>, {
      target,
      workflowService: this.deps.workflowService,
    });
  }

}
