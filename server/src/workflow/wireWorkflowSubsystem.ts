/**
 * wireWorkflowSubsystem
 *
 * Constructs all workflow engine pieces behind the WORKFLOWS_V1 feature flag
 * and returns them. Route registration is NOT done here — the caller
 * (createHttpServer in http/server.ts) is responsible for mounting routes so
 * that CRUD routes inherit the api sub-app's bearer-token auth middleware and
 * the webhook / cron-fire routes are registered on the root app.
 *
 * Call site (server.ts):
 *
 *   const workflowSubsystem = wireWorkflowSubsystem({ db, config, agentEntities, jobService, eventBus });
 *   const app = createHttpServer({ ..., workflowSubsystem });
 *   if (workflowSubsystem) {
 *     eventBus.on('workflow:event', (jobId, event) =>
 *       wsServer?.broadcast({ type: 'workflow:event', jobId, event } as any, 'agents'));
 *   }
 */

import type { DrizzleDb } from '../db/index.js';
import type { Config } from '../config.js';
import type { TaskStore } from '../edition/contracts.js';
import { claudeProjectRoots, codexSessionRoots } from '../services/coderHome.js';
import type { AgentEntityService } from '../services/AgentEntityService.js';
import type { JobService } from '../services/JobService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { ProjectService } from '../services/TankService.js';
import type { TerminalSessionManager } from '../services/TerminalSessionManager.js';
import type { ChannelService } from '../services/ChannelService.js';
import { PendingApprovalStore } from './destructiveOpApproval.js';
import type { AgentService } from '../services/AgentService.js';
import type { ServerSettingsService } from '../services/ServerSettingsService.js';
import type { TerminalService } from '../services/TerminalService.js';
import type { FileService } from '../services/FileService.js';
import type { SSHService } from '../services/SSHService.js';
import type { MCPClientManager } from '../services/MCPClientManager.js';

import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import { AgentMemoryStore } from './agentMemoryStore.js';
import { buildRepairRunner, type RepairRunnerDeps } from './repair/repairRunner.js';
import { WorkflowEngine } from './engine.js';
import type { WsBroadcaster } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowRunEventsStore } from './runEventsStore.js';
import { ChatLogBroadcaster } from './chatLogBroadcaster.js';
import { WorkflowStateChannel } from '../ws/workflowStateChannel.js';
import { NodeExecutorRegistry } from './executors/base.js';
import { TriggerNodeExecutor } from './executors/trigger.js';
import { TerminalNodeExecutor } from './executors/terminal.js';
import { LiveCoderNodeExecutor } from './executors/liveCoder.js';
import { HttpNodeExecutor } from './executors/http.js';
import { FileNodeExecutor } from './executors/file.js';
import { ChatNodeExecutor } from './executors/chat.js';
import { WorktreeNodeExecutor } from './executors/worktree.js';
import { EndNodeExecutor } from './executors/end.js';
import { TriggerRouter } from './triggerRouter.js';
import type { Scheduler } from '../edition/contracts.js';
import { startAgentRun } from '../agent/AgentRun.js';
import type { AgentRunStarter } from '../agent/types.js';
import type { AgentLike, AgentLoopFactoryDeps } from '../services/agentLoopFactory.js';
import type { AgentEntity } from '@runhq/server-protocol';
import { makeJobContextResolver, type JobWorktreeRestorer } from './jobContextResolver.js';
import { makeTerminalSessionResolver } from './terminalResolver.js';
import { makeWorkflowChatNotifier } from './workflowChatNotifier.js';
import { runBackfill, backfillJobWorkflows } from './backfill.js';
import { recoverOrphanedRuns } from './recoverOrphanedRuns.js';
import { backfillWorkflowChannels } from './channelBackfill.js';
import { sweepOldRuns } from './retentionSweep.js';
import type { TodoService } from '../services/CanonicalTaskExecutionStateService.js';
import { TaskExecutionContextService } from '../services/TaskExecutionContextService.js';
import { WorkspaceTaskReadService } from '../services/WorkspaceTaskReadService.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexSessionStore, accountHome, defaultRolloutRoot } from './codexSession.js';
import { ClaudeConversationStore } from '../services/claudeSessions/claudeConversationStore.js';
import { coderRunsUnderShell } from './coderPtyOwnership.js';
export { coderRunsUnderShell } from './coderPtyOwnership.js';
import type { CoderSessionRef } from './executors/liveCoderDelivery.js';
import { jobCoderConversation, jobCoderDisposition, type JobCoderDisposition } from './jobCoderDisposition.js';
import { JobTranscriptService } from '../services/jobTranscript.js';
import { findCodexRollout } from '../services/codexSessions/codexRolloutReplay.js';
import type { ClaudeCodeSessionManager } from '../services/ClaudeCodeSessionManager.js';
import type { CodexChatSessionManager } from '../services/codexSessions/CodexChatSessionManager.js';
import type { CoderConfinement } from '../services/coderSandbox.js';
import { JobCodexSessionService } from '../services/codexSessions/JobCodexSessionService.js';
import { JobClaudeSessionService } from '../services/claudeSessions/JobClaudeSessionService.js';

export interface WireWorkflowDeps {
  db: DrizzleDb;
  config: Config;
  /**
   * Who holds and fires schedules (cron triggers, chat schedules, scheduled
   * deploys): the edition's (`ServerEdition.createScheduler`: the cloud's
   * mirror into RunHQ's API, Community's in-process `LocalScheduler`).
   * Absent: nothing can fire a schedule on this server.
   */
  scheduler?: Scheduler;
  agentEntities: AgentEntityService;
  jobService: JobService;
  eventBus: ServerEventBus;
  /**
   * Project service — used by the File node executor to resolve the per-project
   * sandbox root (project.startingFolder) from a job's projectId.
   */
  projectService: ProjectService;
  /**
   * Git worktree manager — used by the Worktree node executor to provision an
   * isolated branch/worktree per job. Optional: when absent, Worktree nodes
   * fail at run-time with a clear "not wired" error (deterministic + visible).
   */
  worktreeManager?: import('../services/WorktreeManager.js').WorktreeManager;
  /**
   * Optional todo service — when present, the workflow engine populates
   * `ctx.$job` with task metadata so workflow Terminal/HTTP nodes can use
   * `{{$job.taskId}}`, `{{$job.allTaskDetails}}`, etc.
   */
  todoService?: TodoService;
  /** Ticket store; `ctx.$job` task metadata needs it alongside `todoService`. */
  canonicalTaskApi?: TaskStore;
  /**
   * Optional terminal session manager — when wired, Terminal nodes with
   * `runIn: 'session'` (the default once provided) type their command into
   * the visible chat-channel terminal pane instead of spawning a headless
   * child_process. This mirrors the legacy `jobStartCommand` UX so users
   * see and can interact with claude/codex on job start.
   */
  terminalManager?: TerminalSessionManager;
  /** Stream-json owner used when a new job was snapshotted to Chat. */
  claudeCodeManager?: ClaudeCodeSessionManager;
  /** The Codex chat backend — a chat-snapshotted job on a Codex graph runs its coder here. */
  codexChatManager?: CodexChatSessionManager;
  /**
   * The sandbox a job's chat-owned coder runs in — the one its terminal runs
   * in — or null when it runs as the account. Same resolver as the HTTP chat
   * routes.
   */
  coderConfinement?: (jobId: string, agentId: string) => CoderConfinement | null;
  /** The job-scoped env a job's terminal shell gets; a chat-owned coder needs the same for the `runhq` CLI. */
  jobEnv?: (jobId: string) => Record<string, string>;
  /** `codex app-server` config overrides for a job's chat-owned Codex (its project's coder gateway). */
  codexConfig?: (jobId: string) => string[];
  /** Whether a job's Codex goes to its project's coder gateway (no ChatGPT sign-in needed). */
  codexGateway?: (jobId: string) => boolean;
  /**
   * Optional channel service — when wired, Agent nodes with `postToChat`
   * (default true) persist their reply as an assistant chat message in the
   * job's backing channel and broadcast `agent:message` so the user sees
   * the reply in the chat panel. Mirrors legacy `agentRunner.run` UX.
   */
  channelService?: ChannelService;

  /**
   * Typed destructive-op approval store. Threaded into every agentic
   * executor so the universal `modify_workflow` handler can gate
   * destructive batches on an explicit approve/reject decision
   * (POST /api/workflow-approvals/:token). When omitted the subsystem
   * constructs its own; expose `subsystem.approvalStore` to the HTTP layer
   * so the route resolves the SAME instance.
   */
  approvalStore?: import('./destructiveOpApproval.js').PendingApprovalStore;

  /**
   * @deprecated The Agent node executor was removed (Task 14). These fields
   * are retained on the interface so existing call-sites (server.ts) continue
   * to compile without changes. They are no longer consulted by any executor.
   */
  agentService?: AgentService;
  serverSettingsService?: ServerSettingsService;
  terminalService?: TerminalService;
  fileService?: FileService;
  sshService?: SSHService;
  mcpClientManager?: MCPClientManager;
  /** @deprecated See agentService above. */
  onDeclareRunning?: (jobId: string, reason: string, heartbeatMs?: number) => void;
  /** @deprecated See agentService above. */
  onSetJobStatus?: (jobId: string, status: string, summary: string) => void;
  /**
   * Last-resort auth-token resolver for workflow Claude calls.
   *
   * The shared `callClaude` prefers `config.workflowsServiceAuthToken` (set via
   * `WORKFLOWS_SERVICE_AUTH_TOKEN`). When that env var is absent — as it is on
   * every personal Fly machine today — the workflow subsystem falls back to
   * whatever user bearer token was most recently cached by ToolLoopRunner, the
   * same fallback the legacy agent path uses. Without this, terminal / http /
   * file nodes hit "Missing or invalid Authorization header" on the
   * BE proxy.
   *
   * Wire `() => toolLoopRunner.getLatestAuthToken()` from server.ts.
   */
  getLatestUserAuthToken?: () => string | undefined;

  /**
   * Project-scoped secret variables store. Wired from server.ts; enables the
   * engine to resolve `{{secret.*}}` placeholders and inject project secrets
   * into node execution via {@link RunSecretsReader}.
   */
  projectSecretsService?: import('../services/secrets/ProjectSecretsService.js').ProjectSecretsService;

  /**
   * Deny-glob guard (Task 12). Threaded into (a) the File node executor deps
   * (deterministic mode + the five agentic file_* tool handlers) and (b) the
   * AgentLoopFactoryDeps used to construct every agentic-mode ServerToolExecutor
   * in this subsystem — so a workflow-node agent's `read_project_file` etc.
   * honour the same Worktree Access Rules the File node does. No-op for
   * trusted/native jobs or when rules are disabled for the project.
   */
  worktreeAccessGuard?: import('../services/WorktreeAccessGuard.js').WorktreeAccessGuard;
  /**
   * Option B — sandboxed file ops. Forwarded into every workflow agent's
   * ServerToolExecutor so a confined (untrusted/widget) workflow-agent's file
   * tools run INSIDE bwrap rather than being denied (Option A). Omitted →
   * Option A fail-closed denial still applies.
   */
  sandboxedFileOps?: import('../services/SandboxedFileOps.js').SandboxedFileOps;
}

export interface WorkflowSubsystem {
  /** Stop the subsystem's own timers (the retention sweep); the server calls it on close, before the DB closes. */
  stop(): void;
  workflowSvc: WorkflowService;
  runSvc: WorkflowRunService;
  /**
   * Append-only persistence for engine-emitted WorkflowEvents.
   *
   * Exposed on the subsystem so HTTP routes (e.g. GET /runs/:runId/events
   * replay endpoint) and operator tooling (`run_inspect` in M5+) can read
   * events without each constructing their own store instance.
   */
  runEventsStore: WorkflowRunEventsStore;
  /**
   * Per-channel WebSocket fan-out for the canvas runtime view (M2). The
   * controller subscribes to `WorkflowEventBus` during construction so
   * every engine-emitted event reaches subscribed clients in seq order.
   * Reconnect-replay reads from {@link runEventsStore.readAfterSeq}.
   */
  workflowStateChannel: WorkflowStateChannel;
  engine: WorkflowEngine;
  triggerRouter: TriggerRouter;
  /**
   * Typed destructive-op approval store. The SAME instance is threaded into
   * every agentic executor and exposed here so the HTTP layer can mount
   * POST /api/workflow-approvals/:token against it.
   */
  approvalStore: import('./destructiveOpApproval.js').PendingApprovalStore;
  /**
   * Cross-run agent memory store (the SAME instance the engine threads into
   * executors). Exposed so the conversational design loop can surface existing
   * memory namespaces in its environment context.
   */
  agentMemory: AgentMemoryStore;
  /**
   * What a run of this job's workflow will do with its coder — resume the
   * conversation it already holds, or start one — decided exactly as the run
   * decides it (same session stores, same roots, same working-directory hint),
   * so the Run control can be labelled on the answer. Null when the job has
   * no workflow yet or its graph launches no coder.
   */
  jobCoderDisposition(jobId: string): JobCoderDisposition | null;
  /** A job's past conversation, read from the transcript of the conversation its next run would resume. */
  jobTranscripts: JobTranscriptService;
  /**
   * The task↔Codex-thread store — what `{{$coder.sessionId}}` resolves from
   * for a codex node. Exposed so a Codex chat opened on a job from the pane
   * resumes the job's own thread (and pins the one it starts).
   */
  codexSessions: CodexSessionStore;
  /**
   * The job's chat-owned Codex session, owned in one place: the run's launch
   * and a pane opening the job's chat both come through it (absent without
   * the Codex chat manager).
   */
  jobCodexSessions?: JobCodexSessionService;
  /** The Claude counterpart: the job's chat process, opened by the launch and by a pane alike. */
  jobClaudeSessions?: JobClaudeSessionService;
  /**
   * The scheduler this subsystem syncs workflow schedules into — the edition's
   * (Community's `LocalScheduler`, or the cloud cron mirror).
   *
   * Exposed so everything else that owns schedules — chat automations,
   * scheduled deploys — syncs through the SAME scheduler. One scheduler means
   * one replace per owner: a burst of edits to one chat collapses into a
   * single replace instead of racing a second client's in-flight one.
   *
   * Undefined when the edition has none (the cloud edition without cloud
   * credentials). Then no schedule can fire — the caller must SAY so rather
   * than arm something silently dead.
   */
  cronSync?: Scheduler;
}


/**
/**
 * Wire the full workflow subsystem.
 *
 * The Graph (workflow) feature is now on by default. The legacy
 * WORKFLOWS_V1 env var is still read by config.ts for backwards
 * compatibility but is no longer consulted here — every server boots
 * with the workflow subsystem wired. Returns null only if the consumer
 * passes a deliberately-disabled config (no current call site does).
 */
export function wireWorkflowSubsystem(deps: WireWorkflowDeps): WorkflowSubsystem | null {
  const { db, config, agentEntities, jobService, projectService, eventBus } = deps;

  // Typed destructive-op approval store. One instance per subsystem, threaded
  // into every agentic executor and exposed on the return so the HTTP layer
  // mounts POST /api/workflow-approvals/:token against the SAME instance.
  const approvalStore = deps.approvalStore ?? new PendingApprovalStore();

  // The edition's scheduler, when it has one.
  const cronSync: Scheduler | undefined = deps.scheduler;

  const workflowSvc = new WorkflowService(db, cronSync);

  const runSvc = new WorkflowRunService(db);
  const agentMemory = new AgentMemoryStore(db);

  // ---------------------------------------------------------------------------
  // Executor registry
  // ---------------------------------------------------------------------------
  const registry = new NodeExecutorRegistry();
  registry.register(new TriggerNodeExecutor());
  registry.register(new EndNodeExecutor());

  // Worktree node — provisions an isolated git worktree + branch per job so
  // downstream Terminal nodes run inside it. Registered only when a worktree
  // manager is wired; otherwise the node fails loudly at run-time.
  if (deps.worktreeManager) {
    registry.register(new WorktreeNodeExecutor({
      jobService,
      projectService,
      worktreeManager: deps.worktreeManager,
      ...(deps.todoService !== undefined ? { canonicalTaskExecutionStateService: deps.todoService } : {}),
    }));
  }

  // Terminal executor: when terminalManager is wired, default Terminal nodes
  // to interactive (write into the chat-channel pty) so users see and can
  // interact with claude/codex on job start. Uses the proper resolveOrCreate
  // contract so named terminals are resolved by label and created on-demand
  // if they don't exist yet — replacing the old first-match-wins shim.
  const sessionResolver = deps.terminalManager
    ? makeTerminalSessionResolver({
        sessionManager: deps.terminalManager,
        // Key terminal sessions by the job's backing channel ID, not the
        // persistent agent-entity ID. The channel ID is the UI surface:
        // ModalityServer mounts with `agentId={channel.id}`,
        // `GET /agents/:id/instances` matches sessions by `session.agentId`,
        // and `instance:created` is filtered client-side by that same key.
        // JobCreator and the chat tool path already use channel.id —
        // keying by anything else hides the terminal tab from the user.
        // Fall back to the entity ID only when a job has no backing channel
        // (very old data; new jobs always create one).
        agentForJob: (jobId) => {
          const j = jobService.get(jobId);
          return j?.channelId ?? j?.agentId ?? undefined;
        },
        defaultCwdForJob: (jobId) => {
          const job = jobService.get(jobId);
          if (!job) return undefined;
          // Worktree-backed jobs (e.g. the widget GitHub coder) run their
          // workflow terminals INSIDE the isolated worktree, not the shared
          // project checkout — so prefer the recorded worktree path.
          if (job.gitWorktreePath) return job.gitWorktreePath;
          if (!job.projectId) return undefined;
          return projectService.get(job.projectId)?.startingFolder ?? undefined;
        },
        // Surface workflow-created terminals as UI tabs (Chat / Graph /
        // Terminal). Without this the PTY runs invisibly — fatal for
        // interactive sessions like `claude` where users need to view and
        // type into the terminal.
        eventBus,
      })
    : undefined;

  // Notifier for system-style chat messages emitted by workflow executors
  // (e.g. "Workflow opened a new terminal: 'tests'"). Wired to the existing
  // ChannelService.addChatMessage path so the message appears in the chat
  // pane and is broadcast to connected clients via eventBus.
  const chatNotifier = deps.channelService
    ? makeWorkflowChatNotifier({
        jobService,
        postSystemMessage: async (channelId, text) => {
          const chatChannel = deps.channelService!.getChatChannel(channelId);
          if (!chatChannel) return;
          const msg = deps.channelService!.addChatMessage(chatChannel.id, 'system', 'Workflow', text);
          eventBus.emit('chat:message', chatChannel.id, msg);
        },
      })
    : undefined;

  // ---------------------------------------------------------------------------
  // AgentRun wiring — every workflow tool node in agentic mode drives the
  // unified ToolAgentLoop via AgentRun. wireWorkflowSubsystem owns the only
  // construction of AgentLoopFactoryDeps in this subsystem; executors receive
  // a boot-bound `runAgent` callback so they don't need to know about the
  // dep tree.
  // ---------------------------------------------------------------------------
  const agentApiEndpoint = config.apiUrl ?? config.cloudApiUrl ?? null;
  if (!agentApiEndpoint) {
    // Without an API endpoint, AgentRun can't reach the Claude proxy. We
    // still wire executors so deterministic-mode nodes work; agentic-mode
    // calls will fail at run-time when the loop tries to construct
    // ClaudeApiService. This is intentional — failing loud beats a silent
    // miss.
    console.warn('[wireWorkflowSubsystem] no apiUrl / cloudApiUrl configured — agentic-mode workflow nodes will fail at run-time');
  }

  const agentLoopDeps: AgentLoopFactoryDeps | undefined = (deps.agentService && deps.serverSettingsService && agentApiEndpoint)
    ? {
        apiUrl: agentApiEndpoint,
        config,
        dataDir: config.dataDir,
        agentService: deps.agentService,
        serverSettingsService: deps.serverSettingsService,
        eventBus,
        jobService,
        ...(deps.todoService !== undefined ? { todoService: deps.todoService } : {}),
        ...(deps.canonicalTaskApi !== undefined ? { canonicalTaskApi: deps.canonicalTaskApi } : {}),
        ...(deps.terminalService !== undefined ? { terminalService: deps.terminalService } : {}),
        ...(deps.terminalManager !== undefined ? { terminalSessionManager: deps.terminalManager } : {}),
        ...(deps.fileService !== undefined ? { fileService: deps.fileService } : {}),
        ...(deps.sshService !== undefined ? { sshService: deps.sshService } : {}),
        ...(deps.mcpClientManager !== undefined ? { mcpClientManager: deps.mcpClientManager } : {}),
        ...(deps.onDeclareRunning !== undefined ? { onDeclareRunning: deps.onDeclareRunning } : {}),
        ...(deps.onSetJobStatus !== undefined ? { onSetJobStatus: deps.onSetJobStatus } : {}),
        workflowService: workflowSvc,
        ...(deps.worktreeAccessGuard !== undefined ? { accessGuard: deps.worktreeAccessGuard } : {}),
        ...(deps.sandboxedFileOps !== undefined ? { sandboxedFileOps: deps.sandboxedFileOps } : {}),
      }
    : undefined;

  // Per-call auth-token resolver. Mirrors the legacy fallback chain:
  // WORKFLOWS_SERVICE_AUTH_TOKEN → last-cached user token from ToolLoopRunner.
  const resolveAuthToken = (): string | undefined =>
    config.workflowsServiceAuthToken ?? deps.getLatestUserAuthToken?.();

  // Resolve the AgentLike for a workflow run — mirrors the previous
  // agentRunnerAdapter.resolveAgentForRun logic. Three cases:
  //   1. agentId resolves to a persisted AgentEntity → use it directly
  //   2. agentId is null but the job has a backing channel → synthesize an
  //      AgentLike from the channel's agentConfig (QuickTask path)
  //   3. neither → return null; the executor throws
  const resolveAgent = (jobId: string, agentId: string | null): AgentLike | null => {
    if (agentId) {
      const ae = agentEntities.get(agentId);
      if (ae) return agentEntityToAgentLike(ae);
    }
    if (!deps.channelService) return null;
    const job = jobService.get(jobId);
    if (!job?.channelId) return null;
    const channel = deps.channelService.get(job.channelId);
    if (!channel) return null;
    const cfg = channel.agentConfig ?? {};
    return {
      id: channel.id,
      name: channel.name,
      serverId: channel.serverId,
      systemPrompt: cfg.systemPrompt ?? null,
      jobTitle: null,
      config: (cfg.config as Record<string, unknown> | null | undefined) ?? null,
    };
  };

  // The single boot-bound entry into the unified agent loop. Executors hold
  // this callback (not the deps tree) so they can construct AgentRun
  // invocations without knowing about Claude API plumbing or filesystem
  // services.
  const runAgent: AgentRunStarter | undefined = agentLoopDeps
    ? (opts) => startAgentRun(
        { ...opts, authToken: opts.authToken ?? resolveAuthToken() },
        agentLoopDeps,
      )
    : undefined;

  // ---------------------------------------------------------------------------
  // Mutable deps objects for the four agentic-capable executors.
  //
  // These are defined as `const` objects so we can back-fill `engine` after the
  // WorkflowEngine instance is constructed (below). The executor constructors
  // store a reference to the same object, so they dereference `deps.engine` at
  // call-time — by which point `engine` is already set.
  // ---------------------------------------------------------------------------

  // Task → codex session id. Codex, unlike claude, has no named sessions, so the
  // id it mints at launch has to be learned from its rollout file and pinned to
  // the task. On disk, because the whole point is to outlive the restart that
  // killed the coder.
  //
  // Scanned roots: the OWNER's `~/.codex/sessions`, PLUS every per-agent coder-home
  // (`<dataDir>/coder-homes/<agentId>/.codex/sessions`). A CONFINED (widget/untrusted)
  // coder runs with its own HOME bound at `~/.codex` inside the sandbox, so it writes
  // its rollouts there and nowhere else — scan only the owner's home and every confined
  // codex agent silently fails to find its own session and restarts from the ticket.
  // Enumerated PER RESOLVE, not snapshotted here: the per-agent coder-homes are created
  // lazily, when an agent's first confined terminal spawns. A snapshot taken at boot would
  // miss every agent created afterwards — their codex sessions would sit in a root nobody
  // scans and each restart would start the ticket over.
  //
  // `defaultRolloutRoot()` rather than a hardcoded `~/.codex`: codex writes wherever
  // `$CODEX_HOME` points, and scanning the wrong directory means never finding a session.
  const codexSessions = new CodexSessionStore({
    rolloutRoots: () => [
      defaultRolloutRoot(),
      ...(config.dataDir ? codexSessionRoots(config.dataDir) : []),
    ],
  });

  // Task → resumable CLAUDE conversation. Claude's session id needs no recovering
  // (it is derived from the task id), only confirming: `claude --resume <id>` at an
  // id the CLI does not hold exits 1 with "No conversation found with session ID"
  // and starts nothing, so a relaunch has to know whether the conversation was ever
  // written. Same roots story as codex above — the owner's `~/.claude/projects` plus
  // every per-agent coder-home, enumerated per resolve because those homes appear
  // lazily.
  const ownerClaudeProjects = path.join(accountHome(), '.claude', 'projects');
  const claudeConversations = new ClaudeConversationStore({
    projectRoots: () => [
      ownerClaudeProjects,
      ...(config.dataDir ? claudeProjectRoots(config.dataDir) : []),
    ],
  });

  const chatClaudeConversations = new ClaudeConversationStore({ projectRoots: () => [ownerClaudeProjects] });
  const chatOwnedClaude = deps.claudeCodeManager
    ? new JobClaudeSessionService({
        jobs: jobService,
        manager: deps.claudeCodeManager,
        events: eventBus,
        // The chat relaunch asks the same question as the PTY relaunch —
        // whether the CLI holds the job's conversation — over the roots ITS
        // process will search. An unconfined chat process runs with the
        // owner's HOME, so only the owner's tree counts for it: a conversation
        // some confined coder wrote into its per-agent home is one its
        // `claude --resume` cannot find. A confined one searches its own
        // coder HOME, which the service derives from the confinement.
        conversations: chatClaudeConversations,
        confinement: deps.coderConfinement,
        jobEnv: deps.jobEnv,
      })
    : undefined;

  // The Codex counterpart: the job's thread is pinned in the SAME store the
  // PTY kickoff resolves `{{$coder.sessionId}}` from, so chat and terminal
  // agree on which conversation is the job's.
  const chatOwnedCodex = deps.codexChatManager
    ? new JobCodexSessionService({
        jobs: jobService,
        manager: deps.codexChatManager,
        events: eventBus,
        sessions: codexSessions,
        confinement: deps.coderConfinement,
        jobEnv: deps.jobEnv,
        ...(deps.codexConfig ? { codexConfig: deps.codexConfig } : {}),
        ...(deps.codexGateway ? { codexGateway: deps.codexGateway } : {}),
      })
    : undefined;

  const terminalDeps = {
    sessionResolver,
    chatNotifier,
    runAgent,
    resolveAgent,
    terminalManager: deps.terminalManager,
    engine: undefined as import('./engine.js').WorkflowEngine | undefined,
    workflowService: workflowSvc,
    chatPoster: undefined as import('./claudeTypes.js').AgentChatPoster | undefined,
    approvalStore: undefined as PendingApprovalStore | undefined,
    // Fail-closed refusal (SandboxUnavailableError) — see refuseUnconfinedLiveCoder
    // in liveCoderDelivery.ts. chatPoster (backfilled below) covers the chat
    // notice; jobService/eventBus mark the job needs_help so it doesn't hang.
    jobService,
    eventBus,
    chatOwnedClaude,
    chatOwnedCodex,
    /**
     * Live-check scoped to THIS PTY session: is the coder (codex/claude)
     * a live descendant of the session's shell process? A global `pgrep -f
     * codex` is wrong here — it matches any codex anywhere on the machine
     * (another job, a transient helper), so it routinely false-positives and
     * sends the delivery down the "alive" branch, which types the message raw
     * into a bare bash prompt instead of resuming the coder. Walking the PTY
     * shell's own descendant tree answers the real question.
     */
    isCoderAlive: (sessionId: string, kind: 'codex' | 'claude'): boolean => {
      const shellPid = deps.terminalManager?.getSession(sessionId)?.pty?.pid;
      if (!shellPid) return false;
      return coderRunsUnderShell(shellPid, kind);
    },
    /**
     * The session PINNED to a task that this coder can actually RESUME — what
     * both the kickoff command and the live-message branch need to open the TUI
     * on the task's own conversation instead of starting the work over. '' (null)
     * means "start it", and both coders need that answer:
     *
     *   codex  — has no named sessions, so the id it mints at launch is learned
     *            from its rollout file and pinned to the task (codexSession.ts).
     *   claude — names its own sessions and the id is derived from the task id, so
     *            nothing has to be learned; what has to be CHECKED is whether the
     *            CLI ever wrote that conversation, because `--resume` at an id it
     *            does not hold exits 1 (claudeConversationStore.ts).
     */
    resolveCoderSessionId: (kind: 'codex' | 'claude', ref: CoderSessionRef): string | null =>
      kind === 'codex'
        ? codexSessions.resolve(ref.taskId, ref.cwd)
        : claudeConversations.resolve(ref.taskId, ref.cwd),
    /**
     * Record a fresh codex launch — the prompt (which codex writes into the
     * session as its first user message) and the instant — so the session it is
     * about to mint can be recognised as THIS task's, and not confused with the
     * one another job started in the same checkout a second later.
     */
    noteCoderLaunch: (
      kind: 'codex' | 'claude', taskId: string, prompt: string, promptIsWholeMessage = false, cwd?: string,
    ): void => {
      if (kind === 'codex') codexSessions.noteLaunch(taskId, prompt, promptIsWholeMessage, cwd);
    },
  };
  registry.register(new TerminalNodeExecutor(terminalDeps));
  // First-class live-coder injection node (new coder graphs wire chat-message →
  // here; legacy graphs still inject via the TerminalNodeExecutor shim). Shares
  // the terminal delivery deps (PTY session + alive-check + codex sid resolver
  // + fail-closed refusal deps — chatPoster backfilled below, alongside
  // terminalDeps.chatPoster, once it's built).
  const liveCoderDeps = {
    sessionResolver: terminalDeps.sessionResolver,
    isCoderAlive: terminalDeps.isCoderAlive,
    resolveCoderSessionId: terminalDeps.resolveCoderSessionId,
    noteCoderLaunch: terminalDeps.noteCoderLaunch,
    chatPoster: undefined as import('./claudeTypes.js').AgentChatPoster | undefined,
    jobService,
    eventBus,
    chatOwnedClaude,
    chatOwnedCodex,
  };
  registry.register(new LiveCoderNodeExecutor(liveCoderDeps));

  const httpDeps = {
    runAgent,
    resolveAgent,
    engine: undefined as import('./engine.js').WorkflowEngine | undefined,
    workflowService: workflowSvc,
    chatPoster: undefined as import('./claudeTypes.js').AgentChatPoster | undefined,
    approvalStore: undefined as PendingApprovalStore | undefined,
  };
  registry.register(new HttpNodeExecutor(httpDeps));

  // File executor: resolves the per-job project-sandbox root via the real
  // ProjectService. A job's sandbox root is the project's startingFolder —
  // the same path that the bwrap sandbox binds as the project root.
  const fileDeps = {
    runAgent,
    resolveAgent,
    engine: undefined as import('./engine.js').WorkflowEngine | undefined,
    workflowService: workflowSvc,
    chatPoster: undefined as import('./claudeTypes.js').AgentChatPoster | undefined,
    approvalStore: undefined as PendingApprovalStore | undefined,
    accessGuard: deps.worktreeAccessGuard,
    resolveRoot: (jobId: string) => {
      const job = jobService.get(jobId);
      if (!job) throw new Error(`File node: job ${jobId} not found`);
      // Worktree-backed jobs (widget GitHub coder etc.) run their File ops INSIDE
      // the isolated worktree, not the shared project checkout — mirrors the
      // terminal node's defaultCwdForJob. Fall back to startingFolder if the
      // worktree path is unset or gone (container recreate).
      if (job.gitWorktreePath && fs.existsSync(job.gitWorktreePath)) return job.gitWorktreePath;
      if (!job.projectId) {
        throw new Error(`File node: job ${jobId} has no project — cannot resolve sandbox root`);
      }
      const project = projectService.get(job.projectId);
      if (!project) {
        throw new Error(`File node: project ${job.projectId} not found for job ${jobId}`);
      }
      if (!project.startingFolder) {
        throw new Error(
          `File node: project ${job.projectId} has no startingFolder — cannot resolve sandbox root`,
        );
      }
      return project.startingFolder;
    },
  };
  registry.register(new FileNodeExecutor(fileDeps));

  // Chat executor: pure-reasoning agentic node — no node-scoped work tools.
  // The agent gets ask_user, route, modify_workflow (gated), and
  // report_capability_gap from the universal AgentRun layer. Used for
  // content-generation, coordinator, and decision steps.
  const chatDeps = {
    runAgent,
    resolveAgent,
    engine: undefined as import('./engine.js').WorkflowEngine | undefined,
    workflowService: workflowSvc,
    chatPoster: undefined as import('./claudeTypes.js').AgentChatPoster | undefined,
    approvalStore: undefined as PendingApprovalStore | undefined,
  };
  registry.register(new ChatNodeExecutor(chatDeps));

  // ---------------------------------------------------------------------------
  // Chat poster — shared by all agentic executors (Terminal, HTTP, File,
  // Chat) so the modify_workflow destructive-op confirmation gate
  // can post to the job's chat channel. Wired only when channelService is
  // available.
  // ---------------------------------------------------------------------------
  const chatPoster = deps.channelService
    ? makeWorkflowChatPoster({
        channelService: deps.channelService,
        jobService,
        agentEntities,
        eventBus,
      })
    : undefined;

  // ---------------------------------------------------------------------------
  // Engine + trigger router
  // ---------------------------------------------------------------------------
  const broadcast: WsBroadcaster = (jobId, event) =>
    eventBus.emit('workflow:event', jobId, event);

  // JobContextResolver — surfaces task/job/agent metadata to executors as
  // `ctx.$job`, mirroring the legacy `commandTemplate.ts` variables. Built
  // only when a todoService is wired; otherwise the engine runs without
  // `$job` and `{{$job.*}}` placeholders resolve to empty strings.
  //
  // The taskReader bridges to WorkspaceTaskReadService which fetches the
  // canonical task from the BE cloud API. We pass viewer=null/system because
  // workflow runs aren't user-triggered (cron/job-started/webhook) — the
  // BE permission model treats this as a service read.
  //
  // A job whose recorded worktree vanished gets it back from its branch before
  // the run touches it (see JobWorktreeRestorer). Free when the directory is
  // there, which is every run but the one after a removal.
  const restoreJobWorktree = (worktreeManager: NonNullable<WireWorkflowDeps['worktreeManager']>): JobWorktreeRestorer =>
    async (job) => {
      if (fs.existsSync(job.gitWorktreePath)) return;
      if (!job.gitBranch) throw new Error('the job has no branch to restore it from');
      const startingFolder = job.projectId ? projectService.get(job.projectId)?.startingFolder : null;
      if (!startingFolder) throw new Error("the job's project has no checkout to restore it from");
      await worktreeManager.restore(job.gitWorktreePath, job.gitBranch, startingFolder);
      console.log(`[workflow] job ${job.id}: restored missing worktree ${job.gitWorktreePath} from ${job.gitBranch}`);
    };
  const { todoService, canonicalTaskApi } = deps;
  const jobContextResolver = todoService && canonicalTaskApi
    ? (() => {
        const taskRead = new WorkspaceTaskReadService(config, canonicalTaskApi, todoService, jobService, eventBus);
        return makeJobContextResolver({
          jobService,
          agentEntityService: agentEntities,
          taskReader: { get: (todoId) => taskRead.get(todoId) },
          taskExecutionContext: new TaskExecutionContextService(canonicalTaskApi, db, config.dataDir),
          projectService,
          ...(deps.worktreeManager ? { restoreWorktree: restoreJobWorktree(deps.worktreeManager) } : {}),
        });
      })()
    : undefined;

  // ---------------------------------------------------------------------------
  // WorkflowEventBus + run-events store
  //
  // The bus is the engine's single emission point: existing WS broadcaster and
  // the new persistence layer both subscribe to it. Persistence runs in a
  // try/catch so a transient DB failure on the append path never crashes the
  // publisher — the WS bridge keeps delivering live events even if a row fails
  // to write. Logged failures show up in server logs for the retention sweep
  // (M1 Task 18) to reconcile.
  // ---------------------------------------------------------------------------
  const workflowEventBus = new WorkflowEventBus();
  const runEventsStore = new WorkflowRunEventsStore(db);
  workflowEventBus.subscribe(event => {
    try {
      runEventsStore.append(event);
    } catch (err) {
      console.error('[runEventsStore] append failed for event', event.type, err);
    }
  });

  // ---------------------------------------------------------------------------
  // ChatLogBroadcaster — translates engine events into chat system messages.
  // Wired only when channelService is available (it always is in production;
  // minimal-config test fixtures may pass undefined).
  // ---------------------------------------------------------------------------
  if (deps.channelService) {
    const chatLogBroadcaster = new ChatLogBroadcaster({
      channelService: deps.channelService,
      runService: runSvc,
      jobService,
      eventBus,
    });
    workflowEventBus.subscribe(e => chatLogBroadcaster.handle(e));
  }

  // Self-repair runner — reuses the same AgentRun starter + resolver the
  // executors use. The engine ref is back-filled after construction (the
  // runner needs it for modify_workflow during a repair turn), mirroring the
  // engine back-fill the agentic executors rely on. Omitted when no AgentRun
  // starter is wired (minimal/headless fixtures) → engine repair stays off.
  const repairRunnerDeps: RepairRunnerDeps | undefined = runAgent
    ? {
        runAgent,
        resolveAgent,
        workflowService: workflowSvc,
        ...(chatPoster !== undefined ? { chatPoster } : {}),
        ...(approvalStore !== undefined ? { approvalStore } : {}),
      }
    : undefined;
  const repairRunner = repairRunnerDeps ? buildRepairRunner(repairRunnerDeps) : undefined;

  const engine = new WorkflowEngine(
    workflowSvc, runSvc, registry, workflowEventBus, broadcast, jobContextResolver, runEventsStore,
    deps.projectSecretsService,
    agentMemory,
    repairRunner,
  );
  if (repairRunnerDeps) repairRunnerDeps.engine = engine;

  // Back-fill the engine reference into the mutable agentic-executor deps objects
  // so their loopRegistrar closures can call engine.registerActiveLoop /
  // deregisterActiveLoop.  This is safe: the engine is constructed before any
  // run is enqueued; executors only dereference deps.engine at call-time.
  terminalDeps.engine = engine;
  httpDeps.engine = engine;
  fileDeps.engine = engine;
  chatDeps.engine = engine;

  // Back-fill chatPoster into the four agentic-mode executors so the
  // modify_workflow destructive-op confirmation gate can post to the job's
  // chat channel. chatPoster is defined after the executor deps objects
  // (because it references agentEntities / channelService), so we assign it
  // here the same way engine is assigned above.
  terminalDeps.chatPoster = chatPoster;
  httpDeps.chatPoster = chatPoster;
  fileDeps.chatPoster = chatPoster;
  chatDeps.chatPoster = chatPoster;
  liveCoderDeps.chatPoster = chatPoster;

  // Back-fill the typed approval store the same way — every agentic executor
  // shares the SINGLE subsystem instance so a destructive modify_workflow
  // batch posted by any node can be resolved via the HTTP endpoint that the
  // server.ts boot mounts against `subsystem.approvalStore`.
  terminalDeps.approvalStore = approvalStore;
  httpDeps.approvalStore = approvalStore;
  fileDeps.approvalStore = approvalStore;
  chatDeps.approvalStore = approvalStore;

  // ---------------------------------------------------------------------------
  // Canvas state WS fan-out (M2).
  //
  // Constructed AFTER the persist subscriber so that, for every published
  // event, the runEventsStore.append row exists by the time the channel's
  // own subscriber runs. The channel's fan-out path uses
  // runEventsStore.readTail to look up the seq just assigned. The
  // permission gate is a thin closure provided by ws/server.ts at
  // wsServer-construction time; the channel does not own the role service.
  // ---------------------------------------------------------------------------
  const workflowStateChannel = new WorkflowStateChannel({
    bus: workflowEventBus,
    store: runEventsStore,
    bufferLimit: 1000,
    replayPageLimit: 500,
    // Default-deny when the WS server hasn't injected its real predicate.
    // server.ts late-binds the real closures via setSend / setCheckPermission
    // after createWsServer runs.
    checkPermission: () => false,
    send: () => false,
  });

  const triggerRouter = new TriggerRouter(engine, workflowSvc);

  // ---------------------------------------------------------------------------
  // Boot-time backfill (idempotent).
  // ---------------------------------------------------------------------------
  try {
    // Fail-loud sweep FIRST: any run still 'running' from a previous process
    // is orphaned (engine.activeLoops is in-memory and gone after a restart).
    // Reap to 'failed' so job/run state isn't stuck 'running' forever.
    recoverOrphanedRuns(db);
    const r1 = runBackfill(db, workflowSvc);
    const r2 = backfillWorkflowChannels(db);
    // r3 must run AFTER r1 — fork-for-job needs the agent master to exist.
    const r3 = backfillJobWorkflows(db, workflowSvc);
    if (r1.agentsBackfilled > 0 || r2.added > 0 || r3.jobsForkedCount > 0) {
      console.log(
        `[workflow] backfill: ${r1.agentsBackfilled} agents, ${r2.added} channels, ${r3.jobsForkedCount} job workflows`,
      );
    }
  } catch (err) {
    console.error('[workflow] backfill failed:', err);
  }

  // ---------------------------------------------------------------------------
  // Daily retention sweep: delete workflow_runs older than 30 days, plus
  // workflow_run_events for terminal-state runs older than the (separate)
  // event-retention window. Both windows currently default to 30 days, but
  // the sweep accepts independent values so they can be decoupled later
  // (e.g. keep run summaries 90d, per-event detail 30d).
  // ---------------------------------------------------------------------------
  const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const retentionSweep = setInterval(() => {
    try {
      const r = sweepOldRuns(db, runEventsStore);
      if (r.deleted > 0 || r.eventsDeleted > 0) {
        console.log(
          `[workflow] retention sweep: deleted ${r.deleted} old runs, ${r.eventsDeleted} stale events`,
        );
      }
    } catch (err) {
      console.error('[workflow] retention sweep failed:', err);
    }
  }, SWEEP_INTERVAL_MS).unref();

  /**
   * The start-or-resume answer a run would get, before the run. Routed to the
   * store the run would ask: a chat-owned claude resumes over the owner's
   * transcripts only (`chatOwnedClaude` above), every PTY coder over the
   * terminal executor's full set of roots.
   */
  /** A job's workflow and the slice of the job a coder lookup reads, or null for a job (or workflow) that is gone. */
  const coderLookupOf = (jobId: string) => {
    const job = jobService.get(jobId);
    const jw = workflowSvc.getJobWorkflow(jobId);
    if (!job || !jw) return null;
    return {
      definition: jw.definition,
      job: {
        id: job.id,
        todoId: job.todoId,
        gitWorktreePath: job.gitWorktreePath,
        projectPath: projectService.get(job.projectId)?.startingFolder ?? undefined,
        coderLaunchMode: job.coderLaunchMode,
      },
    };
  };
  const resolveJobCoderSession = (kind: 'claude' | 'codex', ref: CoderSessionRef, launchMode: 'chat' | 'terminal') =>
    kind === 'claude' && launchMode === 'chat'
      ? chatClaudeConversations.resolve(ref.taskId, ref.cwd)
      : terminalDeps.resolveCoderSessionId(kind, ref);

  const jobCoderDispositionFor = (jobId: string): JobCoderDisposition | null => {
    const lookup = coderLookupOf(jobId);
    return lookup ? jobCoderDisposition(lookup.definition, lookup.job, resolveJobCoderSession) : null;
  };

  // A job's past conversation, read from its coder's transcript: the one its
  // next run would resume, wherever this server's coders file theirs.
  const jobTranscripts = new JobTranscriptService({
    conversationOf: (jobId) => {
      const lookup = coderLookupOf(jobId);
      return lookup ? jobCoderConversation(lookup.definition, lookup.job, resolveJobCoderSession) : null;
    },
    claudeFile: (sessionId) => claudeConversations.locate(sessionId),
    codexFile: (threadId) => findCodexRollout([defaultRolloutRoot(), ...(config.dataDir ? codexSessionRoots(config.dataDir) : [])], threadId),
  });

  console.log('[workflow] subsystem wired (Graph feature enabled by default)');
  const stop = () => { clearInterval(retentionSweep); };

  return { stop, workflowSvc, runSvc, runEventsStore, workflowStateChannel, engine, triggerRouter, approvalStore, agentMemory, jobCoderDisposition: jobCoderDispositionFor, jobTranscripts, codexSessions, ...(chatOwnedCodex ? { jobCodexSessions: chatOwnedCodex } : {}), ...(chatOwnedClaude ? { jobClaudeSessions: chatOwnedClaude } : {}), ...(cronSync ? { cronSync } : {}) };
}

// ---------------------------------------------------------------------------
// makeWorkflowChatPoster
//
// Extracted as a named factory so the boolean delivery contract can be unit-
// tested in isolation. The returned `post` returns `true` only when the
// message was actually persisted to a resolved channel — three reasons it
// can no-op:
//   1. the job has no channelId (headless cron/webhook run);
//   2. job.channelId is stale (channel was deleted while the run was queued);
//   3. (defensive) channel lookup returns null for any other reason.
//
// Callers that gate on user-visible delivery (e.g. handleModifyWorkflow's
// destructive-op confirmation) check this return value to avoid burning
// quota or waiting on an unreachable user.
// ---------------------------------------------------------------------------

export interface WorkflowChatPosterDeps {
  channelService: ChannelService;
  jobService: JobService;
  agentEntities: AgentEntityService;
  eventBus: ServerEventBus;
}

export function makeWorkflowChatPoster(deps: WorkflowChatPosterDeps): {
  post(args: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }): boolean;
  postToChannel(args: { channelId: string; message: string }): boolean;
} {
  return {
    post({ jobId, agentId, message, metadata }) {
      const job = deps.jobService.get(jobId);
      if (!job?.channelId) return false;
      // Verify the channel still exists. job.channelId can be stale (the
      // channel was deleted while the run was queued) — silently succeeding
      // here would falsely tell callers like handleModifyWorkflow's
      // destructive-op gate that a user can reply, when in fact nothing
      // was delivered.
      const channel = deps.channelService.get(job.channelId);
      if (!channel) return false;
      const agent = agentId ? deps.agentEntities.get(agentId) : null;
      const senderId = agent ? agent.id : channel.id;
      const senderName = agent ? agent.name : channel.name;
      // Merge caller-supplied metadata FIRST so the sender keys overwrite
      // any sender fields the caller passed (consistency: this poster is
      // the only one that knows the resolved agent/channel identity).
      const finalMetadata = { ...(metadata ?? {}), senderId, senderName };
      deps.channelService.addConversationMessage(job.channelId, 'assistant', message, finalMetadata);
      // Pass metadata as a metadata field so the agent:message handler
      // (server.ts) forwards it to WS clients verbatim. Spreading it into
      // the top level dropped fields like choiceRequest because the handler
      // only picks known keys (role/content/senderId/senderName/metadata).
      deps.eventBus.emit('agent:message', job.channelId, {
        role: 'assistant', content: message, senderId, senderName,
        ...(metadata ? { metadata } : {}),
      });
      return true;
    },
    postToChannel(_args: { channelId: string; message: string }): boolean {
      // No-op for the job-mode poster. The template-editor surface uses its
      // own EditorChatPoster (see services/EditorChatPoster.ts).
      return false;
    },
  };
}


// ---------------------------------------------------------------------------
// agentEntityToAgentLike — adapt an AgentEntity to the AgentLike shape that
// agentLoopFactory.createAgentLoop consumes. Mirrors the same adapter the
// chat-path ToolLoopRunner.start() uses internally; surfaced here so workflow
// runs map their resolved AgentEntity to the same shape.
// ---------------------------------------------------------------------------
function agentEntityToAgentLike(ae: AgentEntity): AgentLike {
  return {
    id: ae.id,
    name: ae.name,
    serverId: ae.serverId,
    systemPrompt: ae.systemPrompt,
    jobTitle: ae.description,
    config: ae.config,
  };
}
