/**
 * Shared dependencies for HTTP route modules.
 *
 * Each route file exports a factory function that receives RouteDeps
 * and returns a Hono sub-app.
 */
import type { Config } from '../../config.js';
import type { AuthService } from '../../auth/index.js';
import type { AgentService } from '../../services/AgentService.js';
import type { ServerSettingsService } from '../../services/ServerSettingsService.js';
import type { ChatChannelService } from '../../services/ChatChannelService.js';
import type { ChannelService } from '../../services/ChannelService.js';
import type { RoleService } from '../../services/RoleService.js';
import type { OpenClawManager } from '../../services/OpenClawManager.js';
import type { LocalServersService } from '../../services/LocalServersService.js';
import type { DockerServersService } from '../../services/DockerServersService.js';
import type { ToolLoopRunner } from '../../services/ToolLoopRunner.js';
import type { DrizzleDb } from '../../db/index.js';
import type { TerminalSessionManager } from '../../services/TerminalSessionManager.js';
import type { ClaudeCodeSessionManager } from '../../services/ClaudeCodeSessionManager.js';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import type { ActivityMonitor } from '../../services/ActivityMonitor.js';
import type { ChannelOrchestrator } from '../../services/channels/ChannelOrchestrator.js';
import type { ProjectService } from '../../services/TankService.js';
import type { AgentEntityService } from '../../services/AgentEntityService.js';
import type { TodoService } from '../../services/CanonicalTaskExecutionStateService.js';
import type { JobService } from '../../services/JobService.js';
import type { WorktreeManager } from '../../services/WorktreeManager.js';
import type { PreviewManager } from '../../services/PreviewManager.js';
import type { ChannelTeardownService } from '../../services/ChannelTeardownService.js';
import type { JobLifecycleService } from '../../services/JobLifecycleService.js';
import type { TaskStore } from '../../edition/contracts.js';
import type { WorkspaceTaskReadService } from '../../services/WorkspaceTaskReadService.js';
import type { ProjectSandboxService } from '../../services/ProjectSandboxService.js';
import type { SandboxMigrationScanner } from '../../services/SandboxMigrationScanner.js';
import type { ProjectWorktreeRulesService } from '../../services/ProjectWorktreeRulesService.js';
import type { ProjectRepoService } from '../../services/repo/ProjectRepoService.js';
import type { AttachmentStore, GitHubCredentials } from '../../edition/contracts.js';
import type { MigrationRunnerService } from '../../services/MigrationRunnerService.js';
import type { WorkflowSubsystem } from '../../workflow/wireWorkflowSubsystem.js';
import type { OperatorService } from '../../operator/OperatorService.js';
import type { JobStatus, PermissionFlag } from '@runhq/server-protocol';
import type { UserUiPreferencesService } from '../../services/UserUiPreferencesService.js';
import type { FileLocationVisitsService } from '../../services/FileLocationVisitsService.js';
import type { FormDraftService } from '../../services/FormDraftService.js';
import * as fs from 'fs';
import * as path from 'path';

// Keep backwards compatibility with old AgentRunner type
type AgentRunner = ToolLoopRunner;

export interface RouteDeps {
  config: Config;
  /** Jobs only one member may see (services/privacy/JobPrivacy.ts). Absent: nothing is private. */
  jobPrivacy?: import('../../services/privacy/JobPrivacy.js').JobPrivacy;
  /** "Use my browser" jobs (remoteBrowser/RemoteBrowserService.ts). Absent: no job may use a browser. */
  browserJobs?: import('../../edition/jobBrowsers.js').BrowserJobs;
  db: DrizzleDb;
  channelService: ChannelService;
  agentService: AgentService;
  serverSettingsService: ServerSettingsService;
  chatChannelService: ChatChannelService;
  roleService: RoleService;
  /**
   * Per-user UI preferences (cross-device). Served by /me/ui-preferences and
   * read at job creation to snapshot the assigner's coder launch mode.
   */
  userUiPreferencesService: UserUiPreferencesService;
  /** Per-user recent Files locations, suggested by the Files path bar (/me/file-locations). */
  fileLocationVisitsService: FileLocationVisitsService;
  /** Per-user unsent New Job / New Task forms (/me/form-drafts). */
  formDraftService: FormDraftService;
  /**
   * What each agent chat is waiting for — triggers and schedules
   * (`/chat/channels/:id/automations`). Optional: a server without it answers
   * those routes 503 rather than pretending a chat has armed nothing.
   */
  chatAutomationService?: import('../../services/ChatAutomationService.js').ChatAutomationService;
  /**
   * Which agent chats are active — a turn running, or automations armed
   * (`GET /chat/activity`). Optional: without it that route answers 503.
   */
  chatActivity?: import('../../assistant/ChatActivityHub.js').ChatActivityHub;
  /**
   * Where the file routes may go (services/files/PathAuthority.ts). Absent: built from the route deps (the data dir,
   * HOME, the projects' folders, JobPrivacy's private jobs).
   */
  pathAuthority?: import('../../services/files/PathAuthority.js').PathAuthority;
  /** Filesystem reads/writes + the hardened cross-file text search. */
  fileService?: import('../../services/FileService.js').FileService;
  agentRunner?: AgentRunner;
  /**
   * What the server's own model calls run on (services/modelProvider): RunHQ
   * AI on a plan that has it, else the coder the owner signed in here. Also
   * the source of `InfoResponse.serverAi`. Absent: a server wired without AI.
   */
  serverModel?: import('../../services/modelProvider/ModelRouter.js').ModelRouter;
  terminalManager?: TerminalSessionManager;
  /** Backs the GUI "Claude Code" workspace tab (stream-json sessions). Present only when the CLAUDE_CODE_TAB flag is on. */
  claudeCodeManager?: ClaudeCodeSessionManager;
  /** The Codex backend of the same coder chat (one `codex app-server` per session). Present with the same flag. */
  codexChatManager?: import('../../services/codexSessions/CodexChatSessionManager.js').CodexChatSessionManager;
  /** The task↔thread store the PTY kickoff uses; a Codex chat opened on a job resumes the job's pinned thread from it. */
  codexSessions?: { resolve(taskId: string, cwd: string | undefined): string | null; pin(taskId: string, sessionId: string): boolean };
  /**
   * The one owner of a job's Codex chat session. A pane opening the job's
   * chat (`resumeJob`) goes through it, so it gets the session the job's
   * launch sends the ticket into — never a second one beside it.
   */
  jobCodexSessions?: Pick<import('../../services/codexSessions/JobCodexSessionService.js').JobCodexSessionService, 'open' | 'jobThread'>;
  /**
   * The one owner of a job's Claude chat process. A pane opening the job's
   * chat (`resumeJob`) goes through it, so it gets the job's own conversation
   * in the job's mode — the one the job's launch sends the ticket into.
   */
  jobClaudeSessions?: Pick<import('../../services/claudeSessions/JobClaudeSessionService.js').JobClaudeSessionService, 'open'>;
  /**
   * The sandbox a project/job's coder processes run in — the one its terminals
   * run in (bwrap, per-agent HOME). The coder chat spawns into it; see
   * coderChatPlacement.
   */
  coderSandbox?: Pick<import('../../services/coderSandbox.js').CoderSandbox, 'confinementFor'>;
  /**
   * What a job's shell gets (`RUNHQ_JOB_ID`, `RUNHQ_READY_TOKEN`, the owner's
   * commit identity) — every chat coder spawned for a job runs with it, through
   * its placement (coderChatPlacement).
   */
  jobEnv?: (jobId: string) => Record<string, string>;
  /** Signs the workspace in to Claude from the chat surface (drives `claude auth login`). */
  claudeLoginService?: import('../../services/claudeSessions/ClaudeLoginService.js').ClaudeLoginService;
  /** Signs the workspace in to Codex from the chat surface (drives `codex login --device-auth`). */
  codexLoginService?: import('../../services/codexSessions/CodexLoginService.js').CodexLoginService;
  /** The pool of Claude plan accounts the workspace's live sign-in rotates through. */
  claudeAccountPool?: import('../../services/claudeAccounts/ClaudeAccountPool.js').ClaudeAccountPool;
  /** RunHQ pool: coders on the Claude accounts RunHQ holds. Absent without a cloud (local dev). */
  runhqInference?: import('../../services/claudeAccounts/claudeGatewayKeys.js').ClaudePool;
  /** Dictation on the coders' own speech engines (Claude's, Codex's). */
  dictationService?: import('../../services/dictation/DictationService.js').DictationService;
  cloudDictation?: import('../../services/dictation/hostedDictation.js').HostedDictation;
  openclawManager?: OpenClawManager;
  localServersService?: LocalServersService;
  dockerServersService?: DockerServersService;
  eventBus?: ServerEventBus;
  activityMonitor?: ActivityMonitor;
  channelOrchestrator: ChannelOrchestrator;
  // Redesign services
  projectService?: ProjectService;
  agentEntityService?: AgentEntityService;
  todoService?: TodoService;
  taskReadService?: WorkspaceTaskReadService;
  canonicalTaskApi: TaskStore;
  jobService?: JobService;
  worktreeManager?: WorktreeManager;
  /** Cached + background-computed size/divergence of each worktree (the Git tab's worktree list). */
  worktreeMetricsService?: import('../../services/WorktreeMetricsService.js').WorktreeMetricsService;
  /** The disk survey and its reclaim actions (Server settings › Storage). */
  storageService?: import('../../services/StorageService.js').StorageService;
  /** Per-member commits on the projects' base branches (Reports › Members). */
  memberCommitActivityService?: import('../../services/MemberCommitActivityService.js').MemberCommitActivityService;
  /** Worktree removal by branch — the one path behind the Git tab's bulk delete and Storage's cleanup. */
  projectWorktreeRemoval?: import('../../services/ProjectWorktreeRemoval.js').ProjectWorktreeRemoval;
  previewManager?: PreviewManager;
  prPreviewService?: import('../../services/prPreview/PreviewSlotService.js').PreviewSlotService;
  /** Preview-slot watches ("notify me when free") + slot-event notifications. */
  previewNotificationService?: import('../../services/prPreview/PreviewNotificationService.js').PreviewNotificationService;
  /** The chat dock's per-user transcript (GET/DELETE /assistant/messages). */
  assistantStore?: import('../../assistant/AssistantStore.js').AssistantStore;
  /** What each room turn did, event by event (GET /assistant/turns/:turnId/trace). */
  turnTraceStore?: import('../../assistant/TurnTraceStore.js').TurnTraceStore;
  /**
   * Live assistant turns a coder CLI may reach back into through the stdio
   * MCP shim; registers the loopback `/api/internal/assistant-turns/*` routes.
   */
  turnRegistry?: import('../../assistant/mcp/TurnRegistry.js').TurnRegistry;
  /** The agents a chat can run on (`GET /assistant/agents`) and the check behind a chat's choice. */
  agentOptions?: import('../../assistant/AgentOptions.js').AgentOptions;
  /** AI preview-command-setup: propose→verify→revise loop (Task 4). Drives POST /tanks/:id/preview/ai-setup. */
  previewCommandSetup?: import('../../services/prPreview/PreviewCommandSetupService.js').PreviewCommandSetupService;
  /**
   * The two CLI kinds (Claude Code / Codex), each with its login state —
   * INDEPENDENT of agent entities (see `coderResolver.listKinds()`). One
   * answer for everything that offers or checks a coder by kind: the AI
   * preview-command-setup picker (GET /tanks/:id/preview/coder-kinds and its
   * POST handler's validation/auto-pick) and a job's coder switch
   * (POST /jobs/:id/coder), which refuses a coder that is not signed in.
   */
  coderKinds?: () => Array<{ kind: 'claude' | 'codex'; label: string; loggedIn: boolean }>;
  /** Per-project coder gateways: a coder its project sends to one runs without the CLI's sign-in. */
  coderGateways?: Pick<import('../../services/coderGateway/CoderGateways.js').CoderGateways, 'launchFor'>;
  /** New job's coder + model picker: what it offers, a request's pick checked, the last pick remembered (GET /coders/new-job). */
  newJobCoders?: import('../../services/coder/newJobCoders.js').NewJobCoders;
  /** Pushes `PreviewSetupProgress` to clients as the AI preview-setup loop advances (same server→client push pr-audit/pr-preview use). */
  pushPreviewSetupProgress?: (projectId: string, progress: import('@runhq/server-protocol').PreviewSetupProgress) => void;
  /** Boot diagnostics for the preview pipeline. */
  previewBootReporter?: import('../../services/preview/PreviewBootReporter.js').PreviewBootReporter;
  channelTeardownService?: ChannelTeardownService;
  jobLifecycleService?: JobLifecycleService;
  /** Guarded worktree removal, shared by the delete endpoint and End Session. */
  worktreeCleanup?: import('../../services/JobWorktreeCleanup.js').JobWorktreeCleanup;
  projectSecretsService?: import('../../services/secrets/ProjectSecretsService.js').ProjectSecretsService;
  /** Secret values the edition holds that a job can reach (EditionRuntime.sensitiveValues); scrubbed from its words. */
  heldSecrets?: () => string[];
  serverSecretsService?: import('../../services/secrets/ServerSecretsService.js').ServerSecretsService;
  projectRepoService?: ProjectRepoService;
  deployService?: import('../../services/DeployService.js').DeployService;
  /** Deploy after merging — absent where deploys are unavailable. */
  autoDeployService?: import('../../services/AutoDeployService.js').AutoDeployService;
  autoFixTestsService?: import('../../services/AutoFixTestsService.js').AutoFixTestsService;
  /** The audit trail of deploy environment changes: written on every save, read by Settings › Deploy and `runhq deploy`. */
  deployEnvironmentChangeLog?: import('../../services/deployEnvironments/DeployEnvironmentChangeLog.js').DeployEnvironmentChangeLog;
  /** Store a project's environments as the server's own writers do (assistant, job coder): sanitize, broadcast, log. */
  saveDeployEnvironments?: import('../../services/deployEnvironments/saveDeployEnvironments.js').SaveDeployEnvironments;
  /** Whether a person other than the caller (a job's starter) may manage deploy settings, and who may. */
  deployAccess?: import('../../services/deployEnvironments/deployAccess.js').DeployAccess;
  deployFixLoopService?: import('../../services/DeployFixLoopService.js').DeployFixLoopService;
  /** Where ticket attachment bytes are kept (edition/contracts.ts AttachmentStore). Absent: attachments cannot be stored. */
  attachmentStore?: AttachmentStore;
  /** GitHub access for linked repos (cloud: RunHQ's GitHub App; Community: a PAT or the gh CLI). */
  github?: GitHubCredentials;
  prAuditService?: import('../../services/github/PrAuditService.js').PrAuditService;
  prMergeRegistry?: import('../../services/github/PrMergeRegistry.js').PrMergeRegistry;
  /** "Merge when ready": its word on a branch, and Try again. */
  autoMergeService?: import('../../services/github/AutoMergeService.js').AutoMergeService;
  /** Latest per-project base-branch reconcile outcome (see BaseBranchSyncRegistry). */
  baseBranchSyncRegistry?: import('../../services/repo/BaseBranchSyncRegistry.js').BaseBranchSyncRegistry;
  /** Re-measures a standing base-sync failure against the checkout (see BaseSyncRecheck). */
  baseSyncRecheck?: import('../../services/repo/BaseSyncRecheck.js').BaseSyncRecheck;
  /** Magic-wand auto-setup analyzer for Preview & Deploy settings. */
  projectSetupService?: import('../../services/ProjectSetupService.js').ProjectSetupService;
  /** Per-container secret for the in-container git credential helper (loopback auth). */
  gitCredentialSecret?: string;
  /** Same authoritative status path used by the agent-facing job_status tool. */
  onSetJobStatus?: (jobId: string, status: JobStatus, summary: string) => void;
  projectSandboxService?: ProjectSandboxService;
  /** Probed to tell the UI whether this HOST can actually confine (see GET /tanks/:id/sandbox). */
  sandboxSpawnService?: import('../../services/SandboxSpawnService.js').SandboxSpawnService;
  sandboxMigrationScanner?: SandboxMigrationScanner;
  projectWorktreeRulesService?: ProjectWorktreeRulesService;
  migrationRunner?: MigrationRunnerService;
  /** Workflow subsystem — only present when WORKFLOWS_V1 flag is on. */
  workflowSubsystem?: WorkflowSubsystem | null;
  /** CPU-aware admission control for job starts. When absent, jobs start immediately (legacy behavior). */
  jobAdmissionController?: import('../../services/JobAdmissionController.js').JobAdmissionController;
  /**
   * Typed destructive-op approval store. Backs
   * POST /api/workflow-approvals/:token, which records an explicit
   * approve/reject decision for a destructive modify_workflow batch that
   * is blocked server-side.
   */
  approvalStore?: import('../../workflow/destructiveOpApproval.js').PendingApprovalStore;
  /**
   * Operator service — owns turn lifecycle for chat messages on workflow
   * channels (M5+). Routes that dispatch user prompts must check whether
   * the channel has a bound workflow and, if so, route through this
   * service instead of the legacy `agentRunner`.
   */
  operatorService?: OperatorService;
  /**
   * Unified conversational loop for agent entities. The chat-to-idle path of
   * POST /agents/:id/queue-message hands the user message to this service on
   * the user's channel; it decides design-vs-run and, via the injected
   * `runCloser`, can create + fire the job (service-side "run it").
   */
  agentConversationService?: import('../../services/AgentConversationService.js').AgentConversationService;
  /**
   * The edition's live sessions (cloud: the widget's): where a job's live chat
   * is mirrored for readers outside the team. Absent: nowhere.
   */
  liveSessions?: import('../../services/liveChatBridge.js').LiveSessions;
  /**
   * Lightweight model-call seam (Haiku via the API proxy). Same dependency
   * `StallAssessor` receives as `callHaiku`
   * (`(system,user,maxTokens)=>Promise<string|null>`). Threaded here so the
   * super-admin /tests harness can use the SAME boundary for its AI outcome
   * judge — no second LLM client. Optional: omitted on no-Anthropic boots
   * (the judge then returns an `error` verdict, never a fabricated pass).
   */
  callModel?: import('./harness/evaluateOutcome.js').CallModel;
}

export type Variables = {
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  isOwner: boolean;
};

// Permission check helpers — return error string or null (null = allowed)
type HonoCtx = { get(key: 'userId'): string | null; get(key: 'isOwner'): boolean };

export function createPermissionHelpers(config: Config, roleService: RoleService) {
  /** `stopping`: the route only stops what runs there (RoleService.hasPermissionToStop: open on a teammate's browser job). */
  function requireChannelPermission(c: HonoCtx, channelId: string, permission: PermissionFlag, opts: { stopping?: boolean } = {}): string | null {
    if (config.authMode === 'none') return null;
    const userId = c.get('userId');
    const isOwner = c.get('isOwner');
    if (!userId) return 'Permission denied';
    const allowed = opts.stopping
      ? roleService.hasPermissionToStop(config.serverId, userId, channelId, permission, isOwner)
      : roleService.hasPermission(config.serverId, userId, channelId, permission, isOwner);
    return allowed ? null : 'Permission denied';
  }

  /** `stopping`: as for {@link requireChannelPermission}. */
  function requireAgentPermission(c: HonoCtx, agentId: string, permission: PermissionFlag, categoryId?: string | null, opts: { stopping?: boolean } = {}): string | null {
    if (config.authMode === 'none') return null;
    const userId = c.get('userId');
    const isOwner = c.get('isOwner');
    if (!userId) return 'Permission denied';
    const allowed = opts.stopping
      ? roleService.hasAgentPermissionToStop(config.serverId, userId, agentId, permission, isOwner, categoryId)
      : roleService.hasAgentPermission(config.serverId, userId, agentId, permission, isOwner, categoryId);
    return allowed ? null : 'Permission denied';
  }

  /**
   * A permission on ONE job: what the server-wide check grants, and, on the job's own channel, what the job gives —
   * all of it to its own people (owner, starter), whatever their roles (RoleService.withJobGrants). For every route
   * that acts on a job someone may own: a member's own job is theirs to resume, unarchive or run.
   */
  function requireJobPermission(
    c: HonoCtx,
    job: { channelId?: string | null } | null | undefined,
    permission: PermissionFlag,
    /** Ending its session (the safe direction): another member's browser job does not take the right away. */
    opts: { stopping?: boolean } = {},
  ): string | null {
    if (config.authMode === 'none') return null;
    const userId = c.get('userId');
    if (!userId) return 'Permission denied';
    if (!job?.channelId) return requireServerPermission(c, permission);
    const isOwner = c.get('isOwner');
    if (opts.stopping) {
      return roleService.hasAgentPermissionToStop(config.serverId, userId, job.channelId, permission, isOwner) ? null : 'Permission denied';
    }
    const perms = roleService.resolveAgentPermissions(config.serverId, userId, job.channelId, undefined, isOwner);
    return perms[permission] === true || perms.administrator === true ? null : 'Permission denied';
  }

  function requireServerPermission(c: HonoCtx, permission: PermissionFlag): string | null {
    if (config.authMode === 'none') return null;
    const userId = c.get('userId');
    const isOwner = c.get('isOwner');
    if (!userId) return 'Permission denied';
    const perms = roleService.resolveAgentPermissions(config.serverId, userId, '', undefined, isOwner);
    if (perms[permission] === true || perms.administrator === true) return null;
    return 'Permission denied';
  }

  /**
   * Privacy alone (services/privacy/JobPrivacy.ts), for a route whose role check is server-wide (`manage_channel`…) and
   * so never reaches the private-job rule RoleService applies per channel: 'act' needs the id to be no other member's
   * private job; 'read' also allows one its member shared. Applies in every auth mode: a private job is its member's
   * whatever else is allowed.
   */
  function requirePrivacy(c: HonoCtx, id: string | null | undefined, need: 'read' | 'act'): string | null {
    const access = roleService.privateAccessOf(id, c.get('userId'));
    if (access === 'all' || (need === 'read' && access === 'read')) return null;
    return need === 'read' ? 'This job uses a teammate’s own browser, so only they can see it.' : 'Only the member this job belongs to can act on it.';
  }

  return { requireChannelPermission, requireAgentPermission, requireServerPermission, requireJobPermission, requirePrivacy };
}

/** The refusal every privacy check answers with (403, `job_private`: the client says whose job it is). */
export function jobPrivateResponse(c: { json(body: unknown, status: 403): Response }, error: string): Response {
  return c.json({ success: false, error, code: 'job_private' }, 403);
}

/**
 * Resolve sender identity from auth context + request body.
 * Used by agent start/resume/queue-message and channel message endpoints.
 */
export function resolveSenderInfo(
  c: { get: (key: 'userId' | 'userName' | 'userEmail') => string | null },
  body: Record<string, unknown> | undefined
): { senderId: string; senderName: string; senderEmail?: string } | undefined {
  const authUserId = c.get('userId') as string | null;
  const authUserName = c.get('userName') as string | null;
  const authUserEmail = c.get('userEmail') as string | null;

  const readString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

  const clientSenderId = readString(body?.senderId);
  const clientSenderName = readString(body?.senderName);
  const clientSenderEmail = readString(body?.senderEmail);

  const shouldUseClientSenderId = !authUserId || authUserId === 'anonymous';
  const senderId = shouldUseClientSenderId ? (clientSenderId || authUserId || undefined) : authUserId;
  if (!senderId) return undefined;

  const senderEmail = authUserEmail || clientSenderEmail;
  const senderName = authUserName || clientSenderName || senderEmail || 'User';
  return { senderId, senderName, ...(senderEmail ? { senderEmail } : {}) };
}

/**
 * Resolve agent from ID, with backward-compatible channel lookup.
 */
export function createAgentResolver(agentService: RouteDeps['agentService'], channelService: RouteDeps['channelService']) {
  return (agentId: string) => {
    const existing = agentService.get(agentId);
    if (existing) return existing;

    const channel = channelService.get(agentId);
    if (!channel || (!channel.enabledFeatures.includes('agent') && !channel.enabledFeatures.includes('terminal'))) {
      return null;
    }

    return agentService.ensureAgentFromChannel(channel);
  };
}

/**
 * Save a base64-encoded image to an agent's uploads/ directory.
 */
export function saveImageForAgent(config: Config, agentId: string, base64Data: string): string {
  console.log(`[HTTP] saveImageForAgent called for agent ${agentId}, base64 length: ${base64Data?.length || 0}`);
  const agentPath = path.resolve(config.dataDir, 'sessions', agentId);
  const uploadsDir = path.join(agentPath, 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  const filename = `pasted-image-${Date.now()}.png`;
  const relativePath = `uploads/${filename}`;
  const targetPath = path.join(uploadsDir, filename);
  const rawBase64 = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
  fs.writeFileSync(targetPath, Buffer.from(rawBase64, 'base64'));
  console.log(`[HTTP] Image saved to ${targetPath}, relative: ${relativePath}`);
  return relativePath;
}
