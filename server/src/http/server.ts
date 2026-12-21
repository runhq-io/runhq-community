import { Hono, type Context, type Next } from 'hono';
import { isUploadName, todoUploadPath } from '../services/todoUploadPath.js';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { HTTPException } from 'hono/http-exception';
import { CORS_ALLOW_ORIGIN, CORS_ALLOW_HEADERS, CORS_ALLOW_METHODS, CORS_MAX_AGE_SECONDS } from './cors.js';
import type { IncomingMessage } from 'node:http';
import { networkContextOf } from '../auth/clientIp.js';
import type { AuthResult } from '../auth/index.js';
import type { AttachmentStore, Edition, GitHubCredentials, TaskStore } from '../edition/contracts.js';
import type { EditionHttpRoutes } from '../edition/serverEdition.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import type { ActivityMonitor } from '../services/ActivityMonitor.js';
import type {
  Channel,
  HealthResponse,
  InfoResponse,
  JobStatus,
  StatusResponse,
} from '@runhq/server-protocol';
import { createWebhookRoutes } from './webhooks.js';
import { buildPreviewHostLabel, getPreviewHostExtraSuffix, loopbackPreviewOriginOf } from './preview-host.js';
import { getProjectBaseDir } from '../config/paths.js';
import { initChannelOrchestrator, createOpenAIAdapter } from '../services/channels/index.js';
import { readCpuTotals, cpuBusyPercent } from '../services/CpuMonitorService.js';
import type { Config } from '../config.js';
import type { AuthService } from '../auth/index.js';
import type { AgentService } from '../services/AgentService.js';
import type { ServerSettingsService } from '../services/ServerSettingsService.js';
import type { ChatChannelService } from '../services/ChatChannelService.js';
import type { ChannelService } from '../services/ChannelService.js';
import type { RoleService } from '../services/RoleService.js';
import type { OpenClawManager } from '../services/OpenClawManager.js';
import type { LocalServersService } from '../services/LocalServersService.js';
import type { DockerServersService } from '../services/DockerServersService.js';
import type { ToolLoopRunner } from '../services/ToolLoopRunner.js';
import type { DrizzleDb } from '../db/index.js';
import type { TerminalSessionManager } from '../services/TerminalSessionManager.js';
import type { ClaudeCodeSessionManager } from '../services/ClaudeCodeSessionManager.js';
import { claudeInstanceOf, codexInstanceOf, terminalInstanceOf, type ClaudeInstanceShape, type TerminalInstanceShape } from './routes/instances.js';
import { jobCoderTerminals, type CoderTerminal } from '../workflow/coderTerminal.js';
import type { CodexChatSessionManager } from '../services/codexSessions/CodexChatSessionManager.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

// Route modules
import { createAgentRoutes } from './routes/agents.js';
import { createAgentFileRoutes } from './routes/agent-files.js';
import { createAgentMessageRoutes } from './routes/agent-messages.js';
import { createCategoryRoutes } from './routes/categories.js';
import { createInstanceRoutes } from './routes/instances.js';
import { createClaudeSessionRoutes } from './routes/claudeSessions.js';
import { createCoderAccountRoutes } from './routes/coderLogin.js';
import { createClaudeAccountRoutes } from './routes/claudeAccounts.js';
import { createDictationRoutes } from './routes/dictation.js';
import { createTerminalRoutes } from './routes/terminal.js';
import { createSettingsRoutes } from './routes/settings.js';
import { createExternalChannelRoutes } from './routes/external-channels.js';
import { createLocalServerRoutes } from './routes/local-servers.js';
import { createChannelRoutes } from './routes/channels.js';
import { createChatRoutes } from './routes/chat.js';
import { createChatAutomationRoutes } from './routes/chatAutomations.js';
import { createRoleRoutes } from './routes/roles.js';
import { createTankRoutes } from './routes/tanks.js';
import { createAgentEntityRoutes } from './routes/agent-entities.js';
import { createTodoRoutes } from './routes/todos.js';
import { createAssistantRoutes } from './routes/assistant.js';
import { createJobRoutes } from './routes/jobs.js';
import { jobTokenRouteMatcher } from './jobTokenRoutes.js';
import { createPrPreviewRoutes } from './routes/pr-preview.js';
import { createBaseBranchSyncRoutes } from './routes/base-branch-sync.js';
import { createTestsHarnessRoutes } from './routes/tests-harness.js';
import { createLogRoutes } from './routes/logs.js';
import { createSecretsRoutes } from './routes/secrets.js';
import { createRepoRoutes } from './routes/repo.js';
import { createStorageRoutes } from './routes/storage.js';
import { createPreviewDiagnosticsRoutes } from './routes/preview-diagnostics.js';
import { createDeployRoutes } from './routes/deploy.js';
import { createProjectSetupRoutes } from './routes/projectSetup.js';
import { createTabLayoutRoutes } from './routes/tabLayout.js';
import { TabLayoutService } from '../services/TabLayoutService.js';
import { createUserPreferenceRoutes } from './routes/userPreferences.js';
import { createFileLocationRoutes } from './routes/fileLocations.js';
import { createFormDraftRoutes } from './routes/formDrafts.js';
import { FormDraftService } from '../services/FormDraftService.js';
import { UserUiPreferencesService } from '../services/UserUiPreferencesService.js';
import { FileLocationVisitsService } from '../services/FileLocationVisitsService.js';
import { coderRunsUnderShell } from '../workflow/coderPtyOwnership.js';
import { createGitCredentialRoutes } from './routes/gitCredential.js';
import { createAgentApprovalRoutes, type AgentApprovalRouteDeps } from './routes/agentApprovals.js';
import { registerModelProviderRoutes } from './routes/modelProviders.js';
import { createSandboxRoutes } from './routes/sandbox.js';
import { createWorktreeRulesRoutes } from './routes/worktreeRules.js';
import { createAdminMigrationRoutes } from './routes/admin-migrations.js';
import { createOperatorRoutes } from './routes/operator.js';
import { ProjectSandboxService } from '../services/ProjectSandboxService.js';
import { SandboxMigrationScanner } from '../services/SandboxMigrationScanner.js';
import { ProjectWorktreeRulesService } from '../services/ProjectWorktreeRulesService.js';
import { MigrationRunnerService } from '../services/MigrationRunnerService.js';
import { messageJob, isJobMessageRefusal } from './routes/jobMessage.js';
import type { JobCoderMidTurn } from '../services/jobCoderTurn.js';
import { createWorkflowRoutes } from './routes/workflows.js';
import { createWorkflowApprovalRoutes } from './routes/workflow-approval.js';
import { createAgentEditorChatRoutes } from './routes/agentEditorChat.js';
import { registerWebhookRoute } from './routes/webhook.js';
import { registerInternalAssistantTurnRoute } from './routes/assistant-turn-tools.js';
import { attachLiveChatBridge } from '../services/attachLiveChatBridge.js';
import { makeWebhookRateLimiter } from '../workflow/webhookRateLimit.js';
import type { WorkflowSubsystem } from '../workflow/wireWorkflowSubsystem.js';
import { createPermissionHelpers, jobPrivateResponse, type RouteDeps } from './routes/deps.js';
import type { JobPrivacy } from '../services/privacy/JobPrivacy.js';
import { createPrivacyGuard, handlerRoute, mayDo, refusalOf } from './privacyGuard.js';
import { httpDoors, routeKey, type DoorAttempt } from './privacyRegistry.js';
import { ProcessPrivacy } from '../services/processes/ProcessPrivacy.js';
import { resolveJobReadyTokenSecret } from '../services/jobReadyToken.js';
import type { Database } from 'better-sqlite3';
import { servedUploadType } from './todoUploadTypes.js';

// Keep backwards compatibility with old AgentRunner type
type AgentRunner = ToolLoopRunner;

export interface HttpServerDeps {
  /**
   * Hands the server's teardown what this app started and must stop. The
   * caller runs the registered stops on shutdown, last registered first (what
   * started later depends on what started earlier) — server.ts `close`.
   */
  onShutdown?: (stop: () => void | Promise<void>) => void;
  config: Config;
  /** Jobs only one member may see (services/privacy/JobPrivacy.ts). Absent: nothing is private. */
  jobPrivacy?: JobPrivacy;
  /** Why a job's coder is mid-turn right now, or null (services/jobCoderTurn.ts). */
  jobCoderMidTurn?: JobCoderMidTurn;
  /**
   * The jobs a preview port belongs to (services/preview/PreviewPortPrivacy.ts), for the deny-by-default privacy guard
   * (http/privacyGuard.ts). Absent: ports are not resolved there (the preview proxy still checks them).
   */
  jobsOfPort?: (port: number) => Iterable<string>;
  /** Which processes are a private job's (services/processes/ProcessPrivacy.ts); built from the terminals when absent. */
  processPrivacy?: ProcessPrivacy;
  /** Where the file routes may go (services/files/PathAuthority.ts); built from the deps when absent. */
  pathAuthority?: import('../services/files/PathAuthority.js').PathAuthority;
  /** Jobs that drive a member's own browser (edition/jobBrowsers.ts). Absent: no job may be started with one. */
  browserJobs?: import('../edition/jobBrowsers.js').BrowserJobs;
  startTime: Date;
  db: DrizzleDb;
  auth: AuthService;
  channelService: ChannelService;
  agentService: AgentService;
  /** Filesystem reads/writes + the hardened cross-file text search. */
  fileService?: import('../services/FileService.js').FileService;
  serverSettingsService: ServerSettingsService;
  chatChannelService: ChatChannelService;
  /** What each agent chat is waiting for — triggers and schedules. Optional: the routes answer 503 without it. */
  chatAutomationService?: import('../services/ChatAutomationService.js').ChatAutomationService;
  /** Which agent chats are active — working or armed (GET /chat/activity). */
  chatActivity?: import('../assistant/ChatActivityHub.js').ChatActivityHub;
  /**
   * Fire one due schedule (workflow/cronFire.ts) — the handler every delivery of
   * a fire goes through: the edition's own route (cloud: RunHQ's signed
   * cron-fire) or an in-process scheduler. Absent (unit tests): every fire
   * answers `not_enabled`.
   */
  fireSchedule?: import('../workflow/cronFire.js').CronFireHandler;
  autoDeployService?: import('../services/AutoDeployService.js').AutoDeployService;
  autoFixTestsService?: import('../services/AutoFixTestsService.js').AutoFixTestsService;
  deployEnvironmentChangeLog?: import('../services/deployEnvironments/DeployEnvironmentChangeLog.js').DeployEnvironmentChangeLog;
  saveDeployEnvironments?: import('../services/deployEnvironments/saveDeployEnvironments.js').SaveDeployEnvironments;
  deployAccess?: import('../services/deployEnvironments/deployAccess.js').DeployAccess;
  deployFixLoopService?: import('../services/DeployFixLoopService.js').DeployFixLoopService;
  roleService: RoleService;
  agentRunner?: AgentRunner;
  /** What the server's own model calls run on, and the state `/info` reports (services/modelProvider). */
  serverModel?: import('../services/modelProvider/ModelRouter.js').ModelRouter;
  terminalManager?: TerminalSessionManager;
  claudeCodeManager?: ClaudeCodeSessionManager;
  codexChatManager?: CodexChatSessionManager;
  openclawManager?: OpenClawManager;
  localServersService?: LocalServersService;
  dockerServersService?: DockerServersService;
  eventBus?: ServerEventBus;
  activityMonitor?: ActivityMonitor;
  // Redesign services
  projectService?: import('../services/TankService.js').ProjectService;
  agentEntityService?: import('../services/AgentEntityService.js').AgentEntityService;
  todoService?: import('../services/CanonicalTaskExecutionStateService.js').TodoService;
  taskReadService?: import('../services/WorkspaceTaskReadService.js').WorkspaceTaskReadService;
  /** The edition's ticket store (edition/contracts.ts TaskStore). */
  canonicalTaskApi: TaskStore;
  jobService?: import('../services/JobService.js').JobService;
  /**
   * Shared Todo-page/cron job-creation machinery. Threaded through so the
   * widget assign route can fall back to it (chat-agent job with the task
   * seeded + agent loop started) when the GitHub coder launcher does not fire.
   */
  jobCreator?: import('../services/JobCreator.js').JobCreator;
  worktreeManager?: import('../services/WorktreeManager.js').WorktreeManager;
  worktreeMetricsService?: import('../services/WorktreeMetricsService.js').WorktreeMetricsService;
  /** The disk survey and its reclaim actions (Server settings › Storage). */
  storageService?: import('../services/StorageService.js').StorageService;
  /** Per-member commits on the projects' base branches (Reports › Members). */
  memberCommitActivityService?: import('../services/MemberCommitActivityService.js').MemberCommitActivityService;
  /** Worktree removal by branch — shared by the Git tab's bulk delete and Storage's cleanup. */
  projectWorktreeRemoval?: import('../services/ProjectWorktreeRemoval.js').ProjectWorktreeRemoval;
  previewManager?: import('../services/PreviewManager.js').PreviewManager;
  prPreviewService?: import('../services/prPreview/PreviewSlotService.js').PreviewSlotService;
  previewNotificationService?: import('../services/prPreview/PreviewNotificationService.js').PreviewNotificationService;
  /** The chat dock's per-user transcript store. */
  assistantStore?: import('../assistant/AssistantStore.js').AssistantStore;
  /** What each room turn did, event by event (GET /assistant/turns/:turnId/trace). */
  turnTraceStore?: import('../assistant/TurnTraceStore.js').TurnTraceStore;
  /** Live assistant turns for the coder engines' stdio MCP shim (registers the loopback turn routes). */
  turnRegistry?: import('../assistant/mcp/TurnRegistry.js').TurnRegistry;
  /** The agents a chat can run on; validates a chat's `assistantAgentId`. */
  agentOptions?: import('../assistant/AgentOptions.js').AgentOptions;
  previewCommandSetup?: import('../services/prPreview/PreviewCommandSetupService.js').PreviewCommandSetupService;
  coderKinds?: import('./routes/deps.js').RouteDeps['coderKinds'];
  newJobCoders?: import('./routes/deps.js').RouteDeps['newJobCoders'];
  coderSandbox?: import('./routes/deps.js').RouteDeps['coderSandbox'];
  jobEnv?: import('./routes/deps.js').RouteDeps['jobEnv'];
  claudeLoginService?: import('./routes/deps.js').RouteDeps['claudeLoginService'];
  codexLoginService?: import('./routes/deps.js').RouteDeps['codexLoginService'];
  claudeAccountPool?: import('./routes/deps.js').RouteDeps['claudeAccountPool'];
  runhqInference?: import('./routes/deps.js').RouteDeps['runhqInference'];
  dictationService?: import('./routes/deps.js').RouteDeps['dictationService'];
  cloudDictation?: import('./routes/deps.js').RouteDeps['cloudDictation'];
  pushPreviewSetupProgress?: import('./routes/deps.js').RouteDeps['pushPreviewSetupProgress'];
  /** Boot diagnostics for the preview pipeline. */
  previewBootReporter?: import('../services/preview/PreviewBootReporter.js').PreviewBootReporter;
  channelTeardownService?: import('../services/ChannelTeardownService.js').ChannelTeardownService;
  jobLifecycleService?: import('../services/JobLifecycleService.js').JobLifecycleService;
  /** Guarded worktree removal, shared by the delete endpoint and End Session. */
  worktreeCleanup?: import('../services/JobWorktreeCleanup.js').JobWorktreeCleanup;
  logService?: import('../services/LogService.js').LogService;
  projectSecretsService?: import('../services/secrets/ProjectSecretsService.js').ProjectSecretsService;
  projectRepoService?: import('../services/repo/ProjectRepoService.js').ProjectRepoService;
  deployService?: import('../services/DeployService.js').DeployService;
  /** Where ticket attachment bytes are kept (edition/contracts.ts AttachmentStore). Absent: attachments cannot be stored. */
  attachmentStore?: AttachmentStore;
  /** The edition's GitHub access for linked repositories (edition/contracts.ts GitHubCredentials). */
  github?: GitHubCredentials;
  prAuditService?: import('../services/github/PrAuditService.js').PrAuditService;
  prMergeRegistry?: import('../services/github/PrMergeRegistry.js').PrMergeRegistry;
  autoMergeService?: import('../services/github/AutoMergeService.js').AutoMergeService;
  baseBranchSyncRegistry?: import('../services/repo/BaseBranchSyncRegistry.js').BaseBranchSyncRegistry;
  baseSyncRecheck?: import('../services/repo/BaseSyncRecheck.js').BaseSyncRecheck;
  projectSetupService?: import('../services/ProjectSetupService.js').ProjectSetupService;
  gitCredentialSecret?: string;
  onSetJobStatus?: (jobId: string, status: JobStatus, summary: string) => void;
  serverSecretsService?: import('../services/secrets/ServerSecretsService.js').ServerSecretsService;
  projectSandboxService?: ProjectSandboxService;
  /** Probed so GET /tanks/:id/sandbox can report whether this host can actually confine. */
  sandboxSpawnService?: import('../services/SandboxSpawnService.js').SandboxSpawnService;
  sandboxMigrationScanner?: SandboxMigrationScanner;
  projectWorktreeRulesService?: ProjectWorktreeRulesService;
  migrationRunner?: MigrationRunnerService;
  /** Workflow subsystem — only present when WORKFLOWS_V1 flag is on. */
  workflowSubsystem?: WorkflowSubsystem | null;
  jobAdmissionController?: import('../services/JobAdmissionController.js').JobAdmissionController;
  /** Typed destructive-op approval store (backs POST /api/workflow-approvals/:token). */
  approvalStore?: import('../workflow/destructiveOpApproval.js').PendingApprovalStore;
  /** Operator service — owns turn lifecycle for workflow-channel chat (M5+). */
  operatorService?: import('../operator/OperatorService.js').OperatorService;
  /**
   * Operator approval service — wired alongside `operatorService` when the
   * Anthropic API key is set. Required to mount the M6 approval-resolution
   * routes (`POST /operator/approvals/:id/{approve|reject}`).
   */
  operatorApprovalService?: import('../operator/approvalService.js').OperatorApprovalService;
  /**
   * Active-goal CRUD service — wired alongside `operatorService` when the
   * Anthropic API key is set (M8 D20). Backs the
   * `GET /operator/channels/:id/state` endpoint used by the
   * `ActiveGoalBanner` to hydrate on mount.
   */
  activeGoalService?: import('../operator/ActiveGoalService.js').ActiveGoalService;
  /**
   * Operator question service — wired alongside `operatorService` when the
   * Anthropic API key is set (M8 D15). Backs the
   * `POST /operator/questions/:id/answer` endpoint; the route falls back to
   * 503 when this is omitted (e.g. local-dev boot without Anthropic).
   */
  operatorQuestionService?: import('../operator/OperatorQuestionService.js').OperatorQuestionService;
  /**
   * Operator memory service — wired alongside `operatorService` when the
   * Anthropic API key is set (M8 D14). Backs the
   * `PATCH /operator/summaries/:id` endpoint; the route falls back to 503
   * when this is omitted.
   */
  operatorMemoryService?: import('../operator/OperatorMemoryService.js').OperatorMemoryService;
  /**
   * Agent editor chat service — backs the editor-chat routes for agent
   * template editing. Present only when wired during server boot (requires
   * agentEntityService, chatChannelService, workflowSubsystem, and
   * agentLoopFactory deps).
   */
  agentEditorChatService?: import('../services/AgentConversationService.js').AgentConversationService;
  /**
   * Lightweight Haiku model-call seam (`callHaiku` from server boot). Threaded
   * through to `RouteDeps.callModel` so the super-admin /tests harness reuses
   * the SAME model boundary `StallAssessor` uses — no second LLM client.
   */
  callModel?: import('./routes/deps.js').RouteDeps['callModel'];
  /** The edition's own `runhq` commands (ServerEdition.cliCommands): their job-token routes are let through. */
  cliCommands?: readonly import('../services/runhqCli.js').RunhqCliCommand[];
  /** The edition this server was composed as, served on `/info`. Absent (unit tests): `/info` omits it. */
  edition?: Edition;
  /** Routes the edition adds (edition/serverEdition.ts EditionHttpRoutes). */
  editionRoutes?: EditionHttpRoutes;
  /** The edition's live sessions (EditionRuntime.liveSessions): where jobs' live chats are mirrored. Absent: nowhere. */
  liveSessions?: import('../services/liveChatBridge.js').LiveSessions;
  /** The agent actions waiting for a person (services/agentSafety/approvalGate.ts). Absent: no approval routes. */
  agentApprovals?: AgentApprovalRouteDeps['approvals'];
  /** The owner's own model providers (Settings › AI). Absent: no model-provider routes. */
  configuredModels?: import('../services/modelProvider/byo/ConfiguredModels.js').ConfiguredModels;
  /** Each project's coder gateways. Absent: the routes offer none. */
  coderGateways?: import('../services/coderGateway/CoderGateways.js').CoderGateways;
  /**
   * Secret values the edition holds that a job can reach (EditionRuntime.sensitiveValues), read on every scrub:
   * they never leave the workspace in a job's outward words, like the project's and the server's secrets.
   */
  heldSecrets?: () => string[];
}

/**
 * The network context of the Node request behind a Hono context — resolved by
 * the ingress gate before Hono ran (`server.ts` passes `{ incoming: req }` as
 * the Hono env). A context with no Node request (a unit test's `app.request`)
 * is UNKNOWN, which only refuses where a restriction applies.
 */
export function requestNetwork(c: Context) {
  return networkContextOf((c.env as { incoming?: IncomingMessage } | undefined)?.incoming);
}

/** The HTTP answer to a failed authentication: 403 + the refusal for a network refusal, else 401/403. */
function authFailureResponse(c: Context, result: AuthResult, mismatchIsForbidden: boolean) {
  if (result.reason === 'network' && result.network) return c.json(result.network, 403);
  const status = mismatchIsForbidden && result.reason === 'server-mismatch' ? 403 : 401;
  return c.json({ success: false, error: result.error ?? 'Invalid token' }, status);
}

type Variables = {
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  isOwner: boolean;
};

/**
 * The terminal and chat instances of `agentIds`, grouped nowhere — one flat
 * list the client indexes by agent. Same fields as the per-agent instances
 * route (`terminalInstanceOf` / `claudeInstanceOf`), so the client treats
 * both as the same thing. A job's pane needs the chat instance as well as
 * the terminals to open on Chat at once: the chat is what is ATTACHED to
 * the coder terminal, and without it the pane cannot tell a conversation
 * from an empty shell until the per-agent fetch answers.
 */
export function listTerminalInstances(
  terminalManager: TerminalSessionManager | undefined,
  agentIds: Iterable<string>,
  claudeCodeManager?: ClaudeCodeSessionManager,
  codexChatManager?: CodexChatSessionManager,
): Array<{ agentId: string } & (TerminalInstanceShape | ClaudeInstanceShape)> {
  const visible = new Set(agentIds);
  const out: Array<{ agentId: string } & (TerminalInstanceShape | ClaudeInstanceShape)> = [];
  for (const agentId of visible) {
    if (terminalManager) {
      for (const terminal of terminalManager.getSessionsForAgent(agentId)) {
        out.push({ agentId, ...terminalInstanceOf(terminalManager, terminal) });
      }
    }
    if (claudeCodeManager) {
      for (const session of claudeCodeManager.getSessionsForAgent(agentId)) {
        out.push({ agentId, ...claudeInstanceOf(session) });
      }
    }
    if (codexChatManager) {
      for (const session of codexChatManager.getSessionsForAgent(agentId)) {
        out.push({ agentId, ...codexInstanceOf(session) });
      }
    }
  }
  return out;
}

export function createHttpServer(deps: HttpServerDeps): Hono<{ Variables: Variables }> {
  const { config, startTime, db, auth, channelService, agentService, fileService, serverSettingsService, chatChannelService, roleService, agentRunner, serverModel, terminalManager, claudeCodeManager, codexChatManager, openclawManager, localServersService, dockerServersService, eventBus, activityMonitor, projectService, agentEntityService, todoService, taskReadService, canonicalTaskApi, jobService, jobCreator, worktreeManager, worktreeMetricsService, storageService, memberCommitActivityService, projectWorktreeRemoval, previewManager, prPreviewService, previewNotificationService, assistantStore, turnTraceStore, turnRegistry, agentOptions, previewCommandSetup, coderKinds, newJobCoders, pushPreviewSetupProgress, channelTeardownService, jobLifecycleService, worktreeCleanup, logService, projectSecretsService, projectRepoService, deployService, github, prAuditService, prMergeRegistry, autoMergeService, baseBranchSyncRegistry, baseSyncRecheck, projectSetupService, gitCredentialSecret, onSetJobStatus, serverSecretsService, workflowSubsystem, jobAdmissionController, approvalStore, operatorService, operatorApprovalService, activeGoalService, operatorQuestionService, operatorMemoryService, agentEditorChatService, callModel, previewBootReporter, coderSandbox, jobEnv, claudeLoginService, codexLoginService, claudeAccountPool, runhqInference, dictationService, cloudDictation, autoDeployService, autoFixTestsService, deployFixLoopService, deployEnvironmentChangeLog, saveDeployEnvironments, deployAccess } = deps;

  // Per-project filesystem sandbox: state/allowlist CRUD + migration scanner.
  // Prefer the instances passed in by the parent (server.ts wires them
  // alongside SandboxSpawnService for terminal-spawn enforcement) so HTTP
  // routes and the PTY layer share state. Fall back to local construction
  // for callers that don't share — e.g. isolated HTTP-only tests.
  // ProjectSandboxService uses raw SQL via the underlying better-sqlite3
  // client (drizzle exposes it as `$client`); SandboxMigrationScanner is stateless.
  const sqliteClient = (db as unknown as { $client: Database }).$client;
  // The routes the `runhq` CLI reaches with a job's token: the shared commands' and the edition's.
  const isJobTokenRoute = jobTokenRouteMatcher(deps.cliCommands ?? []);
  const projectSandboxService = deps.projectSandboxService ?? new ProjectSandboxService(sqliteClient);
  const sandboxMigrationScanner = deps.sandboxMigrationScanner ?? new SandboxMigrationScanner();
  const projectWorktreeRulesService = deps.projectWorktreeRulesService ?? new ProjectWorktreeRulesService(sqliteClient);
  const tabLayoutService = new TabLayoutService(sqliteClient);
  const migrationRunner = deps.migrationRunner ?? new MigrationRunnerService(db);
  const userUiPreferencesService = new UserUiPreferencesService(sqliteClient);
  const fileLocationVisitsService = new FileLocationVisitsService(sqliteClient);
  const formDraftService = new FormDraftService(sqliteClient);

  // Initialize channel orchestrator for external messaging
  const channelOrchestrator = initChannelOrchestrator({
    db,
  });

  const app = new Hono<{ Variables: Variables }>();

  // Middleware
  app.use('*', cors({
    origin: CORS_ALLOW_ORIGIN,
    allowHeaders: CORS_ALLOW_HEADERS,
    allowMethods: CORS_ALLOW_METHODS,
    maxAge: CORS_MAX_AGE_SECONDS,
  }));
  app.use('*', logger());

  // Health check (no auth)
  app.get('/health', (c) => {
    const uptime = Math.floor((Date.now() - startTime.getTime()) / 1000);
    const response: Record<string, unknown> = {
      status: 'ok',
      version: config.version,
      uptime,
    };

    // When running inside a Fly machine, provide a proxy WebSocket URL so clients
    // that can't reach this port directly can connect through the preview proxy.
    // For per-tenant workspaces the leftmost hostname label includes an extra
    // `-<flyAppName>` suffix so the preview-router Worker can dispatch to the
    // right Fly app — see ./preview-host.ts.
    const flyMachineId = process.env.FLY_MACHINE_ID;
    const previewDomain = config.previewDomain;
    if (flyMachineId && previewDomain) {
      const label = buildPreviewHostLabel(config.port, flyMachineId);
      response.proxyWsUrl = `wss://${label}.${previewDomain}/ws`;
    }

    return c.json(response);
  });

  // Machine status (no auth) — used by deploy script to skip active machines
  app.get('/status', (c) => {
    const response: StatusResponse = {
      activeSessions: {
        terminals: terminalManager?.getSessionCount() ?? 0,
      },
    };
    return c.json(response);
  });

  // Server info (no auth)
  app.get('/info', (c) => {
    const response: InfoResponse = {
      serverId: config.serverId,
      name: config.serverName,
      version: config.version,
      release: config.release ?? null,
      authMode: config.authMode,
      ...(deps.edition ? { edition: deps.edition.id, capabilities: [...deps.edition.capabilities] } : {}),
      ...(serverModel ? { serverAi: serverModel.status() } : {}),
      previewDomain: config.previewDomain,
      // Per-tenant Fly-app suffix the client must append to the preview
      // host label. `-<flyAppName>` when running inside a per-tenant Fly
      // workspace, '' otherwise. See preview-host.ts.
      previewHostExtraSuffix: getPreviewHostExtraSuffix(),
      loopbackPreviewOrigin: loopbackPreviewOriginOf(config),
      projectBaseDir: getProjectBaseDir(),
      features: {
        claudeCodeTab: config.flags.CLAUDE_CODE_TAB === true,
        // Structural capability: this build serves the coder-dispatch GitHub
        // routes (audit/fix, resolve-conflicts, base-sync/resolve), so it can
        // run those follow-ups as jobs. Older images that predate the routes
        // also predate this flag, so the client hides the one-click actions for
        // them instead of dispatching into a 404 and calling it "out of date".
        githubJobDispatch: true,
        teamBrowser: config.flags.TEAM_BROWSER === true,
        // Structural: this build answers claude:task_output / claude:stop_task.
        backgroundTaskControl: true,
        // Structural: this build answers claude:agent_transcript (a subagent's own conversation).
        agentTranscript: true,
      },
    };
    return c.json(response);
  });

  // Permission check (called by cloud API to verify server RBAC permissions).
  // Authenticated via a BE-minted server session JWT; verification and
  // serverId-binding live in the auth service so algorithm selection and
  // tenant isolation stay in one place.
  app.get('/permissions/check', async (c) => {
    const authHeader = c.req.header('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (!token) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }

    if (!auth.verifyServerSessionJwt) {
      return c.json({ success: false, error: 'Endpoint unavailable in this auth mode' }, 500);
    }
    const result = await auth.verifyServerSessionJwt(token, requestNetwork(c));
    if (!result.success) return authFailureResponse(c, result, true);

    const userId = c.req.query('userId');
    const permission = c.req.query('permission') || 'administrator';
    if (!userId) {
      return c.json({ success: false, error: 'userId is required' }, 400);
    }

    const hasPermission = roleService.hasServerPermission(config.serverId, userId, permission as any);
    return c.json({ success: true, hasPermission });
  });

  // Return this workspace's current effective admin user-ID list.
  // Called by BE's backfill script to seed the admin mirror for existing
  // servers. Authenticated via the same BE-minted JWT as /permissions/check.
  app.get('/admin-list', async (c) => {
    const authHeader = c.req.header('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (!token) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }

    if (!auth.verifyServerSessionJwt) {
      return c.json({ success: false, error: 'Endpoint unavailable in this auth mode' }, 500);
    }
    const result = await auth.verifyServerSessionJwt(token, requestNetwork(c));
    if (!result.success) return authFailureResponse(c, result, true);

    const admins = Array.from(roleService.computeAdminSet(config.serverId)).sort();
    return c.json({ success: true, admins });
  });

  // =========================================================================
  // Public file route (served as static assets via <img src>; full auth-gated
  // serve via signed URLs is a future migration). Hardened against stored XSS
  // by servedUploadType: only raster images/audio/video render inline; all
  // else is a sandboxed octet-stream download.
  // =========================================================================
  app.get('/api/todos/uploads/:filename', (c) => {
    const filename = c.req.param('filename');
    if (!isUploadName(filename)) {
      return c.json({ success: false, error: 'Invalid filename' }, 400);
    }
    const filePath = todoUploadPath(config.dataDir, filename);
    if (!fs.existsSync(filePath)) {
      return c.json({ success: false, error: 'File not found' }, 404);
    }
    const served = servedUploadType(filename);
    const fileBuffer = fs.readFileSync(filePath);
    return new Response(fileBuffer, {
      headers: {
        'Content-Type': served.contentType,
        'Content-Length': String(fileBuffer.length),
        'Cache-Control': 'private, max-age=3600',
        ...served.headers,
      },
    });
  });

  // =========================================================================
  // API routes with auth
  // =========================================================================
  const api = new Hono<{ Variables: Variables }>();

  // Auth middleware for API routes.
  //
  // `/api/internal/*` endpoints (cron-fire, widget-triager-*) are signed with
  // HMAC by the BE and have no Bearer token. They're registered directly on
  // the root `app` (after `app.route('/api', api)`) and rely on Hono's
  // fall-through behaviour when the sub-app doesn't match the path. Calling
  // `next()` here without claiming the request gives them a chance to handle
  // it; the standard bearer-auth check would otherwise return 401 before the
  // HMAC handler ever ran (which is exactly the failure that broke cron — BE
  // got 401 instead of 202 and the dispatch tripped its 10s timeout).
  api.use('*', async (c, next) => {
    if (c.req.path.startsWith('/api/internal/')) {
      await next();
      return;
    }

    const authHeader = c.req.header('Authorization');
    const hasBearerToken = authHeader?.startsWith('Bearer ') === true;
    if (isJobTokenRoute(c.req.path) && c.req.header('X-RunHQ-Job-Token') && !hasBearerToken) {
      c.set('userId', null);
      c.set('userName', null);
      c.set('userEmail', null);
      c.set('isOwner', false);
      await next();
      return;
    }

    let token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    // Without a bearer token, the auth mode's own credential (Community: the session cookie, CSRF-checked on writes).
    if (token === undefined && auth.requestCredential) {
      const credential = auth.requestCredential({ method: c.req.method, header: (name) => c.req.header(name) });
      if (credential.kind === 'refused') return c.json({ success: false, error: credential.error, code: credential.code }, 403);
      if (credential.kind === 'token') token = credential.token;
    }

    const result = await auth.authenticate(token, requestNetwork(c));

    if (!result.success) {
      if (result.reason === 'network' && result.network) return c.json(result.network, 403);
      return c.json({ success: false, error: result.error || 'Unauthorized' }, 401);
    }

    c.set('userId', result.userId || null);
    c.set('userName', result.userName || null);
    c.set('userEmail', result.userEmail || null);
    c.set('isOwner', result.isOwner ?? false);

    await next();
  });

  // A browser job (services/privacy/JobPrivacy.ts) is the team's to read and its member's alone to act on: under
  // /api/jobs/:id, any member may read (GET, and the writes the registry calls 'read') and stop it or end its session
  // ('stop'); every other write is an attempt to act on it, refused to anyone but its member and reported (JobPrivacy
  // .canAct). GET /api/jobs/:id itself always answers (redacted for a caller who may not read it). A job-token request
  // is the job itself (its route checks the token for this very job id), and so may reach its own routes.
  const jobPrivacy = deps.jobPrivacy;
  // Every door's privacy class: the shared registry's, and the edition's for the routes it mounts.
  const doors = httpDoors(deps.editionRoutes);
  if (jobPrivacy) {
    const guard = async (c: Context<{ Variables: Variables }>, next: Next) => {
      const jobId = c.req.param('id');
      const ownCall = c.get('userId') === null && !!c.req.header('X-RunHQ-Job-Token') && isJobTokenRoute(c.req.path);
      const route = handlerRoute(c);
      const door: DoorAttempt = c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : route ? doors.attemptOf(routeKey(route.method, route.path)) : 'act';
      const readingRecord = door === 'read' && c.req.path.replace(/\/+$/, '') === `/api/jobs/${jobId}`;
      if (jobId && !ownCall && !readingRecord && !mayDo(jobPrivacy, c.get('userId'), jobId, door)) {
        return c.json({ success: false, error: refusalOf(door), code: 'job_private' }, 403);
      }
      await next();
    };
    api.use('/jobs/:id', guard);
    api.use('/jobs/:id/*', guard);
  }

  // Deny by default (http/privacyGuard.ts): any request naming a private job's content (path, query or body) is
  // refused to anyone it is not theirs to read or act on, unless the route decides that id itself
  // (http/privacyRegistry.ts). After authentication (it needs who is asking), before every API route.
  const privacyGuard = jobPrivacy
    ? createPrivacyGuard({
        privacy: jobPrivacy,
        jobOfRun: (runId) => workflowSubsystem?.runSvc.get(runId)?.jobId ?? null,
        // A job conversation (job_conversations), or a live Claude conversation (its session id) of a job's agent.
        jobOfConversation: (conversationId) => {
          const own = jobService?.jobOfConversation(conversationId) ?? null;
          if (own) return own;
          const agentId = claudeCodeManager?.agentOfConversation(conversationId) ?? null;
          return agentId ? jobPrivacy.privateJobOf(agentId) : null;
        },
        ...(deps.jobsOfPort ? { jobsOfPort: deps.jobsOfPort } : {}),
      }, doors)
    : null;
  if (privacyGuard) api.use('*', privacyGuard);

  // The client address as THIS workspace observes it. The allowlist settings
  // show it next to the BE's view (`/api/network/whoami` on the BE): the two
  // can differ — by IP family, or by a different egress — and an admin adding
  // "my current IP" must see the one the workspace will judge.
  api.get('/network/whoami', (c) => {
    const network = requestNetwork(c);
    return c.json({ ip: network.internal ? null : network.clientIp });
  });

  // =========================================================================
  // Batch init - returns all entities needed to hydrate the client in one call
  // =========================================================================
  api.get('/init', async (c) => {
    const isOwner = c.get('isOwner');
    const userId = c.get('userId');
    // `shape=lean`: what the web client hydrates from — list-shaped todo rows
    // (active + recently settled) with an index of all, no legacy `channels`,
    // no system prompts. The full shape stays for clients that never asked.
    const lean = c.req.query('shape') === 'lean';
    // `agents=ids` (lean only): name the visible agents by id instead of
    // sending them. Every agent IS an agent-feature channel already in
    // `unifiedChannels` (ChannelService.channelToAgent), and every job's chat
    // is one — so the full list repeated each job's channel a second time and
    // grew with every job ever started. The client rebuilds the agents from
    // their channels; the ids carry this viewer's agent visibility, which is
    // narrower than channel visibility (role overrides on view_agent).
    const agentIdsOnly = lean && c.req.query('agents') === 'ids';
    // `channels=live` (lean only): leave out the chat channels — and so the
    // agents — of archived jobs. They are most of a mature workspace's
    // channels and none of what it shows; a client that opens an archived
    // job fetches its channel then (JobView), as it already must for a
    // private one.
    const liveChannelsOnly = lean && c.req.query('channels') === 'live';
    let agents = agentService.list({});
    let allChannels = channelService.list(config.serverId);
    if (liveChannelsOnly && jobService) {
      const archived = jobService.archivedJobChannelIds(config.serverId);
      if (archived.size > 0) {
        agents = agents.filter(a => !archived.has(a.id));
        allChannels = allChannels.filter(ch => !archived.has(ch.id));
      }
    }
    const categories = agentService.listCategories(config.serverId);
    const groups = categories; // Backward compat alias
    let channels = channelService.listChatChannels(config.serverId);
    const roles = roleService.listRoles(config.serverId);
    const userRoles = roleService.getAllUserRoleAssignments(config.serverId);

    // Resolve current user's base permissions
    let myPermissions: import('@runhq/server-protocol').PermissionSet | undefined;
    if (config.authMode !== 'none' && userId) {
      agents = roleService.filterVisibleAgents(config.serverId, userId, agents, isOwner);
      channels = roleService.filterVisibleChannels(config.serverId, userId, channels, isOwner);
      allChannels = roleService.filterVisibleUnifiedChannels(config.serverId, userId, allChannels, isOwner);
      myPermissions = roleService.resolveAgentPermissions(config.serverId, userId, '', undefined, isOwner);
    }

    // Redesign entities
    const tanks = projectService?.list(config.serverId) ?? [];
    const agentEntities = agentEntityService?.list(config.serverId) ?? [];
    // The client-facing read: the last BE answer at once (the round trip
    // behind it was the whole time-to-first-byte of this response), refreshed
    // behind the read; what changed arrives as todo:* events.
    const taskFilters = { serverId: config.serverId, userId: userId || undefined };
    const hydration = taskReadService
      ? (lean ? await taskReadService.listForHydration(taskFilters) : { todos: await taskReadService.listForClients(taskFilters), todoIndex: undefined })
      : { todos: [], todoIndex: lean ? [] : undefined };
    const todos = hydration.todos;
    // A private job reaches anyone but its member redacted (services/privacy/JobPrivacy.ts).
    const jobs = (jobService?.listByServer(config.serverId) ?? []).map((j) => (deps.jobPrivacy ? deps.jobPrivacy.forViewer(j, userId) : j));

    // Per-channel chat message counts for unread tracking
    const chatChannelIds = allChannels.filter(ch => ch.type !== 'todo').map(ch => ch.id);
    const chatMessageCounts = channelService.getChatMessageCounts(chatChannelIds);

    // Server-wide settings (e.g. agent defaults) so the client can read synchronously
    const serverSettings = serverSettingsService.get(config.serverId);

    // Every live terminal on the visible agents, in the shape GET
    // /agents/:id/instances returns. With this the client mounts a job's
    // terminal on the same commit that opens the job, instead of after a
    // round trip for that list — the same events that keep that list fresh
    // (instance:created/closed/stateChanged) keep this one fresh.
    const terminalInstances = listTerminalInstances(terminalManager, agents.map(a => a.id), config.flags?.CLAUDE_CODE_TAB ? claudeCodeManager : undefined, config.flags?.CLAUDE_CODE_TAB ? codexChatManager : undefined);
    // …and which terminal each job's agent works in (the pane's chat lives on
    // that one), from one read of the jobs' workflows — keyed by the job's
    // channel, which is what the pane is opened with.
    const coderTerminals: Record<string, CoderTerminal> = {};
    const codersByJob = jobCoderTerminals({ workflowSubsystem }, jobs.map(j => j.id));
    for (const job of jobs) {
      const coder = codersByJob.get(job.id);
      if (coder && job.channelId) coderTerminals[job.channelId] = coder;
    }

    if (lean) {
      const sentChannelIds = new Set(allChannels.map(ch => ch.id));
      const withoutPrompt = (ch: Channel): Channel => ch.agentConfig?.systemPrompt === undefined ? ch : { ...ch, agentConfig: (({ systemPrompt: _p, ...rest }) => rest)(ch.agentConfig) };
      return c.json({ success: true, data: {
        // With `agents=ids`, `agents` keeps only the visible agents whose
        // channel this viewer is NOT sent (a private channel they may not
        // view) — normally none; the client still needs those whole.
        agents: (agentIdsOnly ? agents.filter(a => !sentChannelIds.has(a.id)) : agents)
          .map(({ systemPrompt: _p, ...rest }) => rest),
        ...(agentIdsOnly && { agentIds: agents.map(a => a.id) }),
        categories, groups, unifiedChannels: allChannels.map(withoutPrompt), roles: { roles, userRoles }, myPermissions,
        previewDomain: config.previewDomain, previewHostExtraSuffix: getPreviewHostExtraSuffix(), loopbackPreviewOrigin: loopbackPreviewOriginOf(config), tanks, agentEntities,
        todos, todoIndex: hydration.todoIndex, jobs, chatMessageCounts, serverSettings, terminalInstances, coderTerminals,
        // This member's saved pane layouts (GET /projects/tab-layouts), so
        // entering a project picks its tool without a request of its own.
        tabLayouts: tabLayoutService.listForUser(config.serverId, userId ?? 'local'),
      } });
    }
    return c.json({ success: true, data: { agents, categories, groups, channels, unifiedChannels: allChannels, roles: { roles, userRoles }, myPermissions, previewDomain: config.previewDomain, previewHostExtraSuffix: getPreviewHostExtraSuffix(), loopbackPreviewOrigin: loopbackPreviewOriginOf(config), tanks, agentEntities, todos, jobs, chatMessageCounts, serverSettings, terminalInstances, coderTerminals } });
  });

  // =========================================================================
  // System usage endpoints (lightweight, kept inline)
  // =========================================================================
  api.get('/disk-usage', (c) => {
    try {
      const stats = fs.statfsSync(config.dataDir);
      const totalBytes = stats.bsize * stats.blocks;
      const freeBytes = stats.bsize * stats.bfree;
      const usedBytes = totalBytes - freeBytes;
      return c.json({
        success: true,
        data: {
          totalBytes,
          usedBytes,
          freeBytes,
          usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
        },
      });
    } catch {
      return c.json({ success: true, data: null });
    }
  });

  // CPU usage tracking: store previous snapshot to compute delta (real-time usage).
  // Delta math is shared with CpuMonitorService (single source of truth) via the
  // `readCpuTotals`/`cpuBusyPercent` helpers; this endpoint keeps its own
  // request-scoped snapshot so the % reflects load since the client last polled.
  let prevCpuSnapshot = readCpuTotals();
  let prevCpuPercent = 0;

  function getProcessCount(): number {
    try {
      // Fast: read /proc on Linux, fall back to ps
      const dirs = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name));
      return dirs.length;
    } catch {
      try {
        return parseInt(execSync('ps -e --no-headers | wc -l', { encoding: 'utf8', timeout: 2000 }).trim(), 10) || 0;
      } catch { return 0; }
    }
  }

  api.get('/system-usage', (c) => {
    const cpus = os.cpus();
    const current = readCpuTotals();
    const cpuPercent = cpuBusyPercent(prevCpuSnapshot, current, prevCpuPercent);
    prevCpuSnapshot = current;
    prevCpuPercent = cpuPercent;

    const totalMem = os.totalmem();
    const usedMem = totalMem - os.freemem();
    const memPercent = Math.round((usedMem / totalMem) * 100);

    let disk: { totalBytes: number; usedBytes: number; usedPercent: number } | null = null;
    try {
      const stats = fs.statfsSync(config.dataDir);
      const totalBytes = stats.bsize * stats.blocks;
      const usedBytes = totalBytes - (stats.bsize * stats.bfree);
      disk = { totalBytes, usedBytes, usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0 };
    } catch {}

    return c.json({
      success: true,
      data: {
        cpu: { percent: cpuPercent, cores: cpus.length, processes: getProcessCount() },
        memory: { totalBytes: totalMem, usedBytes: usedMem, usedPercent: memPercent },
        disk,
      },
    });
  });

  // The process manager (administrators). A private browser job's processes are its member's alone
  // (services/processes/ProcessPrivacy.ts): listed to and stopped by the workspace's members (administrators: the
  // process manager is theirs). The privacy guard cannot resolve a pid, so these routes decide it themselves
  // (privacyRegistry: owns all).
  const processPrivacy = deps.processPrivacy ?? new ProcessPrivacy({
    privacy: deps.jobPrivacy ?? { hasPrivateJobs: () => false, privateJobIds: () => [], canSee: () => true, canStop: () => true },
    jobOfUid: () => null,
    rootPidsOfJob: (jobId) => (terminalManager?.getSessionsByJob(jobId) ?? []).map((s) => s.pty.pid),
  });
  const { requireServerPermission: requireServerPermissionHere } = createPermissionHelpers(config, roleService);

  api.get('/processes', async (c) => {
    const permErr = requireServerPermissionHere(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    try {
      return c.json({ success: true, data: processPrivacy.list(c.get('userId')) });
    } catch (err: any) {
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  api.post('/processes/:pid/kill', async (c) => {
    const permErr = requireServerPermissionHere(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const raw = c.req.param('pid');
    const pid = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return c.json({ success: false, error: 'Invalid PID' }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const signal = (body as any).signal || 'SIGTERM';
    const allowed = ['SIGTERM', 'SIGKILL'];
    if (!allowed.includes(signal)) {
      return c.json({ success: false, error: 'Invalid signal. Use SIGTERM or SIGKILL.' }, 400);
    }

    // Judged on the process table read now, right before the signal.
    if (!processPrivacy.mayTouch(c.get('userId'), pid)) {
      return jobPrivateResponse(c, 'This process belongs to a teammate’s private job.');
    }
    try {
      process.kill(pid, signal);
      return c.json({ success: true, message: `Sent ${signal} to process ${pid}` });
    } catch (err: any) {
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  // =========================================================================
  // Mount route modules on the api sub-app
  // =========================================================================

  const routeDeps: RouteDeps = {
    config,
    jobPrivacy: deps.jobPrivacy,
    pathAuthority: deps.pathAuthority,
    ...(deps.browserJobs ? { browserJobs: deps.browserJobs } : {}),
    db,
    channelService,
    agentService,
    serverSettingsService,
    chatChannelService,
    chatAutomationService: deps.chatAutomationService,
    chatActivity: deps.chatActivity,
    roleService,
    userUiPreferencesService,
    fileLocationVisitsService,
    formDraftService,
    fileService,
    agentRunner,
    serverModel,
    terminalManager,
    claudeCodeManager,
    codexChatManager,
    codexSessions: workflowSubsystem?.codexSessions,
    jobCodexSessions: workflowSubsystem?.jobCodexSessions,
    jobClaudeSessions: workflowSubsystem?.jobClaudeSessions,
    coderSandbox,
    jobEnv,
    claudeLoginService,
    codexLoginService,
    claudeAccountPool,
    runhqInference,
    dictationService,
    cloudDictation,
    openclawManager,
    localServersService,
    dockerServersService,
    eventBus,
    activityMonitor,
    channelOrchestrator,
    projectService,
    agentEntityService,
    todoService,
    taskReadService,
    canonicalTaskApi,
    jobService,
    worktreeManager,
    worktreeMetricsService,
    storageService,
    memberCommitActivityService,
    projectWorktreeRemoval,
    previewManager,
    prPreviewService,
    previewNotificationService,
    assistantStore,
    turnTraceStore,
    turnRegistry,
    agentOptions,
    previewCommandSetup,
    coderKinds,
    ...(deps.coderGateways ? { coderGateways: deps.coderGateways } : {}),
    newJobCoders,
    pushPreviewSetupProgress,
    channelTeardownService,
    jobLifecycleService,
    worktreeCleanup,
    projectSecretsService,
    ...(deps.heldSecrets ? { heldSecrets: deps.heldSecrets } : {}),
    ...(deps.attachmentStore ? { attachmentStore: deps.attachmentStore } : {}),
    projectRepoService,
    deployService,
    autoDeployService,
    autoFixTestsService,
    deployEnvironmentChangeLog,
    saveDeployEnvironments,
    deployAccess,
    deployFixLoopService,
    github,
    prAuditService,
    prMergeRegistry,
    autoMergeService,
    baseBranchSyncRegistry,
    baseSyncRecheck,
    projectSetupService,
    gitCredentialSecret,
    onSetJobStatus,
    serverSecretsService,
    projectSandboxService,
    sandboxSpawnService: deps.sandboxSpawnService,
    sandboxMigrationScanner,
    projectWorktreeRulesService,
    migrationRunner,
    workflowSubsystem,
    jobAdmissionController,
    approvalStore,
    operatorService,
    agentConversationService: agentEditorChatService,
    callModel,
    ...(deps.liveSessions ? { liveSessions: deps.liveSessions } : {}),
    previewBootReporter,
    };

  // Each module returns a Hono sub-app; mount them all on the api router
  const routeModules = [
    createAgentRoutes(routeDeps),
    createAgentFileRoutes(routeDeps),
    createAgentMessageRoutes(routeDeps),
    createCategoryRoutes(routeDeps),
    createInstanceRoutes(routeDeps),
    createClaudeSessionRoutes(routeDeps),
    createCoderAccountRoutes(routeDeps),
    createClaudeAccountRoutes(routeDeps),
    createDictationRoutes(routeDeps),
    createTerminalRoutes(routeDeps),
    createSettingsRoutes(routeDeps),
    createSecretsRoutes(routeDeps),
    createRepoRoutes(routeDeps),
    createStorageRoutes(routeDeps),
    createDeployRoutes(routeDeps),
    createProjectSetupRoutes(routeDeps),
    createTabLayoutRoutes(routeDeps),
    createUserPreferenceRoutes(routeDeps),
    createFileLocationRoutes(routeDeps),
    createFormDraftRoutes(routeDeps),
    createGitCredentialRoutes(routeDeps),
    createExternalChannelRoutes(routeDeps),
    createLocalServerRoutes(routeDeps),
    createChannelRoutes(routeDeps),
    createChatRoutes(routeDeps),
    createChatAutomationRoutes(routeDeps),
    createAssistantRoutes(routeDeps),
    // Redesign routes
    createTankRoutes(routeDeps),
    createSandboxRoutes(routeDeps),
    createWorktreeRulesRoutes(routeDeps),
    createAdminMigrationRoutes(routeDeps),
    createAgentEntityRoutes(routeDeps),
    createTodoRoutes(routeDeps),
    createJobRoutes(routeDeps),
    createPrPreviewRoutes(routeDeps),
    createBaseBranchSyncRoutes(routeDeps),
    createPreviewDiagnosticsRoutes(routeDeps),
    createTestsHarnessRoutes(routeDeps),
    createLogRoutes({ ...routeDeps, logService }),
  ];

  for (const mod of routeModules) {
    api.route('', mod);
  }

  // The agent actions waiting for a person to say yes (approval gates).
  if (deps.agentApprovals && jobService) {
    api.route('', createAgentApprovalRoutes({ config, roleService, approvals: deps.agentApprovals, jobs: jobService }));
  }

  // The owner's own model providers and coder gateways (Settings › AI).
  if (deps.configuredModels && serverModel) {
    registerModelProviderRoutes(api, {
      config,
      roleService,
      models: deps.configuredModels,
      status: () => serverModel.status(),
      gateways: deps.coderGateways ?? null,
      ...(projectService ? { projectExists: (projectId: string) => !!projectService.get(projectId) } : {}),
    });
  }

  // Workflow CRUD routes: auth-protected, mounted on the api sub-app so they
  // inherit its bearer-token middleware. Only wired when WORKFLOWS_V1 is on.
  // Registered after the loop to avoid the Hono generic type mismatch with
  // routeModules (which are typed as Hono<{ Variables: Variables }>).
  if (workflowSubsystem) {
    if (!jobService) {
      // Should be impossible — the workflow subsystem is wired with jobService
      // in server.ts boot. Fail loudly rather than silently disabling routes
      // that depend on resolving run → job → channel for permission checks.
      throw new Error('createHttpServer: workflowSubsystem present but jobService missing');
    }
    api.route('', createWorkflowRoutes({
      jobPrivacy: deps.jobPrivacy,
      workflowSvc: workflowSubsystem.workflowSvc,
      runSvc: workflowSubsystem.runSvc,
      runEventsStore: workflowSubsystem.runEventsStore,
      jobService,
      triggerRouter: workflowSubsystem.triggerRouter,
      roleService,
      config,
      terminalCoderAlive: (jobId) => (terminalManager?.getSessionsByJob(jobId) ?? [])
        .some((s) => s.pty?.pid !== undefined && (coderRunsUnderShell(s.pty.pid, 'claude') || coderRunsUnderShell(s.pty.pid, 'codex'))),
      jobCoderDisposition: (jobId) => workflowSubsystem.jobCoderDisposition(jobId),
      jobTranscripts: workflowSubsystem.jobTranscripts,
      jobCoderMidTurn: deps.jobCoderMidTurn,
      messageJobCoder: async ({ jobId, instruction, actingUserId, sender }) => {
        const outcome = await messageJob(routeDeps, {
          jobId,
          instruction,
          sender,
          actingUserId,
          reopenSummary: 'Resumed where its last turn was cut off',
          logTag: 'resume-cut-off',
        });
        if (isJobMessageRefusal(outcome)) return outcome;
        if (outcome.runId) return { runId: outcome.runId };
        return {
          status: outcome.notDriven === 'not_driveable' ? 409 : 503,
          error: outcome.notDriven === 'capacity'
            ? 'The server is running as many jobs as it can. Try again in a moment.'
            : 'The job’s coder could not be told to resume.',
        };
      },
    }));
  }

  // Typed destructive-op approval endpoint. Mounted whenever an
  // approvalStore is wired (always, in normal server.ts boot) so a
  // destructive modify_workflow batch blocked server-side can be
  // resolved by an explicit POST /api/workflow-approvals/:token.
  if (routeDeps.approvalStore) {
    api.route('', createWorkflowApprovalRoutes({ approvalStore: routeDeps.approvalStore, ...(deps.jobPrivacy ? { privacy: deps.jobPrivacy } : {}) }));
  }

  // Agent editor-chat routes — template-editor chat for agent entities.
  // Wired whenever agentEditorChatService is provided (requires Anthropic key
  // + workflow subsystem to be meaningful, but the routes themselves are safe
  // to mount unconditionally when the service is present).
  if (agentEditorChatService) {
    api.route('', createAgentEditorChatRoutes({
      agentEditorChatService,
      roleService,
      config,
    }));
  }

  // Operator routes (M6) — approval resolution endpoints. Wired only when
  // both the operator service and its approval service are present (which
  // require a configured Anthropic API key per server.ts boot logic).
  if (operatorService && operatorApprovalService) {
    api.route('', createOperatorRoutes({
      config,
      roleService,
      approvalService: operatorApprovalService,
      operatorService,
      activeGoalService,
      questionService: operatorQuestionService,
      memory: operatorMemoryService,
    }));
  }

  // Roles + invite links (has both authenticated and public routes)
  const { apiRoutes: roleApiRoutes, publicRoutes: rolePublicRoutes } = createRoleRoutes(routeDeps);
  api.route('', roleApiRoutes);

  // The edition's own authenticated routes.
  // What every fire goes through, however the edition delivers it.
  const editionHttp = {
    deps,
    routeDeps,
    fireSchedule: deps.fireSchedule ?? (async () => ({ status: 'not_enabled' as const, message: 'This server fires no schedules' })),
    jobReadyTokenSecret: resolveJobReadyTokenSecret({ gitCredentialSecret, serverToken: config.serverToken, staticToken: config.staticToken, serverId: config.serverId }),
  };
  deps.editionRoutes?.mountApi?.(api, editionHttp);

  app.route('/api', api);
  // The same guard for every route registered on the root app from here on (the HMAC-signed internal routes, the
  // external-channel webhooks, the OpenAI adapter): they have no member, so a private job's id is refused unless the
  // route decides it itself.
  if (privacyGuard) app.use('*', privacyGuard);

  // Public invite routes (no auth required)
  app.route('/api', rolePublicRoutes);

  // Workflow: public-facing routes that must NOT be on the auth-protected api sub-app.
  // Hono falls through from the sub-app when a path isn't matched there, so
  // registering these on the root app AFTER app.route('/api', api) works correctly.
  //
  // - Webhook: public endpoint, per-agent secret-token auth in the handler itself.
  // (A cron fire arrives however the edition delivers it: see `fireSchedule`.)
  if (workflowSubsystem) {
    registerWebhookRoute(app, {
      workflowSvc: workflowSubsystem.workflowSvc,
      triggerRouter: workflowSubsystem.triggerRouter,
      agentEntities: agentEntityService!,
      jobService: jobService!,
      rateLimit: makeWebhookRateLimiter(db),
    });
  }

  // Coder-engine turn routes: the stdio MCP shim a headless coder CLI spawns
  // reaches the assistant's tools through these loopback routes, authorized
  // by the per-turn token the TurnRegistry minted — see assistant-turn-tools.ts.
  if (routeDeps.turnRegistry) {
    registerInternalAssistantTurnRoute(app, routeDeps.turnRegistry);
    console.log('[assistant] internal turn routes registered');
  }

  // Live-chat bridge: workspace-member messages in a coding agent's live chat
  // drive the coder PTY (chat-message trigger) and mirror OUT to the edition's
  // live session, when it has them.
  if (eventBus && workflowSubsystem && jobService) {
    attachLiveChatBridge({
      eventBus,
      triggerRouter: workflowSubsystem.triggerRouter,
      workflowSvc: workflowSubsystem.workflowSvc,
      jobService,
      ...(deps.liveSessions ? { liveSessions: deps.liveSessions } : {}),
      resolveCanonicalTaskId: (todoId) => todoService?.getCanonicalTaskExecutionState(todoId)?.canonicalTaskId ?? null,
    });
    console.log('[live-chat-bridge] attached');
  }

  // The edition's own root routes (server-to-server, HMAC-signed), behind the privacy guard.
  deps.editionRoutes?.mountRoot?.(app, editionHttp);

  // =========================================================================
  // Claude Code Hooks (event-driven status updates from CC sessions)
  // =========================================================================
  // Claude Code hooks endpoint removed — job status is determined purely by
  // JobActivityMonitor polling terminal/chat output timestamps.

  // =========================================================================
  // Webhook Routes (for external messaging channels - no auth required)
  // =========================================================================
  const webhookRoutes = createWebhookRoutes(channelOrchestrator);
  app.route('/webhook', webhookRoutes);

  // =========================================================================
  // OpenAI-Compatible API (for Vapi voice integration)
  // =========================================================================
  const openAIAdapter = createOpenAIAdapter((agentId: string) => {
    return channelOrchestrator.getOpenClawUrl(agentId);
  }, resolveJobReadyTokenSecret({ gitCredentialSecret, serverToken: config.serverToken, staticToken: config.staticToken }));
  app.route('/openai', openAIAdapter);

  // What the edition answers when no route did (Community: its web app).
  deps.editionRoutes?.mountLast?.(app, editionHttp);

  // 404 handler
  app.notFound((c) => {
    return c.json({ success: false, error: 'Not found' }, 404);
  });

  // Error handler
  // HTTPException must be handled first — it carries its own status code.
  // Falling through to the generic 500 handler would mask 401/403/404 responses
  // from routes registered directly on the root app (e.g. cron-fire, webhooks).
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return err.getResponse();
    }
    console.error('HTTP error:', err);
    return c.json({ success: false, error: err.message }, 500);
  });

  return app;
}
