/**
 * agentLoopFactory
 *
 * Shared construction layer for `ToolAgentLoop` instances. Both the legacy
 * chat path (`ToolLoopRunner`) and the workflow Agent node
 * (`agentRunnerAdapter`) build a Claude tool-using agent the same way: a
 * layered system prompt, a category-filtered tool list (plus per-agent MCP
 * tools), and a `ToolAgentLoop` wired to a `ServerToolExecutor` and
 * `ClaudeApiService`. Centralising that here lets the workflow path inherit
 * every prompt/tool capability the chat path has — including the agent's
 * persistent memory (context.md), todo list, and assigned-task awareness —
 * without duplicating ~150 lines of construction logic.
 *
 * Pure-construction module: no per-agent state is held here. Lifetime
 * concerns (conversation cache, abortController map, event re-broadcasting,
 * compression, queueing) remain with the caller.
 */

import {
  ToolAgentLoop,
  filterToolsByCategories,
  type Tool,
} from '@runhq/server-runtime';
import { isOpenStatus } from '@runhq/server-protocol';
import { ClaudeApiService } from './ClaudeApiService.js';
import { ServerToolExecutor } from './ServerToolExecutor.js';
import { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';

import type { Config } from '../config.js';
import type { TaskStore } from '../edition/contracts.js';
import type { AgentService } from './AgentService.js';
import type { ServerSettingsService } from './ServerSettingsService.js';
import type { JobService } from './JobService.js';
import type { TodoService } from './CanonicalTaskExecutionStateService.js';
import type { TerminalService } from './TerminalService.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';
import type { FileService } from './FileService.js';
import type { SSHService } from './SSHService.js';
import type { MCPClientManager } from './MCPClientManager.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { WorkflowService } from '../workflow/service.js';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import type { WorkflowEngineRef } from '../workflow/executors/base.js';
import type { WorkflowEditTarget } from '../workflow/editTarget.js';
import type { ActiveLoopHandle } from '../workflow/engine.js';
import type { WorktreeAccessGuard } from './WorktreeAccessGuard.js';

// ---------------------------------------------------------------------------
// Constants — exported for callers that want to enforce the same caps
// ---------------------------------------------------------------------------

export const MAX_CONTEXT_MD_CHARS = 8000;
export const MAX_TODO_MD_CHARS = 4000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Deps consumed by the factory. Required deps are needed for any agent loop;
 * optional deps gate prompt sections and tool capabilities (e.g. without
 * `fileService`, the agent has no persistent memory injected).
 *
 * Mirrors `ToolLoopRunnerDeps` so callers that already construct one can pass
 * it through — see the adapter in `ToolLoopRunner.run()`.
 */
export interface AgentLoopFactoryDeps {
  apiUrl: string;
  config: Config;
  dataDir: string;
  agentService: AgentService;
  serverSettingsService: ServerSettingsService;
  eventBus: ServerEventBus;

  jobService?: JobService;
  todoService?: TodoService;
  canonicalTaskApi?: TaskStore;
  terminalService?: TerminalService;
  terminalSessionManager?: TerminalSessionManager;
  fileService?: FileService;
  sshService?: SSHService;
  mcpClientManager?: MCPClientManager;

  /** Forwarded to ServerToolExecutor — used by job-running tools. */
  onDeclareRunning?: (jobId: string, reason: string, heartbeatMs?: number) => void;
  /** Forwarded to ServerToolExecutor — used by job_status tool. */
  onSetJobStatus?: (jobId: string, status: string, summary: string) => void;
  /** Forwarded to ServerToolExecutor — required for graph mutation tools. */
  workflowService?: WorkflowService;
  /**
   * Deny-glob guard (Task 12) — forwarded to ServerToolExecutor so its
   * project-file tools (read/list/write/append) honour the job's project
   * Worktree Access Rules the same way the workflow File node does.
   * Optional and a no-op for trusted/native jobs or when rules are disabled.
   */
  accessGuard?: WorktreeAccessGuard;
  /** Option B — sandboxed file ops for confined jobs (threaded to ServerToolExecutor). */
  sandboxedFileOps?: import('./SandboxedFileOps.js').SandboxedFileOps;
}

/**
 * Structural shape required for prompt composition. Both
 * `Agent` (chat-side, from ChannelService) and `AgentEntity` (workflow-side,
 * from AgentEntityService) satisfy this — callers don't need to convert.
 *
 * Field semantics:
 *   - `jobTitle`/`description`: AgentEntity calls it `description`, the chat
 *     `Agent` type calls it `jobTitle`. Pass whichever is present.
 *   - `config.mcpServers`: optional Record<serverName, McpServerConfig> blob
 *     used to spin up per-agent MCP clients.
 */
export interface AgentLike {
  id: string;
  name: string;
  serverId: string;
  systemPrompt?: string | null;
  jobTitle?: string | null;
  /** When true, system prompt is used verbatim (no platform rules injected). */
  rawSystemPrompt?: boolean;
  /** Parsed JSON config blob; only `mcpServers` is consulted here. */
  config?: Record<string, unknown> | null;
}

export interface ComposePromptOptions {
  /** Skip persistent memory injection (context.md, todo.md). */
  skipPersistentMemory?: boolean;
  /** Skip the per-agent assigned-task list. */
  skipAssignedTasks?: boolean;
  /** Inject the job_status tool guidance for this jobId. Omit to skip. */
  jobId?: string;
  /** Append step-level instructions under "## Step instructions" heading. */
  stepInstructions?: string;
  /**
   * AgentEntity ID used to match `task.assignedAgentId` for the "Assigned
   * Project Tasks" section. When agent.id is the channel ID (legacy chat
   * path, or workflow path passing channel ID for tool execution), this
   * separate field carries the entity ID so the filter still matches
   * assignments stored in the canonical task store.
   */
  agentEntityId?: string;
  /**
   * High-level objective resolved from the job's task record
   * (`allTaskDetails` → `taskDescription` → `taskTitle`). When non-empty,
   * injected as a `<main_objective>` block at the end of the composed prompt
   * so the LLM can use it to decide whether modifying the workflow graph
   * would materially advance the goal. Omitted when empty or absent.
   */
  mainObjective?: string;
  /**
   * Topology of the current workflow node and its outgoing edges, resolved
   * from the live job definition by `AgentNodeExecutor`. When non-empty,
   * injected as a `<workflow_topology>` block immediately after
   * `<main_objective>` so the agent can see what edges already exist before
   * deciding whether to call `modify_workflow`. Omitted when empty or absent
   * (headless / QuickTask runs without a live engine definition).
   */
  workflowTopology?: string;
}

export interface CreateAgentLoopOptions {
  agent: AgentLike;
  /** Per-execution job id — distinct from `taskId` (stable workspace task). */
  jobId?: string;
  /** Stable workspace task id (job.todoId), threaded for usage attribution. */
  taskId?: string;
  taskLabel?: string;
  channelId?: string;
  /** Per-call auth token for ClaudeApiService; falls back to anonymous. */
  authToken?: string;
  /**
   * External abort signal. When fired, the internal AbortController is
   * aborted and the loop is stopped. The factory creates an internal
   * controller regardless (so the caller can also stop the loop directly
   * via the returned controller).
   */
  externalAbortSignal?: AbortSignal;
  /**
   * Restrict tools to a subset of category names. When provided, the result
   * is the intersection of (server-default categories) ∩ (this list). When
   * omitted, server-default categories are used in full.
   */
  toolCategoryWhitelist?: string[];
  /** Cap loop iterations. Defaults to 100, matching the chat path. */
  maxActions?: number;
  /** Prompt composition options. */
  promptOptions?: ComposePromptOptions;
  /** Pre-composed system prompt — when provided, skips composition. */
  precomposedSystemPrompt?: string;
  /**
   * Pre-composed tool list — when provided, skips `buildAgentTools`. Used by
   * `AgentRun` to apply a name-based tool policy after the standard category
   * filter has run. The caller is responsible for ensuring the tool list is
   * consistent with `opts.agent.enabledTools` (i.e. don't pass tools the
   * agent isn't entitled to).
   */
  precomposedTools?: Tool[];
  /**
   * Surface-scoped tool definitions concatenated onto the universal tool
   * list passed to ToolAgentLoop. Each entry must have a matching dispatch
   * handler in `additionalToolHandlers` — the LLM needs the schema; the
   * executor needs the implementation. Used by workflow-node executors to
   * inject node-scoped tools like `terminal_run` (pre-bound to a terminalId)
   * or `route(edgeId)` (with a dynamic edge enum).
   */
  additionalTools?: Tool[];
  /**
   * Dispatch handlers for `additionalTools`. Each handler receives the tool's
   * `input` payload and returns the standard `ToolResult` shape. ServerToolExecutor
   * checks this map AFTER all built-in tool branches; universal tool names
   * always win on collision.
   */
  additionalToolHandlers?: ReadonlyMap<string, (input: Record<string, unknown>) => Promise<import('@runhq/server-runtime').ToolResult>>;
  /**
   * Workflow run ID — threaded to ServerToolExecutor so the `modify_workflow`
   * handler can identify the current run when mutating the graph.
   */
  runId?: string;
  /**
   * Workflow node ID currently executing — threaded to ServerToolExecutor so
   * `modify_workflow` can stamp `byNodeId` on emitted events.
   */
  currentNodeId?: string;
  /**
   * WorkflowEngine reference — forwarded to ServerToolExecutor so tool
   * handlers can call `engine.getActiveLoop` / `engine.emitWorkflowEvent`.
   * Optional: omitted on the legacy chat path where no engine is present.
   */
  engine?: WorkflowEngineRef;
  /**
   * Chat poster — forwarded to ServerToolExecutor so the `modify_workflow`
   * handler can post assistant replies to the job's backing chat channel.
   * Optional: omitted on the legacy chat path and headless workflow runs.
   */
  chatPoster?: AgentChatPoster;
  /**
   * Typed destructive-op approval store — forwarded to ServerToolExecutor so
   * the `modify_workflow` handler can gate destructive batches on an explicit
   * approve/reject decision (POST /api/workflow-approvals/:token) instead of
   * agent-interpreted free text. Optional: when omitted the handler falls
   * back to the legacy free-text await.
   */
  approvalStore?: import('../workflow/destructiveOpApproval.js').PendingApprovalStore;
  /** Workflow edit target — forwarded to ServerToolExecutor for modify_workflow dispatch. */
  target?: WorkflowEditTarget;
  /** Active-loop handle used by destructive-op confirmation. Template mode supplies this directly. */
  awaiter?: ActiveLoopHandle;
  /** Editor chat channel id — required when target.kind === 'template'. */
  editorChannelId?: string;
  /**
   * Resolver for the awaiter — called lazily by ServerToolExecutor at
   * modify_workflow dispatch time. Lets AgentRun wire the active-loop handle
   * without a forward-reference problem: the handle is built after the loop,
   * so a resolver closure captures the variable by reference and returns it
   * when the tool eventually fires.
   */
  awaiterResolver?: () => ActiveLoopHandle | null;
  /**
   * Existing Secret Variable NAMES for the workflow's project — threaded to
   * ServerToolExecutor so `modify_workflow` warns about referenced secrets
   * that don't exist. Names only, never values.
   */
  listSecretNames?: () => readonly string[];
}

export interface CreateAgentLoopResult {
  loop: ToolAgentLoop;
  claudeService: ClaudeApiService;
  abortController: AbortController;
  systemPrompt: string;
  tools: Tool[];
}

// ---------------------------------------------------------------------------
// composeAgentSystemPrompt
// ---------------------------------------------------------------------------

/**
 * Build the layered system prompt the chat agent receives:
 *
 *   1. Server default prompt              (server-wide baseline)
 *   2. Agent identity                     (name + jobTitle + agent.systemPrompt)
 *   3. Persistent memory (context.md)     (if fileService wired)
 *   4. Task list (todo.md)                (if fileService wired)
 *   5. Assigned project tasks             (if todoService wired; non-done only)
 *   6. Job-status guidance                (if jobId provided)
 *   7. Step instructions                  (workflow node-level only)
 *
 * Sections 3-6 are skippable via `ComposePromptOptions`. Each section is
 * best-effort: a missing fileService or task-read failure logs a warning and
 * skips that section rather than throwing — composition must never block a
 * run.
 *
 * Side effect: when fileService is wired and an agent has no `context.md` or
 * `todo.md`, the factory writes initial templates so future runs have stable
 * memory. This is the existing legacy behaviour — preserved here so the
 * workflow path also bootstraps these files.
 */
export async function composeAgentSystemPrompt(
  deps: AgentLoopFactoryDeps,
  agent: AgentLike,
  opts: ComposePromptOptions = {},
): Promise<string> {
  let prompt = deps.serverSettingsService.getEffectiveSystemPrompt(agent.serverId);

  // ---------- Layer 2: Agent identity ----------
  const identityParts: string[] = [];
  if (agent.name) identityParts.push(`Your name is "${agent.name}".`);
  if (agent.jobTitle) identityParts.push(`Your description/instructions: ${agent.jobTitle}`);
  if (agent.systemPrompt) identityParts.push(`\n${agent.systemPrompt}`);
  if (identityParts.length > 0) {
    prompt += `\n\n## Agent Identity\n\n${identityParts.join('\n')}`;
  }

  // ---------- Layer 3: context.md ----------
  if (!opts.skipPersistentMemory && deps.fileService) {
    try {
      let agentContext = await deps.fileService.readAgentContext(agent.id);
      if (!agentContext) {
        const initialContext = `# Agent Context

_Created: ${new Date().toISOString()}_

## About Me
- **Name**: ${agent.name}
- **Role**: General Assistant

## Corrections
(Things I've been corrected on - mistakes to avoid)

## Procedures
(Procedures and workflows that work well)

## Facts
(Important information about the project, paths, configurations, etc.)
`;
        await deps.fileService.writeFile(agent.id, 'context.md', initialContext);
        agentContext = initialContext;
        console.log(`[agentLoopFactory] Created initial context.md for agent ${agent.id}`);
      }
      if (agentContext) {
        if (agentContext.length > MAX_CONTEXT_MD_CHARS) {
          console.warn(
            `[agentLoopFactory] context.md for ${agent.id} truncated from ` +
            `${agentContext.length} to ${MAX_CONTEXT_MD_CHARS} chars`,
          );
          agentContext = agentContext.slice(0, MAX_CONTEXT_MD_CHARS) + '\n\n[... truncated ...]';
        }
        prompt += `\n\n## Your Persistent Memory (context.md)\n\n${agentContext}`;
      }
    } catch (err) {
      console.warn(`[agentLoopFactory] Failed to read/create agent context: ${err}`);
    }

    // ---------- Layer 4: todo.md ----------
    try {
      let agentTodo = await deps.fileService.readAgentTodo(agent.id);
      if (!agentTodo) {
        const initialTodo = `# Tasks\n\n## Current\n(no tasks yet)\n\n## Done\n(no completed tasks)\n`;
        await deps.fileService.writeAgentTodo(agent.id, initialTodo);
        agentTodo = initialTodo;
        console.log(`[agentLoopFactory] Created initial todo.md for agent ${agent.id}`);
      }
      if (agentTodo) {
        if (agentTodo.length > MAX_TODO_MD_CHARS) {
          console.warn(
            `[agentLoopFactory] todo.md for ${agent.id} truncated from ` +
            `${agentTodo.length} to ${MAX_TODO_MD_CHARS} chars`,
          );
          agentTodo = agentTodo.slice(0, MAX_TODO_MD_CHARS) + '\n\n[... truncated ...]';
        }
        prompt += `\n\n## Your Task List (todo.md)\n\n${agentTodo}`;
      }
    } catch (err) {
      console.warn(`[agentLoopFactory] Failed to read/create agent todo: ${err}`);
    }
  }

  // ---------- Layer 5: Assigned project tasks ----------
  if (!opts.skipAssignedTasks && deps.todoService && deps.canonicalTaskApi) {
    try {
      const taskReadService = new WorkspaceTaskReadService(
        deps.config,
        deps.canonicalTaskApi,
        deps.todoService,
        deps.jobService,
        deps.eventBus,
      );
      const allTasks = await taskReadService.list({ serverId: agent.serverId, includeArchived: true });
      const activeTasks = allTasks.filter(t => isOpenStatus(t.status));
      // task.assignedAgentId stores the AgentEntity ID. Match against
      // agentEntityId when supplied (workflow path passes channel ID as
      // agent.id for tool-execution scope, but tasks live under entity ID).
      const filterAgentId = opts.agentEntityId ?? agent.id;
      const assignedTasks = activeTasks.filter(t => t.assignedAgentId === filterAgentId);
      const otherActiveCount = activeTasks.length - assignedTasks.length;

      if (assignedTasks.length > 0) {
        const taskLines = assignedTasks
          .map(t => `- [${t.status}] ${t.title} (task_id: ${t.id})${t.description ? ` — ${t.description}` : ''}`)
          .join('\n');
        prompt +=
          `\n\n## Assigned Project Tasks\n\nTasks currently assigned to you:\n\n${taskLines}\n\n` +
          `Use \`task_status\` to change status as you make progress ` +
          `(e.g. in_progress → done when work is complete and the PR is up) and \`task_comment\` to post updates when ` +
          `you have significant progress, concerns, or questions. The user monitors task status ` +
          `and comments — this is your primary way of communicating progress.`;
      }

      // Cross-agent visibility: surface that other agents' tasks exist and are
      // discoverable. The task_status / task_comment tools accept any task_id,
      // so a reviewer-style agent (or any agent explicitly asked to coordinate
      // across the project) can act on them without needing per-agent
      // permissions. Default workers won't reach for other tasks unprompted —
      // their assigned set is what the prompt highlights as priority work.
      if (otherActiveCount > 0) {
        prompt +=
          `\n\n## Tasks Assigned to Other Agents\n\n` +
          `There are ${otherActiveCount} active task(s) assigned to other agents on this server. ` +
          `Call \`task_list\` to see them, then \`task_status\` / \`task_comment\` to act on any of ` +
          `them when relevant — e.g. when reviewing another agent's work, coordinating across a ` +
          `team, or when the user explicitly asks you to. Don't volunteer to change status of ` +
          `another agent's task unprompted; focus on yours unless asked.`;
      }
    } catch (err) {
      console.warn(`[agentLoopFactory] Failed to load assigned tasks: ${err}`);
    }
  }

  // ---------- Layer 6: Job-status guidance ----------
  if (opts.jobId) {
    prompt +=
      `\n\n## Job Status\n\nYou have an active job (${opts.jobId}). You MUST call ` +
      `\`job_status\` to signal progress on YOUR own job:\n` +
      `- When your work is complete: \`job_status({ status: "completed", summary: "..." })\`\n` +
      `- If you're stuck or need user input: \`job_status({ status: "needs_help", summary: "..." })\`\n\n` +
      `Always call \`job_status\` when you finish your work — this is how the user knows ` +
      `the job is done.\n\nIMPORTANT: Do NOT call \`job_status\` (without job_id) when ` +
      `delegating work via \`stop_chat\`. The subprocess is still working on your behalf — ` +
      `the job remains active. Only call \`job_status\` when ALL work (including delegated ` +
      `work) is truly complete.\n\n` +
      `Cross-agent: \`job_status\` accepts an optional \`job_id\` parameter to act on ` +
      `another agent's job (e.g. when reviewing or coordinating cross-agent work, or when ` +
      `the user explicitly asks you to end a job by name/id). Use \`task_list\` to discover ` +
      `tasks and their associated jobs. Don't end another agent's job unprompted.`;
  }

  // ---------- Layer 7: Step instructions (workflow node) ----------
  if (opts.stepInstructions) {
    prompt += `\n\n## Step instructions\n\n${opts.stepInstructions}`;
  }

  // ---------- Layer 8: Main objective (workflow node) ----------
  // Rendered as an XML block so the LLM can identify it as structured
  // context rather than free-form instructions. The guidance sentence
  // specifically calls out `modify_workflow` so the LLM understands the
  // intent: graph mutation is allowed only when it materially advances the
  // stated goal. Omitted when objective is empty so headless/cron runs
  // without task metadata don't receive a misleading empty block.
  const mainObjective = (opts.mainObjective ?? '').trim();
  if (mainObjective) {
    prompt +=
      `\n\n<main_objective>\n${mainObjective}\n</main_objective>\n\n` +
      `If an existing outgoing edge cannot advance this objective, you may call \`modify_workflow\` ` +
      `to add a new node + edge. Only modify the graph when it materially advances the objective.`;
  }

  const workflowTopology = (opts.workflowTopology ?? '').trim();
  if (workflowTopology) {
    prompt +=
      `\n\n<workflow_topology>\n${workflowTopology}\n</workflow_topology>\n\n` +
      `Use this topology to decide whether to take an existing edge (via your turn-end behavior) ` +
      `or to add a new node/edge via \`modify_workflow\`. Modify only when no existing edge can advance the main objective.`;
  }

  return prompt;
}

// ---------------------------------------------------------------------------
// buildAgentTools
// ---------------------------------------------------------------------------

/**
 * Dedupe a tool list by name. Later occurrences WIN — used so node-scoped
 * additionalTools (terminal_run pre-bound to a sessionId, etc.) shadow
 * the universal versions from buildAgentTools. Anthropic rejects requests
 * with duplicate tool names (HTTP 400: "Tools: Tool names must be unique."),
 * so this dedupe is a correctness fix, not optimization.
 *
 * Exported for direct unit testing of the merge semantics — the actual
 * call site in createAgentLoop is the load-bearing one.
 */
export function dedupeToolsByName(tools: readonly Tool[]): Tool[] {
  const byName = new Map<string, Tool>();
  for (const t of tools) byName.set(t.name, t);
  return Array.from(byName.values());
}

/**
 * Resolve the final tool list for an agent run. Combines:
 *   1. Server-default categories filtered to a Tool[]
 *   2. Per-agent MCP tools (if mcpClientManager wired and agent.config.mcpServers set)
 *
 * `categoryWhitelist` further restricts to a subset of categories — used by
 * the workflow Agent node so a single step can be scoped to e.g. read-only
 * tools without changing server-wide settings.
 */
export async function buildAgentTools(
  deps: AgentLoopFactoryDeps,
  agent: AgentLike,
  categoryWhitelist?: string[],
  jobId?: string | null,
): Promise<Tool[]> {
  const serverCategories = deps.serverSettingsService.getEffectiveToolCategories(agent.serverId);

  // Intersect with the optional whitelist: a category survives only if BOTH
  // the server has it enabled AND the whitelist includes it. Categories
  // omitted from the whitelist are forced false even if server-enabled.
  const effectiveCategories: Record<string, boolean> = categoryWhitelist
    ? Object.fromEntries(
        Object.entries(serverCategories).map(([cat, on]) => [cat, on && categoryWhitelist.includes(cat)]),
      )
    : (serverCategories as Record<string, boolean>);

  const filteredTools = filterToolsByCategories(effectiveCategories);

  let allTools = filteredTools;
  const mcpServers = agent.config?.mcpServers as Record<string, unknown> | undefined;
  // FAIL CLOSED: an untrusted (widget-origin) job gets NO per-agent MCP tools.
  // MCP servers run as UNSANDBOXED server subprocesses (with configured env +
  // Secret Variables) — outside both the bwrap PTY and the WorktreeAccessGuard —
  // so an MCP filesystem/shell/env server would hand a prompt-injected agent a
  // clean read of sibling projects / secrets. Trusted/native jobs are unchanged.
  const untrusted = jobId ? deps.jobService?.get(jobId)?.untrusted === true : false;
  if (untrusted && mcpServers && Object.keys(mcpServers).length > 0) {
    console.warn(`[agentLoopFactory] Skipping ${Object.keys(mcpServers).length} MCP server(s) for UNTRUSTED job ${jobId} (agent ${agent.id}) — MCP bypasses confinement`);
  } else if (mcpServers && Object.keys(mcpServers).length > 0 && deps.mcpClientManager) {
    try {
      const mcpTools = await deps.mcpClientManager.ensureServers(agent.id, mcpServers as any);
      allTools = [...filteredTools, ...mcpTools];
      console.log(`[agentLoopFactory] Loaded ${mcpTools.length} MCP tools for ${agent.id}`);
    } catch (err) {
      console.error(`[agentLoopFactory] Failed to load MCP tools for ${agent.id}:`, err);
    }
  }

  return allTools;
}

// ---------------------------------------------------------------------------
// buildEnvironmentState
// ---------------------------------------------------------------------------

/**
 * Build the dynamic "## Active Resources" block listing the terminals the
 * agent currently owns. Returns null when there's nothing to
 * report — the loop omits the section in that case.
 *
 * For idle terminals, includes the last few lines of output so the agent
 * can see prompts, errors, or interactive programs waiting for input.
 */
export async function buildEnvironmentState(
  deps: AgentLoopFactoryDeps,
  agentId: string,
): Promise<string | null> {
  const parts: string[] = [];

  if (deps.terminalSessionManager) {
    const sessions = deps.terminalSessionManager.getSessionsForAgent(agentId);
    if (sessions.length > 0) {
      parts.push('Terminals:');
      for (const s of sessions) {
        const idleSec = Math.round((Date.now() - s.lastActivityAt) / 1000);
        const idleStr = idleSec < 60 ? `${idleSec}s ago` : `${Math.round(idleSec / 60)}m ago`;
        const cliStr = s.detectedCli ? ` [${s.detectedCli}]` : '';
        const labelStr = ` (${s.label}${cliStr})`;
        const cmdStr = s.lastCommand ? ` | last cmd: ${s.lastCommand}` : '';

        // ACTIVE (<3s), IDLE (>=10s), or in-between. Only surface output hints
        // when idle to avoid reading mid-stream output.
        let statusTag = '';
        let outputHint = '';
        if (idleSec >= 10) {
          const cleanLog = deps.terminalSessionManager.getCleanLog(s.id);
          if (cleanLog) {
            const lines = cleanLog.split('\n').filter(l => l.trim().length > 0);
            const tail = lines.slice(-30).map(l => l.trim().slice(0, 200));
            if (tail.length > 0) {
              const lastLine = tail[tail.length - 1];
              const looksLikePrompt = /[?:>\$#❯%]\s*$/.test(lastLine)
                || /\(y\/n\)/i.test(lastLine)
                || /press\s+(enter|any key|return)/i.test(lastLine)
                || /confirm/i.test(lastLine)
                || /password/i.test(lastLine)
                || /\[Y\/n\]/i.test(lastLine);

              // For AI CLIs, an apparent prompt may just be echo of the
              // agent's own keystrokes — check for substantive new output.
              if (looksLikePrompt && s.detectedCli) {
                const newBytes = deps.terminalSessionManager!.getNewOutputSinceWrite(s.id);
                if (newBytes < 20) {
                  statusTag = ' [PROCESSING — AI CLI is working, do NOT send input]';
                } else {
                  statusTag = ' [WAITING FOR INPUT]';
                }
              } else {
                statusTag = looksLikePrompt ? ' [WAITING FOR INPUT]' : ' [IDLE]';
              }
              outputHint = `\n    Last output:\n${tail.map(l => `      ${l}`).join('\n')}`;
            }
          }
        } else if (idleSec <= 3) {
          statusTag = ' [ACTIVE]';
        }

        parts.push(`  ${s.id}${labelStr} | cwd: ${s.cwd} | last activity: ${idleStr}${cmdStr}${statusTag}${outputHint}`);
      }
    }
  }

  if (parts.length === 0) return null;

  return `## Active Resources\n\n` + parts.join('\n') +
    `\n\nReuse existing terminals. Only create new ones for genuinely separate tasks.`;
}

// ---------------------------------------------------------------------------
// createAgentLoop
// ---------------------------------------------------------------------------

/**
 * Construct a fully-wired `ToolAgentLoop` ready to `start()` or `resume()`.
 *
 * The caller is responsible for:
 *   - Subscribing to loop events (`tool:start`, `claude:response`, etc.)
 *   - Deciding when to call `loop.start(prompt, existingMessages)`
 *   - Tracking and tearing down the returned `abortController`
 *
 * The returned `abortController` is also wired to `externalAbortSignal` if
 * provided — callers that already have a higher-level cancel signal (e.g.
 * the workflow engine) can pass it through and rely on a single source of
 * truth for cancellation.
 */
export async function createAgentLoop(
  deps: AgentLoopFactoryDeps,
  opts: CreateAgentLoopOptions,
): Promise<CreateAgentLoopResult> {
  const abortController = new AbortController();

  if (opts.externalAbortSignal) {
    if (opts.externalAbortSignal.aborted) {
      abortController.abort();
    } else {
      opts.externalAbortSignal.addEventListener('abort', () => abortController.abort(), { once: true });
    }
  }

  const claudeService = new ClaudeApiService(deps.apiUrl, opts.authToken, abortController.signal);

  const toolExecutor = new ServerToolExecutor(opts.agent.id, opts.jobId ?? null, {
    config: deps.config,
    terminalService: deps.terminalService,
    terminalSessionManager: deps.terminalSessionManager,
    fileService: deps.fileService,
    sshService: deps.sshService,
    agentService: deps.agentService,
    jobService: deps.jobService,
    todoService: deps.todoService,
    canonicalTaskApi: deps.canonicalTaskApi,
    eventBus: deps.eventBus,
    onInstanceCreated: (agentId: string, instance: any) =>
      deps.eventBus.emit('instance:created', agentId, instance),
    claudeService,
    onDeclareRunning: deps.onDeclareRunning,
    onSetJobStatus: deps.onSetJobStatus,
    mcpClientManager: deps.mcpClientManager,
    workflowService: deps.workflowService,
    accessGuard: deps.accessGuard,
    sandboxedFileOps: deps.sandboxedFileOps,
    runId: opts.runId,
    currentNodeId: opts.currentNodeId,
    engine: opts.engine,
    approvalStore: opts.approvalStore,
    chatPoster: opts.chatPoster,
    additionalToolHandlers: opts.additionalToolHandlers,
    target: opts.target,
    awaiter: opts.awaiter,
    editorChannelId: opts.editorChannelId,
    awaiterResolver: opts.awaiterResolver,
    listSecretNames: opts.listSecretNames,
  });

  const systemPrompt = opts.precomposedSystemPrompt
    ?? await composeAgentSystemPrompt(deps, opts.agent, opts.promptOptions);

  const baseTools = opts.precomposedTools
    ?? await buildAgentTools(deps, opts.agent, opts.toolCategoryWhitelist, opts.jobId);
  // Merge base + additional with additionalTools WINNING on name collision.
  // Node-scoped tools (e.g. terminal_run pre-bound to a specific sessionId)
  // intentionally shadow their universal namesakes. Naive concatenation
  // would send Claude duplicate names, which Anthropic rejects with a 400
  // "Tools: Tool names must be unique." The dedupe is mandatory; the
  // shadow semantics are documented in the terminal/http/file
  // executors that pass these tools.
  const tools = opts.additionalTools && opts.additionalTools.length > 0
    ? dedupeToolsByName([...baseTools, ...opts.additionalTools])
    : baseTools;

  const loop = new ToolAgentLoop(
    {
      agentId: opts.agent.id,
      agentLabel: opts.agent.name,
      taskId: opts.taskId,
      taskLabel: opts.taskLabel,
      channelId: opts.channelId,
      jobId: opts.jobId,
      systemPrompt,
      maxActions: opts.maxActions ?? 100,
      getEnvironmentState: () => buildEnvironmentState(deps, opts.agent.id),
      rawSystemPrompt: opts.agent.rawSystemPrompt ?? false,
    },
    claudeService,
    toolExecutor,
    tools,
  );

  return { loop, claudeService, abortController, systemPrompt, tools };
}
