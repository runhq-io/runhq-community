/**
 * RunHQ Server - Core server implementation
 *
 * This module exports the startServer() function for programmatic use.
 * Can be imported by Electron app or run standalone via CLI.
 */

import type { IncomingMessage, Server, ServerResponse } from 'http';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream as WebReadableStream } from 'stream/web';
import { execSync } from 'child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getProjectBaseDir, setProjectBaseDir } from './config/paths.js';
import { createPathAuthority } from './services/files/PathAuthority.js';
import { DepartedMemberSessions, persistedMemberIds } from './auth/departedMembers.js';
import { initDb, getDb, closeDb, type DrizzleDb } from './db/index.js';
import { NetworkSessionRegistry } from './auth/networkSessions.js';
import { NetworkGatedServer, NetworkGatedTlsServer } from './auth/gatedServer.js';
import { unauthenticatedLocalRefusal } from './auth/localOnlyGuard.js';
import { listenWithTakenPortPolicy } from './edition/takenPort.js';
import { credentialRequestOf } from './auth/index.js';
import { configureCloudAttestation } from './services/cloudAttestation.js';
import { createHttpServer } from './http/server.js';
import {
  handlePreviewRequest as handleNewPreviewRequest,
  handlePathBasedPreview as handleNewPathBasedPreview,
  handlePreviewUpgrade as handleNewPreviewUpgrade,
  handlePathBasedPreviewUpgrade as handleNewPathBasedPreviewUpgrade,
  fetchPreviewWidgetConfig,
  buildWidgetBootstrapScript,
  parseCookies,
  getPreviewTokenCookie,
  proxyRequest,
  proxyWebSocketUpgrade,
  isPreviewPortAuthorized,
  parsePreviewSubdomain,
  type PreviewProxyDeps,
} from './http/preview-proxy.js';
import { buildPreviewOccupancyScript, buildPreviewGonePage, createPreviewOccupancyApi } from './http/previewOccupancy.js';
import { resolveProjectIdForPortWithService, isPortPublicWithService } from './services/PreviewProjectResolver.js';
import { PublicPortAccess } from './services/preview/PublicPortAccess.js';
import { startPreviewServices } from './services/previewServices.js';
import {
  handleSwRequest,
  buildSetupScript,
  type SwConfig,
} from './http/preview-sw.js';
import { rewriteOwnLoopbackPreviewHost } from './http/control-host.js';
import { getPreviewHostExtraSuffix, getPreviewCookieScope, loopbackPreviewOriginOf } from './http/preview-host.js';
import { verifyPreviewToken } from './services/prPreview/previewToken.js';
import {
  verifyPreviewSessionToken,
  signPreviewSessionToken,
  previewCredential,
  type PreviewSessionClaims,
} from './services/preview/previewSessionToken.js';
import { PreviewCommandSetupService } from './services/prPreview/PreviewCommandSetupService.js';
import { reclaimOrphanedVerifyWorktrees } from './services/prPreview/reclaimVerifyWorktrees.js';
import { deriveSharedKey } from './workflow/security/hmac.js';
import { createPreviewInternalRouter } from './http/routes/preview-internal.js';
import { ChannelStartTracker } from './services/ChannelStartTracker.js';
import { createWsServer, type WsServer } from './ws/server.js';
import { ChatMentionNotifier } from './services/ChatMentionNotifier.js';
import { ClaudeApiService } from './services/ClaudeApiService.js';
import { AssistantService, MAX_TOOL_ROUNDS, modelCallToken } from './assistant/AssistantService.js';
import { ChatActivityHub } from './assistant/ChatActivityHub.js';
import { ApiEngine } from './assistant/engines/ApiEngine.js';
import { ClaudeSessionEngine } from './assistant/engines/ClaudeSessionEngine.js';
import { CodexExecEngine } from './assistant/engines/CodexExecEngine.js';
import { TurnRegistry } from './assistant/mcp/TurnRegistry.js';
import { AgentOptions } from './assistant/AgentOptions.js';
import { coderKindFor, isCoderLoggedIn, isCoderTemplate, makeCoderResolver } from './services/coderResolver.js';
import { CodexChatSessionManager, codexAuthFilePresent, type CodexUsageLimitedNotice } from './services/codexSessions/CodexChatSessionManager.js';
import { codexHomeDir, readCodexModelCatalog } from './services/codexSessions/codexModelCatalog.js';
import { CodexPoolCatalog, parseCodexVersion } from './services/codexSessions/codexPoolCatalog.js';
import { readCodexGateway } from './services/codexSessions/codexGateway.js';
import { execFile as execFileCb } from 'node:child_process';
import { jobCoderTerminal } from './workflow/coderTerminal.js';
import { PreviewBootReporter } from './services/preview/PreviewBootReporter.js';
import { AssistantStore } from './assistant/AssistantStore.js';
import { TurnTraceStore, TRACE_RETENTION_MS } from './assistant/TurnTraceStore.js';
import { resolveUploadImage } from './assistant/chatUploads.js';
import { AssistantToolRegistry, type AssistantWorkspaceReads } from './assistant/AssistantToolRegistry.js';
import { buildProjectBrief } from './assistant/brief.js';
import { buildModules, renderModuleDescriptions, type ModuleDeps } from './assistant/modules/index.js';
import { buildChatCapabilities, CHATS_GROUP } from './assistant/capabilities/chats.js';
import { renderGroupDescriptions } from './assistant/capabilities/groups.js';
import { parseGlobList, searchProjectFolder } from './http/routes/agent-files.js';
import { ClientToolBridge } from './assistant/ClientToolBridge.js';
import { AgentService } from './services/AgentService.js';
import { ServerSettingsService } from './services/ServerSettingsService.js';
import { CpuMonitorService } from './services/CpuMonitorService.js';
import { MemoryMonitorService } from './services/MemoryMonitorService.js';
import { JobAdmissionController } from './services/JobAdmissionController.js';
import { KICKOFF_RESUME_KIND, makeKickoffResumer } from './services/resumeKickoffStart.js';
import { ToolLoopRunner } from './services/ToolLoopRunner.js';
import { TerminalService } from './services/TerminalService.js';
import { TerminalSessionManager } from './services/TerminalSessionManager.js';
import { ClaudeCodeSessionManager, type ClaudeUsageLimitedNotice } from './services/ClaudeCodeSessionManager.js';
import { SqliteConversationModeLedger } from './services/claudeSessions/conversationModes.js';
import { SqliteConversationSettingsLedger } from './services/claudeSessions/conversationSettings.js';
import { SqliteConversationBranchLedger } from './services/claudeSessions/conversationBranches.js';
import { isJobCoderConversation, jobClaudeSessionId, jobCoderChatSession } from './services/claudeSessions/jobSession.js';
import { checkClaudeCliVersion, describeVersionDrift } from './services/claudeSessions/claudeCliContract.js';
import { ClaudeCliUpdater, probeClaudeModels } from './services/claudeSessions/claudeCliUpdater.js';
import { ClaudeLoginService } from './services/claudeSessions/ClaudeLoginService.js';
import { CodexLoginService, type CodexLoginPhase } from './services/codexSessions/CodexLoginService.js';
import { DictationService } from './services/dictation/DictationService.js';
import { UserUiPreferencesService } from './services/UserUiPreferencesService.js';
import { ClaudeModelList, NewJobCoders } from './services/coder/newJobCoders.js';
import { ClaudeVoiceCredentials, CodexVoiceCredentials, codexAppServerAuthReader } from './services/dictation/coderVoiceCredentials.js';
import { attachDictationSocket } from './ws/dictationSocket.js';
import { mayDictateWithCoders } from './services/dictation/access.js';
import { MemberCommitActivityService } from './services/MemberCommitActivityService.js';
import { SandboxSpawnService, SandboxUnavailableError } from './services/SandboxSpawnService.js';
import { CoderSandbox } from './services/coderSandbox.js';
import { claudeProjectRoots, codexSessionRoots, startCoderCredentialSync } from './services/coderHome.js';
import { ClaudeAccountPool } from './services/claudeAccounts/ClaudeAccountPool.js';
import { ClaudeAccountVault } from './services/claudeAccounts/ClaudeAccountVault.js';
import type { PoolProvider } from './services/claudeAccounts/claudeGatewayKeys.js';
import { createAnthropicAccountApi } from './services/claudeAccounts/anthropicAccountApi.js';
import { liveClaudeLocation, type ClaudeConfigLocation } from './services/claudeAccounts/claudeConfig.js';
import { ClaudeConversationStore } from './services/claudeSessions/claudeConversationStore.js';
import { projectsRoot } from './services/claudeSessions/transcriptPaths.js';
import { accountHome, defaultRolloutRoot } from './workflow/codexSession.js';
import { SandboxedFileOps } from './services/SandboxedFileOps.js';
import { resolveRuntimeToolBinds } from './services/runtimeToolBinds.js';
import { ProjectSandboxService } from './services/ProjectSandboxService.js';
import { SandboxMigrationScanner } from './services/SandboxMigrationScanner.js';
import { ProjectWorktreeRulesService } from './services/ProjectWorktreeRulesService.js';
import { TabLayoutService } from './services/TabLayoutService.js';
import { WorktreeMetricsService } from './services/WorktreeMetricsService.js';
import { WorktreeAccessGuard } from './services/WorktreeAccessGuard.js';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import { FileService } from './services/FileService.js';
import { SSHService } from './services/SSHService.js';
import { OpenClawManager } from './services/OpenClawManager.js';
import { LocalServersService } from './services/LocalServersService.js';
import { DockerServersService } from './services/DockerServersService.js';
import { ChatChannelService } from './services/ChatChannelService.js';
import { ChannelService } from './services/ChannelService.js';
import { BroadcastingChannelService } from './services/BroadcastingChannelService.js';
import { RoleService } from './services/RoleService.js';
import { AgentSummaryService } from './services/AgentSummaryService.js';
import { GroupChatService } from './services/GroupChatService.js';
import { ActivityMonitor } from './services/ActivityMonitor.js';
import { JobActivityMonitor, type CoderChatActivity } from './services/JobActivityMonitor.js';
import { createJobCoderMidTurn } from './services/jobCoderTurn.js';
import { terminalClaudeOpenAgents } from './services/claudeSessions/transcriptBackgroundAgents.js';
import { assessStall } from './services/StallAssessor.js';
import { postAgentChatStatusLine } from './services/agentChatStatusLine.js';
import { MonitoringService } from './services/MonitoringService.js';
import { LogService } from './services/LogService.js';
import { EnvSecretsStore } from './services/secrets/EnvSecretsStore.js';
import { ProjectRepoService } from './services/repo/ProjectRepoService.js';
import { reconcileAllLinkedBases } from './http/routes/baseBranchReconcile.js';
import { BaseBranchSyncRegistry } from './services/repo/BaseBranchSyncRegistry.js';
import { BaseSyncRecheck } from './services/repo/BaseSyncRecheck.js';
import { DeployCheckoutGuard } from './services/repo/DeployCheckoutGuard.js';
import { DeferredBaseSyncs } from './services/repo/DeferredBaseSyncs.js';
import { DeployService } from './services/DeployService.js';
import { AutoDeployService } from './services/AutoDeployService.js';
import { AutoFixTestsService } from './services/AutoFixTestsService.js';
import { DeployFixLoopService } from './services/DeployFixLoopService.js';
import { DeployAuditFixService } from './services/DeployAuditFixService.js';
import { driveJobMessage } from './services/coder/driveJobMessage.js';
import { fileWorkspaceTask } from './services/coder/fileWorkspaceTask.js';
import { startCoderJob } from './services/coder/startCoderJob.js';
import { resolveDefaultJobAgent } from './services/defaultJobAgent.js';
import { ensureBuiltInAgents } from './services/builtInAgents.js';
import { DeployAuditRunner } from './services/deployAudits/DeployAuditRunner.js';
import { DeployAuditJobs } from './services/deployAudits/DeployAuditJobs.js';
import { DeployAuditJobReaper } from './services/deployAudits/DeployAuditJobReaper.js';
import { DeployAuditSkillStore } from './services/deployAudits/DeployAuditSkillStore.js';
import { linkRepoRef } from './services/github/repoRef.js';
import { PrAuditService } from './services/github/PrAuditService.js';
import { PrMergeRegistry } from './services/github/PrMergeRegistry.js';
import type { AuditEngine } from './services/github/auditEngine.js';
import { ApiAuditEngine } from './services/github/ApiAuditEngine.js';
import { CliAuditEngine } from './services/github/CliAuditEngine.js';
import { runConfinedCoder } from './services/confinedCoderRun.js';
import { repairedHome } from './services/headlessCoder.js';
import { resolveAutoAuditEngine, resolveDefaultAuditEngine, resolveDefaultCliAuditModel } from './services/github/auditDefaults.js';
import { auditRunsConfined } from './services/github/auditConfinement.js';
import { AutoGithubFollowupService } from './services/github/AutoGithubFollowupService.js';
import { AutoMergeService } from './services/github/AutoMergeService.js';
import { createFollowupActivityRecorder } from './services/github/followupActivityRecorder.js';
import { ProjectSetupService } from './services/ProjectSetupService.js';
import { TestResultParser } from './services/TestResultParser.js';
import { DeployFailureSummarizer } from './services/DeployFailureSummarizer.js';
import { ensureCredentialSecret } from './services/github/localCredentialSecret.js';
import { createJobReadyEnv, reportMissingJobReadySecret, resolveJobReadyTokenSecret } from './services/jobReadyToken.js';
import { callSourceEnv, coderUsageAttributionEnv } from './services/coderUsageAttribution.js';
import { IsolationPolicy } from './services/principals/IsolationPolicy.js';
import { PrincipalAccounts } from './services/principals/PrincipalAccounts.js';
import { PrincipalSockets } from './services/principals/PrincipalSockets.js';
import { jobPrincipal } from './services/principals/Principal.js';
import { BootTaint, taintDirOf } from './services/principals/bootTaint.js';
import { strictCoderWorktreeSlug } from './workflow/jobWorktree.js';
import { setUnisolatedRecorder } from './services/principals/isolationRegistry.js';
import { JobPrivacy } from './services/privacy/JobPrivacy.js';
import { keepPrivateAgentsOutOfRooms } from './services/privacy/privateAgents.js';
import { RepoPrivacy } from './services/repo/RepoPrivacy.js';
import { ProcessPrivacy } from './services/processes/ProcessPrivacy.js';
import { privateJobAmong, setBeOutboundPrivacy } from './services/beOutboundPrivacy.js';
import { PreviewPortPrivacy } from './services/preview/PreviewPortPrivacy.js';
import { JOB_NOTE_ENV } from './services/coder/jobNote.js';
import { DeployEnvironmentChangeLog } from './services/deployEnvironments/DeployEnvironmentChangeLog.js';
import { createSaveDeployEnvironments } from './services/deployEnvironments/saveDeployEnvironments.js';
import { createDeployAccess } from './services/deployEnvironments/deployAccess.js';
import { createWorkspaceOwnerCheck } from './auth/workspaceOwner.js';
import { deployEnvironmentsInstructionsText, joinJobNotes } from './services/deployEnvironments/instructions.js';

/** How often the member directory is read again (members who left lose their remote browsers). */
const MEMBER_DIRECTORY_REFRESH_MS = 60_000;
import { createCoderJobEnv } from './services/coderJobEnv.js';
import { JobCreator } from './services/JobCreator.js';
import { JobNeedsYouNotifier } from './services/JobNeedsYouNotifier.js';
import { AutoCloseDeployedJobsService } from './services/AutoCloseDeployedJobsService.js';
import { MCPClientManager } from './services/MCPClientManager.js';
import { ChannelTeardownService } from './services/ChannelTeardownService.js';
import { JobLifecycleService } from './services/JobLifecycleService.js';
import { JobWorktreeCleanup } from './services/JobWorktreeCleanup.js';
import { ProjectWorktreeRemoval } from './services/ProjectWorktreeRemoval.js';
import { StorageService } from './services/StorageService.js';
import { WorkspaceTaskReadService } from './services/WorkspaceTaskReadService.js';
import { backfillUntrustedJobs } from './services/backfillUntrustedJobs.js';
import { classifyLegacyJobForRestore } from './services/classifyLegacyJobForRestore.js';
import { mapWithConcurrency } from './utils/mapWithConcurrency.js';
import type { PrOpenResult } from './edition/contracts.js';
import type { ServerEdition } from './edition/serverEdition.js';
import type { EditionJobBrowsers } from './edition/jobBrowsers.js';
import { composeEditionRoutes } from './edition/httpRoutes.js';
import { resolveMonitorAuthToken } from './services/monitorAuth.js';
import { ModelRouter } from './services/modelProvider/ModelRouter.js';
import { EdgeAccess } from './services/preview/EdgeAccess.js';
import { ConfiguredModels } from './services/modelProvider/byo/ConfiguredModels.js';
import { ModelProviderConfigStore } from './services/modelProvider/byo/ModelProviderConfigStore.js';
import { AiKeyVault } from './services/modelProvider/byo/AiKeyVault.js';
import { CoderGateways, coderGatewayJobHooks } from './services/coderGateway/CoderGateways.js';
import { createAgentSafety, type SafetyProject } from './services/agentSafety/createAgentSafety.js';
import { createSandboxParamsResolver } from './services/sandbox/sandboxParamsResolver.js';
import { createSecretsServices } from './services/secrets/createSecretsServices.js';
import { createCronFireHandler, type CronFireHandler } from './workflow/cronFire.js';
import { CoderModelProvider, coderModelWorkDir } from './services/modelProvider/CoderModelProvider.js';
import { ServerEventBus } from './events/ServerEventBus.js';
import { wireWorkflowSubsystem } from './workflow/wireWorkflowSubsystem.js';
import { ChatAutomationService } from './services/ChatAutomationService.js';
import { ChatAutomationRunner } from './services/ChatAutomationRunner.js';
import { ChatTriggerWatcher } from './services/ChatTriggerWatcher.js';
import { findOrCreateScheduledTasksChat } from './services/scheduledTasksChat.js';
import { chatCronSchedules, groupByChannel } from './services/chatScheduleMirror.js';
import { migrateScheduledTodosToChatAutomations } from './db/migrateScheduledTodos.js';
import { UnattendedActionExecutor } from './assistant/UnattendedActionExecutor.js';
import { buildUnattendedActionDeps } from './assistant/wireUnattendedActions.js';
import { makeFireChatAutomation } from './services/chatAutomationFire.js';
import { OperatorAgentService } from './operator/OperatorAgentService.js';
import { OperatorPhaseMachine } from './operator/OperatorPhaseMachine.js';
import { OperatorContextBuilder } from './operator/OperatorContextBuilder.js';
import { OperatorToolRegistry } from './operator/OperatorToolRegistry.js';
import { OperatorService } from './operator/OperatorService.js';
import { createOperatorMetrics } from './operator/metrics.js';
import { READ_ONLY_TOOLS, GRAPH_MUTATION_TOOLS, COOPERATION_TOOLS } from './operator/tools/index.js';
import { ActiveGoalService } from './operator/ActiveGoalService.js';
import type { OperatorServices } from './operator/tools/ToolDefinition.js';
import { getAnthropicClient } from './operator/anthropicClient.js';
import { OperatorApprovalService } from './operator/approvalService.js';
import {
  runApprovalSweep,
  runQuestionSweep,
  APPROVAL_SWEEP_INTERVAL_MS,
} from './operator/approvalSweep.js';
import { OperatorQuestionService } from './operator/OperatorQuestionService.js';
import { OperatorPlanService } from './operator/OperatorPlanService.js';
import { OperatorMemoryService } from './operator/OperatorMemoryService.js';
import { createOperatorMemorySummarizer } from './operator/OperatorMemorySummarizer.js';
import type { OperatorTurnAccessor } from './operator/tools/ToolDefinition.js';
import { operatorTurns } from './db/schema.js';
import { eq as drizzleEq } from 'drizzle-orm';
import { WorkflowPatchService } from './workflow/patchService.js';
import { WorkflowAuditLogService } from './workflow/auditLog.js';
import { ids as idsModule } from '@runhq/server-shared';
import type { ClaudeCallContext } from '@runhq/server-runtime';
import type { ServerMessage, Modality, JobStatus, TodoStatus, AuditEngineKind, PrAudit, ResumedRoundWork, ClaudeUsageWindow, ClaudeAccountSwitchReason, Job, JobBrowserStep } from '@runhq/server-protocol';
import { activeDeployFixLoopOfTask, assistantSurfaceProjectId, deployEnvironmentBranch, promotesTasks, testFixEnvironmentOf, todoStatusRank } from '@runhq/server-protocol';
import { assertLocalModeListenSafety, type AuthMode, type Config, type LocalAuthConfig } from './config.js';
import { AgentConversationService } from './services/AgentConversationService.js';
import { editorChatMessageToConversation } from './services/editorChatConversation.js';
import { syncTicketToResumedRound, type ResumeTrigger } from './services/resumedRoundTicketSync.js';
import { followJobBranch, type FollowJobBranchJob } from './services/jobBranchFollow.js';
import { toActivityLogEntry } from './services/activityLogEntry.js';
import { installRunhqCli } from './services/runhqCli.js';
import { wireTicketWorkStart } from './services/ticketWorkStart.js';
import { wireDeployedAnchorSync } from './services/deployedAnchorSync.js';
import { wireActiveTaskJobRestore, reconcileActiveTaskJobs, type ActiveTaskJobRestoreDeps } from './services/activeTaskJobRestore.js';

/** How long the boot terminal restore waits for the member directory (commit authors). */
const IDENTITY_BOOT_WAIT_MS = 5_000;

// ============================================================================
// Types
// ============================================================================

export interface ServerConfig {
  // Required
  serverId: string;

  // Server
  port?: number;
  host?: string;

  // Identity
  serverName?: string;

  // Authentication
  authMode?: AuthMode;
  /** `AUTH_MODE=local` (RunHQ Community): how the server is reached and served. */
  local?: LocalAuthConfig;
  staticToken?: string;
  serverToken?: string;
  cloudApiUrl?: string;
  serverSessionPublicKey?: string;

  // API Service (for Claude inference)
  apiUrl?: string;

  // Direct Anthropic API key (fallback when apiUrl/cloudApiUrl unavailable)
  anthropicApiKey?: string;

  // Public URL (for external services to reach back, e.g. Vapi)
  publicUrl?: string;

  // Preview subdomain routing: the domain whose subdomains serve this server's previews (PREVIEW_DOMAIN)
  previewDomain?: string;

  // URL of the user-facing RunHQ app (used by preview proxy for gateway redirects)
  clientUrl?: string;

  // Optional widget.js URL override for preview pages; see config.ts.
  previewWidgetJsUrl?: string;

  // Storage
  databasePath?: string;
  dataDir?: string;
  /** config.projectBaseDir: where new projects' folders go (config/paths.ts). */
  projectBaseDir?: string;

  // Misc
  version?: string;
  /** Release name the build was made as (vX.Y.Z); see Config.release. */
  release?: string | null;

  /** The team browser, withdrawn for now: absent, `RUNHQ_TEAM_BROWSER_ENABLED=true` decides. */
  teamBrowser?: boolean;
}

export interface RunHQServer {
  httpServer: Server;
  wsServer: WsServer;
  db: DrizzleDb;
  config: Config;
  close: (signal?: string) => Promise<void>;
  /** The environment a job's shells get (its tokens, its browser note): what its `runhq` runs with. */
  jobShellEnv: (jobId: string) => Record<string, string>;
}

// ============================================================================
// Server Factory
// ============================================================================

/**
 * Boot the workspace server as `edition` composes it (edition/serverEdition.ts):
 * the cloud entry point (index.ts) passes the cloud edition, the Community
 * entry point (main.community.ts) the Community one.
 */
export async function startServer(inputConfig: ServerConfig, edition: ServerEdition): Promise<RunHQServer> {
  // Every periodic timer this server starts for itself; close() clears them
  // before it closes the DB they read. One left running fires on a closed DB
  // ("The database connection is not open") in whatever runs in the process
  // next: in tests, the next file in the same vitest worker.
  const serverTimers: Array<ReturnType<typeof setInterval>> = [];
  const every = (fn: () => void, ms: number): ReturnType<typeof setInterval> => {
    const timer = setInterval(fn, ms);
    serverTimers.push(timer);
    return timer;
  };

  // Build full config with defaults
  const config: Config = {
    port: inputConfig.port ?? 3001,
    host: inputConfig.host ?? 'localhost',
    serverId: inputConfig.serverId ?? `ws_${Date.now()}`,
    serverName: inputConfig.serverName ?? null,
    authMode: inputConfig.authMode ?? 'none',
    ...(inputConfig.local ? { local: inputConfig.local } : {}),
    staticToken: inputConfig.staticToken ?? null,
    serverToken: inputConfig.serverToken ?? null,
    cloudApiUrl: inputConfig.cloudApiUrl ?? null,
    serverSessionPublicKey: inputConfig.serverSessionPublicKey ?? null,
    databasePath: inputConfig.databasePath ?? ':memory:',
    dataDir: inputConfig.dataDir ?? './data',
    ...(inputConfig.projectBaseDir ? { projectBaseDir: inputConfig.projectBaseDir } : {}),
    apiUrl: inputConfig.apiUrl ?? null,
    anthropicApiKey: inputConfig.anthropicApiKey ?? null,
    publicUrl: inputConfig.publicUrl ?? null,
    previewDomain: inputConfig.previewDomain ?? null,
    clientUrl: inputConfig.clientUrl ?? null,
    previewWidgetJsUrl: inputConfig.previewWidgetJsUrl ?? null,
    version: inputConfig.version ?? '0.1.0',
    release: inputConfig.release ?? null,
    flags: {
      WORKFLOWS_V1: process.env.WORKFLOWS_V1 === 'true' || process.env.WORKFLOWS_V1 === '1',
      // On by default: the Claude Code chat tab is how the workspace is driven
      // from a phone, where a PTY is unusable. `=false` is the kill switch.
      CLAUDE_CODE_TAB: process.env.RUNHQ_CLAUDE_CODE_TAB_ENABLED !== 'false',
      // Off by default: the team browser is withdrawn for now (config.ts).
      TEAM_BROWSER: inputConfig.teamBrowser ?? process.env.RUNHQ_TEAM_BROWSER_ENABLED === 'true',
    },
    workflowsServiceAuthToken: process.env.WORKFLOWS_SERVICE_AUTH_TOKEN ?? null,
    workflowSecretsAllowlist:
      process.env.WORKFLOW_SECRETS_ALLOWLIST
        ?.split(',')
        .map(s => s.trim())
        .filter(Boolean) ?? [],
  };
  // Where new projects' folders go, for every route and service that asks (config/paths.ts).
  setProjectBaseDir(config.projectBaseDir ?? null);
  // Every launch that runs job-, member- or third-party-controlled code as root is recorded for this boot BEFORE it runs:
  // private browser jobs then wait for a restart of the machine. Set first, so a launch
  // before the isolation policy exists is recorded too. Only where jobs can be isolated at all (Linux, root).
  const bootTaint = process.platform === 'linux' && process.geteuid?.() === 0 ? new BootTaint(taintDirOf(config.isolationRunDir)) : null;
  setUnisolatedRecorder(bootTaint ? (reason) => bootTaint.record(reason) : null);

  const startTime = new Date();

  // AUTH_MODE=local never listens beyond loopback in clear text, however the server was started (config.ts says why).
  if (config.authMode === 'local') {
    if (!config.local) throw new Error('AUTH_MODE=local needs its settings (config.local)');
    assertLocalModeListenSafety(config.host, config.local);
  }

  console.log(`[Server] Starting server...`);
  console.log(`[Server] Server ID: ${config.serverId}`);
  console.log(`[Server] Auth mode: ${config.authMode}`);

  // The server's state (keys, tokens, attachments) lives here: on a first start it does not exist yet, and every
  // part that keeps something in it may assume it does. Made for this user alone; an existing one keeps its mode.
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });

  // Initialize database - DETAILED LOGGING FOR DEBUGGING
  console.log(`[Server] ========== DATABASE PATH DEBUG ==========`);
  console.log(`[Server] Config databasePath: ${config.databasePath}`);
  console.log(`[Server] Is :memory: ? ${config.databasePath === ':memory:'}`);
  console.log(`[Server] Env DATABASE_PATH: ${process.env.DATABASE_PATH || '(not set)'}`);
  console.log(`[Server] Config dataDir: ${config.dataDir}`);
  console.log(`[Server] Env DATA_DIR: ${process.env.DATA_DIR || '(not set)'}`);
  console.log(`[Server] ==========================================`);
  console.log(`[Server] Initializing database: ${config.databasePath}`);
  const db = initDb({ path: config.databasePath });

  // Create log service (persists lifecycle events to DB for the settings UI)
  const logService = new LogService(db, config.serverId);
  // What the edition builds its own implementations from.
  const editionBoot = { config, db, logService } as const;

  // The typed event bus every subsystem emits on, and the edition listens to.
  const eventBus = new ServerEventBus();

  // Gather system info for restart diagnostics
  const systemInfo: Record<string, unknown> = {
    version: config.version,
    authMode: config.authMode,
    nodeVersion: process.version,
    pid: process.pid,
  };
  try {
    const uptimeRaw = fs.readFileSync('/proc/uptime', 'utf-8').trim();
    systemInfo.systemUptimeSeconds = parseFloat(uptimeRaw.split(' ')[0]);
  } catch {}
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf-8');
    const totalMatch = meminfo.match(/MemTotal:\s+(\d+)/);
    const availMatch = meminfo.match(/MemAvailable:\s+(\d+)/);
    if (totalMatch) systemInfo.memTotalKb = parseInt(totalMatch[1]);
    if (availMatch) systemInfo.memAvailableKb = parseInt(availMatch[1]);
  } catch {}

  // Check if the previous shutdown was clean by looking at the last lifecycle log
  try {
    const recentLogs = logService.list({ limit: 5, category: 'lifecycle' });
    const lastEvent = recentLogs[0];
    if (lastEvent) {
      const wasCleanShutdown = lastEvent.message.includes('shutting down');
      systemInfo.previousShutdownClean = wasCleanShutdown;
      systemInfo.previousEventMessage = lastEvent.message;
      systemInfo.previousEventTime = new Date(lastEvent.createdAt).toISOString();
      if (!wasCleanShutdown) {
        console.log(`[Server] WARNING: Previous shutdown was NOT clean. Last event: "${lastEvent.message}" at ${new Date(lastEvent.createdAt).toISOString()}`);
      }
    }
  } catch {}

  // Read the previous shutdown reason file (written by the last instance before exit)
  try {
    const shutdownReasonPath = path.join(config.dataDir, '.last-shutdown-reason.json');
    if (fs.existsSync(shutdownReasonPath)) {
      const prevShutdown = JSON.parse(fs.readFileSync(shutdownReasonPath, 'utf-8'));
      systemInfo.previousShutdownReason = prevShutdown.reason;
      systemInfo.previousShutdownSignal = prevShutdown.signal;
      systemInfo.previousShutdownTime = prevShutdown.timestamp;
      systemInfo.previousShutdownUptimeMs = prevShutdown.uptimeMs;
      if (prevShutdown.error) systemInfo.previousShutdownError = prevShutdown.error;

      // Determine restart cause from the evidence
      if (prevShutdown.reason === 'graceful_shutdown' && prevShutdown.signal === 'SIGTERM') {
        systemInfo.restartCause = 'deploy_or_machine_update';
        systemInfo.restartCauseDetail = 'SIGTERM received — likely a deploy or fly machine update';
      } else if (prevShutdown.reason === 'graceful_shutdown' && prevShutdown.signal === 'SIGINT') {
        // Note: `fly machine stop` sends SIGINT by default, so this could be either
        // a manual stop (Ctrl+C) or the cloud API auto-suspending the machine.
        systemInfo.restartCause = 'machine_stop';
        systemInfo.restartCauseDetail = 'SIGINT received — fly machine stop (auto-suspend or manual) or Ctrl+C';
      } else if (prevShutdown.reason === 'uncaught_exception') {
        systemInfo.restartCause = 'crash_exception';
        systemInfo.restartCauseDetail = `Crashed: ${prevShutdown.error}`;
      } else if (prevShutdown.reason === 'unhandled_rejection') {
        systemInfo.restartCause = 'crash_rejection';
        systemInfo.restartCauseDetail = `Unhandled promise rejection: ${prevShutdown.error}`;
      }

      // Clean up the file so it doesn't persist across multiple restarts
      fs.unlinkSync(shutdownReasonPath);
      console.log(`[Server] Previous shutdown reason: ${prevShutdown.reason} (signal: ${prevShutdown.signal || 'N/A'})`);
    } else {
      // No shutdown reason file means either:
      // 1. First boot ever
      // 2. OOM kill (process killed instantly, no chance to write file)
      // 3. Machine was force-stopped (fly machine stop --force, hardware failure)
      const prevClean = systemInfo.previousShutdownClean;
      if (prevClean === false) {
        systemInfo.restartCause = 'oom_or_force_kill';
        systemInfo.restartCauseDetail = 'No shutdown reason file found but DB shows unclean shutdown — likely OOM kill, force stop, or hardware issue';
        console.log(`[Server] WARNING: No shutdown reason file found. Previous shutdown was NOT clean — possible OOM kill or force stop.`);
      } else if (prevClean === undefined) {
        systemInfo.restartCause = 'first_boot';
        systemInfo.restartCauseDetail = 'No previous lifecycle events found — this appears to be a fresh server';
      }
    }
  } catch (err) {
    console.error(`[Server] Error reading shutdown reason:`, err);
  }

  // Read the file-based restart history for additional context
  try {
    const restartLogPath = path.join(config.dataDir, 'restart-history.jsonl');
    if (fs.existsSync(restartLogPath)) {
      const lines = fs.readFileSync(restartLogPath, 'utf-8').trim().split('\n');
      const bootLines = lines.filter(l => l.includes('"boot"'));
      systemInfo.totalRestarts = bootLines.length;
      if (bootLines.length >= 2) {
        const prevBoot = JSON.parse(bootLines[bootLines.length - 2]);
        const currBoot = JSON.parse(bootLines[bootLines.length - 1]);
        systemInfo.previousBootTime = prevBoot.timestamp;
        systemInfo.currentBootTime = currBoot.timestamp;
      }
    }
  } catch {}

  logService.info('lifecycle', 'Server starting', systemInfo);
  console.log(`[Server] Restart diagnostics:`, JSON.stringify(systemInfo, null, 2));

  // Who may still use a credential, and from where (auth/accessPolicy.ts): the
  // edition's, loaded BEFORE anything listens, so a restart enforces what it
  // last knew from its first request (cloud: the IP allowlist RunHQ's API
  // pushes; Community: local sign-outs).
  const networkAccess = edition.createNetworkAccess(editionBoot);
  const networkPolicy = networkAccess.policy;
  // Re-judges every open authenticated socket when the policy changes and
  // every 60s (bypass expiry).
  const networkSessions = new NetworkSessionRegistry(networkPolicy);
  networkSessions.start();

  // Calls this process makes to the BE with a user's token also carry our
  // SERVER_TOKEN, so the BE knows they come from the workspace machine itself
  // (not a stolen token replayed from elsewhere) — see cloudAttestation.ts.
  configureCloudAttestation({ cloudApiUrl: config.cloudApiUrl, serverToken: config.serverToken });

  // Create channel start tracker (used by /__preview/health endpoint)
  const channelStartTracker = new ChannelStartTracker();

  // Create unified channel service (single source of truth for all channel/agent data)
  const channelService = new ChannelService(db, config.dataDir);

  // Create agent service (facade over channelService for backward compatibility)
  const agentService = new AgentService(db, channelService);

  // Create server settings service
  const serverSettingsService = new ServerSettingsService(db);

  // Create chat channel service (legacy)
  const chatChannelService = new ChatChannelService(db, config.dataDir);

  // Create role service and ensure default roles
  const roleService = new RoleService(db);

  // Create auth service. Every admitted session that carries an email redeems
  // the roles an admin granted that email while it was only invited, so an
  // invitee holds them from their first request on.
  const auth = edition.createAuthService({
    ...editionBoot,
    options: {
      networkPolicy,
      onAuthenticated: ({ serverId, userId, userEmail }) => {
        const assigned = roleService.redeemPendingRoleGrants(serverId, userId, userEmail);
        if (assigned.length === 0) return;
        console.log(`[Roles] ${userId} signed in; granted ${assigned.length} role(s) given to their invite`);
        for (const roleId of assigned) eventBus.emit('role:assignment', userId, roleId, 'assigned');
        eventBus.emit('role:pending-change');
      },
    },
  });

  // The session a browser's upgrade carries without a `?token=` (Community: its session cookie).
  const upgradeCredential = auth.requestCredential
    ? (req: IncomingMessage) => {
        const credential = auth.requestCredential!(credentialRequestOf(req));
        return credential.kind === 'token' ? credential.token : undefined;
      }
    : undefined;

  // Redesign services
  const { ProjectService } = await import('./services/TankService.js');
  const { AgentEntityService } = await import('./services/AgentEntityService.js');
  const { TodoService } = await import('./services/CanonicalTaskExecutionStateService.js');
  const { JobService } = await import('./services/JobService.js');
  const { WorktreeManager } = await import('./services/WorktreeManager.js');
  const { PreviewManager } = await import('./services/PreviewManager.js');
  const { WorkflowService } = await import('./workflow/service.js');
  const projectService = new ProjectService(db);

  const workflowService = new WorkflowService(db);
  const agentEntityService = new AgentEntityService(db, workflowService, {
    listProjectIds: (serverId: string) => projectService.list(serverId).map((p) => p.id),
  });

  const todoService = new TodoService(db, config.dataDir);
  const jobService = new JobService(db);
  // A job is its own people's (its owner, who started it) whatever their roles; see RoleService.withJobGrants.
  roleService.setJobPeople({
    ofChannel: (channelId) => jobService.jobPeopleOfChannel(channelId),
    ofChannels: (channelIds) => jobService.jobPeopleOfChannels(channelIds),
  });
  // The edition's ticket store and the notification sink it records into
  // (cloud: RunHQ's API; Community: the server's own DB).
  const { store: canonicalTaskApi, notifications: notificationSink } = edition.createTaskStore(editionBoot);
  // The edition's GitHub access for linked repositories (cloud: RunHQ's GitHub
  // App via the cloud broker; Community: the owner's token or `gh` login).
  const github = edition.createGitHubCredentials(editionBoot);
  // Where ticket attachment bytes are kept (cloud: object storage for public tickets; Community: this disk).
  const attachmentStore = edition.createAttachmentStore(editionBoot);
  // How the edition confines and gates the agents it runs (edition/agentSafety.ts).
  const agentSafetyPolicy = edition.agentSafetyPolicy;
  // Resolve canonical_task_id → workspace job_id on every updateTask, so the
  // BE can snapshot it onto the notification. The mapping lives in this
  // server's execution-state table; without this, notifications carry no
  // job_id and the client falls back to channel-level deep-linking.
  canonicalTaskApi.setJobResolver(
    (canonicalTaskId) =>
      todoService.getCanonicalTaskExecutionStateByCanonicalTaskId(canonicalTaskId)?.jobId ?? null,
    (jobId) => jobService.get(jobId)?.name ?? null,
    (jobId) => jobService.get(jobId)?.ownerUserId ?? null,
  );
  // The edition's own subsystems hang off the shared core from here on, so they
  // see every change boot makes below (a role sanitised, a project seeded).
  const editionRuntime = edition.attach({
    ...editionBoot,
    eventBus,
    roleService,
    projectService,
    agentEntityService,
    serverSettingsService,
    channelService,
    jobService,
    todoService,
    workflowService,
    taskStore: canonicalTaskApi,
    every,
  });
  // A job going into "Needs help", by whatever path, tells whoever it waits on.
  const jobNeedsYouNotifier = new JobNeedsYouNotifier({
    projectName: (projectId) => projectService.get(projectId)?.name ?? '',
    isPrivate: (jobId) => !!privateJobAmong(jobId),
    send: (notification) => notificationSink.emitJobNeedsYouNotification(notification),
  });
  const worktreeManager = new WorktreeManager();
  const previewManager = new PreviewManager({ publicUrl: config.publicUrl });
  roleService.ensureDefaultRoles(config.serverId);
  // Repair any pre-existing @everyone.administrator=true rows. Post-validation
  // code prevents new writes, but workspaces that already had this config
  // before the fix landed would still grant admin to every user at runtime
  // while BE's admin mirror remained empty. Silent demote + log + push.
  roleService.sanitizeEveryoneRole(config.serverId);


  // Reset any agents stuck in 'working' state from previous run
  const resetCount = agentService.resetWorkingAgents();
  if (resetCount > 0) {
    console.log(`[Server] Reset ${resetCount} agent(s) from 'working' to 'idle'`);
    logService.info('agent', `Reset ${resetCount} agent(s) from working to idle on startup`);
  }

  // Also reset sessions stuck in 'working'/'needs_help' — the execution loop is gone after restart
  // Clear stale activeModality on ALL active sessions — no agent is actually using tools after restart
  {
    const activeSessions = jobService.listActive(config.serverId);
    let statusResetCount = 0;
    let modalityResetCount = 0;
    for (const sess of activeSessions) {
      const needsStatusReset = sess.status === 'working' || sess.status === 'needs_help';
      const needsModalityReset = sess.activeModality != null;
      if (needsStatusReset || needsModalityReset) {
        jobService.updateStatus(
          sess.id,
          needsStatusReset ? 'idle' : sess.status as any,
          {
            statusSummary: needsStatusReset ? null : undefined,
            activeModality: needsModalityReset ? null : undefined,
          }
        );
        if (needsStatusReset) statusResetCount++;
        if (needsModalityReset) modalityResetCount++;
      }
    }
    if (statusResetCount > 0) {
      console.log(`[Server] Reset ${statusResetCount} session(s) from working/needs_help to idle`);
      logService.info('session', `Reset ${statusResetCount} session(s) from working/needs_help to idle on startup`);
    }
    if (modalityResetCount > 0) {
      console.log(`[Server] Cleared stale activeModality on ${modalityResetCount} session(s)`);
    }
  }

  // Rest rounds the agent finished > 24h ago to idle. Sessions a person ended stay ended.
  {
    const staleCount = jobService.settleStaleCompleted(config.serverId);
    if (staleCount > 0) {
      console.log(`[Server] Transitioned ${staleCount} stale completed job(s) to idle on startup`);
    }
  }

  // Clear DB previewPort/previewUrl on every job — PreviewManager's in-memory
  // allocation map starts empty on every boot, so the DB column is stale until
  // users re-allocate via POST /jobs/:id/preview. Without this clear, the
  // port→projectId resolver (used by widget auto-inject) would return projectIds
  // for ports no process is actually bound to.
  {
    const cleared = jobService.clearPreviewPortsForServer(config.serverId);
    if (cleared > 0) {
      console.log(`[Server] Cleared stale previewPort on ${cleared} job(s) (in-memory PreviewManager starts empty on boot)`);
      logService.info('lifecycle', `Cleared stale previewPort on ${cleared} job(s) on startup`);
    }
  }

  // Log existing channels on startup for debugging
  const allChannels = channelService.list(config.serverId);
  const agentChannels = allChannels.filter(c => c.enabledFeatures.includes('agent'));
  console.log(`[Server] Database has ${allChannels.length} channel(s) (${agentChannels.length} with agent feature)`);

  // A fresh server starts with what its edition seeds (cloud: the crowd-coding starter).
  const existingProjects = projectService.list(config.serverId);
  if (existingProjects.length === 0 && agentEntityService.list(config.serverId).length === 0 && editionRuntime.seedFreshServer) {
    console.log(`[Server] Fresh server — creating default content...`);
    editionRuntime.seedFreshServer();
  }
  // Every workspace has the built-in coder and support agents, however old it is.
  const builtInAgents = () => ensureBuiltInAgents({ serverId: config.serverId, agentEntityService, serverSettingsService });
  builtInAgents();

  // ── Server Logs Channel ────────────────────────────────────────────────
  // Post lifecycle events (restarts, shutdowns, errors) to a user-configurable
  // chat channel. Configured via Settings > Logs.
  // If no logChannelId is set, check for a legacy #server-logs channel to adopt.
  {
    const settings = serverSettingsService.get(config.serverId);
    if (!settings.logChannelId) {
      const allCh = channelService.list(config.serverId);
      const existing = allCh.find(c => c.name === 'server-logs');
      if (existing) {
        serverSettingsService.update(config.serverId, { logChannelId: existing.id });
        console.log(`[Server] Adopted existing #server-logs as log channel: ${existing.id}`);
      } else {
        console.log(`[Server] No log channel configured. Set one in Settings > Logs.`);
      }
    }
  }

  function getLogChannelId(): string | null {
    const settings = serverSettingsService.get(config.serverId);
    if (settings.logChannelId) {
      const ch = channelService.get(settings.logChannelId);
      if (ch) return settings.logChannelId;
    }
    return null;
  }

  // Helper to post a message to the configured log channel
  function postServerLog(content: string) {
    try {
      const channelId = getLogChannelId();
      if (!channelId) return;
      const message = channelService.addChatMessage(
        channelId,
        'system',
        'Server',
        content.slice(0, 4000),
      );
      // Broadcast to connected clients if WS is available
      if (wsServer) {
        wsServer.broadcast({ type: 'chat:message', channelId, message } as any, 'chat');
      }
    } catch (err) {
      console.error(`[Server] Failed to post to log channel:`, err);
    }
  }

  // Post the restart event with all diagnostics
  {
    const cause = systemInfo.restartCause || 'unknown';
    const detail = systemInfo.restartCauseDetail || '';
    const prevTime = systemInfo.previousShutdownTime || systemInfo.previousBootTime || 'N/A';
    const uptimeSec = typeof systemInfo.systemUptimeSeconds === 'number'
      ? `${Math.round(systemInfo.systemUptimeSeconds)}s`
      : 'unknown';
    const memMb = typeof systemInfo.memAvailableKb === 'number'
      ? `${Math.round((systemInfo.memAvailableKb as number) / 1024)}MB`
      : 'unknown';
    const restartNum = systemInfo.totalRestarts || 1;

    let msg = `**Server Restarted** (restart #${restartNum})\n`;
    msg += `**Cause:** ${cause}\n`;
    if (detail) msg += `**Detail:** ${detail}\n`;
    msg += `**Version:** ${config.version} | **Uptime:** ${uptimeSec} | **Mem available:** ${memMb}\n`;
    if (systemInfo.previousShutdownError) {
      msg += `**Previous error:** ${systemInfo.previousShutdownError}\n`;
    }
    msg += `**Time:** ${new Date().toISOString()}`;

    postServerLog(msg);
  }

  // Create WebSocket server reference (will be set after HTTP server)
  let wsServer: WsServer | null = null;

  eventBus.on('job:change', (job) => jobNeedsYouNotifier.onJobChange(job));

  const workspaceTaskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, todoService, jobService, eventBus);

  // Resource admission queue — background CPU + memory samplers and the
  // controller that holds new job starts while the box is over the owner's
  // configured CPU or memory threshold. Wired into JobCreator and the HTTP job
  // routes below; the controller is a pass-through unless the owner enables
  // queuing for at least one resource in server settings.
  const cpuMonitor = new CpuMonitorService();
  cpuMonitor.start();
  const memoryMonitor = new MemoryMonitorService();
  memoryMonitor.start();
  const jobAdmissionController = new JobAdmissionController({
    cpuMonitor,
    memoryMonitor,
    serverSettingsService,
    jobService,
    channelService,
    eventBus,
    serverId: config.serverId,
  });
  jobAdmissionController.start();

  // Create services
  const terminalService = new TerminalService();

  // Per-project filesystem sandbox: shared by HTTP routes and the terminal
  // session manager. Construct here so TerminalSessionManager can wrap PTY
  // spawns through `bwrap` when the owning project has the sandbox enabled.
  // ProjectSandboxService uses raw SQL via the underlying better-sqlite3
  // client (drizzle exposes it as `$client`).
  const sqliteClient = (db as unknown as { $client: SqliteDatabase }).$client;
  const projectSandboxService = new ProjectSandboxService(sqliteClient);
  const sandboxMigrationScanner = new SandboxMigrationScanner();
  const projectWorktreeRulesService = new ProjectWorktreeRulesService(sqliteClient);

  // Bring your own model (services/modelProvider/byo): the providers the owner
  // configured for the server's own model calls, and each project's coder
  // gateways. Their keys and tokens live in `<dataDir>/ai-keys.env` (0600).
  const aiKeyVault = new AiKeyVault(config.dataDir, new EnvSecretsStore());
  const configuredModels = new ConfiguredModels({
    store: new ModelProviderConfigStore(sqliteClient, config.serverId),
    keys: aiKeyVault,
  });
  const coderGateways = new CoderGateways(sqliteClient, aiKeyVault);
  // What a job's coder launches with: its project's gateway, read on every launch.
  const coderGatewayHooks = coderGatewayJobHooks(coderGateways, (jobId) => jobService.get(jobId)?.projectId);

  // The Git tab's worktree list reads each worktree's disk size and base
  // divergence from here: persisted across restarts, computed in the
  // background, pushed as `worktree-metrics:updated` when they land — the
  // list itself never waits on a `find` walk or a rev-list.
  const worktreeMetricsService = new WorktreeMetricsService({
    sqlite: sqliteClient,
    probes: worktreeManager,
    eventBus,
  });
  // A worktree that's being removed must not answer for one recreated at the
  // same path — whichever code path removes it (bulk delete, job teardown,
  // preview cleanup).
  worktreeManager.onWorktreeRemoved((worktreePath) => worktreeMetricsService.invalidate(worktreePath));

  // Centralized deny-glob guard (Task 12, P1a). bwrap already masks a
  // project's deny-glob paths (e.g. `.env`) for PTY spawns via
  // ProjectSandboxService/SandboxSpawnService above; this guard applies the
  // SAME deny list to every other job-scoped file access path — the
  // workflow File node (deterministic + agentic file_* tools) and
  // ServerToolExecutor's project-file tools — so an untrusted job can't
  // bypass the mask just by using a different tool surface.
  const worktreeAccessGuard = new WorktreeAccessGuard({
    getJob: (id) => {
      const j = jobService.get(id);
      return j ? { untrusted: j.untrusted, projectId: j.projectId, gitWorktreePath: j.gitWorktreePath } : null;
    },
    getProjectStartingFolder: (pid) => projectService.get(pid)?.startingFolder ?? null,
    isRulesEnabled: (pid) => projectWorktreeRulesService.isEnabled(pid),
    getDeniedGlobs: (pid) => projectWorktreeRulesService.deniedGlobsFor(pid),
    // The ordinary Filesystem Sandbox confines the PTY, but the agent's file tools
    // run in THIS (unsandboxed) process — so the git control dir has to be denied
    // here too, or `write_file('.git/hooks/pre-commit')` bypasses the mount entirely.
    isGitControlProtected: (pid) => {
      // Hot path: called on every file-tool op for trusted jobs. `getFlags` is a
      // single indexed lookup (no allowlist fetch), and null means the project row
      // is missing → fail CLOSED (deny `.git`). Over-denying an unresolvable project
      // costs nothing (the terminal still has full git access); under-denying reopens
      // the escalation.
      const flags = projectSandboxService.getFlags(pid);
      if (!flags) return true;
      return flags.enabled && !flags.trusted;
    },
    // Secret globs the sandbox hides from the AGENT'S file tools (only when
    // isGitControlProtected is true). Reuses the project's denied-globs config —
    // one owner-editable source, defaulting to `.env` patterns — independent of the
    // untrusted worktree-rules ENABLED flag.
    getSandboxSecretGlobs: (pid) => projectWorktreeRulesService.deniedGlobsFor(pid),
  });
  // The runhq helper dir (binDir, `<dataDir>/bin`) isn't populated until deep
  // inside the `httpServer.listen` callback below — long after this runs
  // during service construction — so on a clean deploy it doesn't exist yet
  // and the tool-resolver's existence filter would silently drop it,
  // confining coders without `runhq` on PATH ("runhq: not found"). Passed as
  // `extraDirs` so it's bound unconditionally (bwrap's --ro-bind-try makes a
  // not-yet-existing dir a harmless no-op until `listen` creates it).
  const runtimeToolBinds = resolveRuntimeToolBinds(
    ['runhq', 'runhq-ready-for-review', 'claude', 'codex', 'node', 'git', 'bash'],
    { projectBaseDir: getProjectBaseDir(), extraDirs: [path.resolve(config.dataDir, 'bin')] },
  );
  if (runtimeToolBinds.length) {
    console.log('[Server] sandbox runtime tool binds:', runtimeToolBinds.join(', '));
  }
  // The server's own credential (`<dataDir>/.runhq-cred-token`, 0600): it authorizes git tokens for callers that are
  // no job and signs every job's ready token, so no job ever holds it — not bound into a sandbox, not in a job's
  // environment. Jobs authenticate to the git helper as themselves (http/routes/gitCredential.ts).
  const gitCredentialSecret = ensureCredentialSecret(config.dataDir);
  // What the edition's agent-safety policy builds (services/agentSafety/createAgentSafety.ts): the sandbox backends and
  // host masks, the egress proxy, the coder CLIs' permission posture and gate hook, and the approval queue a person
  // answers (GET/POST /api/agent-approvals; `agent-approvals:changed` on the WS). Cloud's policy yields today's
  // behaviour from every one of them.
  const safetyProjectOf = (project: ReturnType<typeof projectService.get>): SafetyProject | null => project
    ? {
        id: project.id,
        startingFolder: project.startingFolder ?? null,
        baseBranch: project.baseBranch ?? null,
        githubRepoOwner: project.github?.repoOwner ?? null,
        deployConfig: project.deployConfig ?? null,
      }
    : null;
  const agentSafety = await createAgentSafety({
    policy: agentSafetyPolicy,
    dataDir: config.dataDir,
    home: process.env.HOME || os.homedir(),
    projects: {
      get: (id) => safetyProjectOf(projectService.get(id)),
      list: () => projectService.list(config.serverId).map((p) => safetyProjectOf(p)!),
    },
    jobs: { get: (jobId) => jobService.get(jobId) },
    // A project's coder gateways are where its confined coders send their model calls.
    modelEndpoints: () => projectService.list(config.serverId).flatMap((p) => {
      const view = coderGateways.view(p.id);
      return [view.claude?.baseUrl, view.codex?.baseUrl].filter((url): url is string => !!url);
    }),
    projectModelEndpoints: (projectId) => {
      const view = coderGateways.view(projectId);
      return [view.claude?.baseUrl, view.codex?.baseUrl].filter((url): url is string => !!url);
    },
    onApprovalsChange: () => wsServer?.broadcast({ type: 'agent-approvals:changed' }, 'jobs'),
  });
  // A job closed or deleted takes its pending approvals with it (denied): nothing is left waiting on an answer nobody can use.
  eventBus.on('job:change', (job, action) => {
    if (action === 'closed' || action === 'deleted') agentSafety.approvals.cancelForJob(job.id);
  });
  const sandboxSpawnService = new SandboxSpawnService(undefined, runtimeToolBinds, agentSafety.sandboxSpawnOptions);
  // Confined coders sign in with a per-agent copy of the owner's sign-in; keep
  // every copy current as the owner's tokens refresh, so a long-running
  // confined coder never outlives the login it was launched with.
  const coderCredentialSync = startCoderCredentialSync({
    dataDir: config.dataDir,
    ownerHome: process.env.HOME || '/root',
  });
  const jobReadyTokenSecret = resolveJobReadyTokenSecret({
    gitCredentialSecret,
    serverToken: config.serverToken,
    staticToken: config.staticToken,
    serverId: config.serverId,
  });
  reportMissingJobReadySecret(jobReadyTokenSecret);
  // A member's own browser: the workspace's key for it, and what a job's shell gets. A job
  // proves itself to `runhq browser` with RUNHQ_BROWSER_TOKEN, which only this key makes (as well as its ready token). A customer's ticket's job never gets one: its text must never reach a member's browser.
  // The note tells every coder launch about the owner's browser when they have one connected (instructions.ts); the
  // service exists further down, and a shell made before it (none at boot) gets no note.
  // The browser token is bound to the policy's activation nonce, so a token copied while
  // Isolate jobs was off is useless once on.
  // Isolate jobs: one OS user per job, behind the "Isolate jobs" switch in Server settings.
  // Off (default), nothing below changes a single launch; on, every workload goes through the policy (workloadPriority
  // → isolationRegistry), its browser-cli calls arrive over its own socket, and private browser jobs are offered only
  // once the self-check has proved the isolation on this machine. Built HERE, before any service that launches a
  // workload (the boot's terminal restore below), so nothing starts as root with the switch on before it exists; its
  // principal sockets serve the HTTP handler, which exists further down (until then they answer 503).
  const principalAccounts = new PrincipalAccounts(sqliteClient, (account) =>
    account.principal.kind === 'service' ? path.join(config.dataDir, 'principals', 'service') : path.join(config.dataDir, 'principals', account.name),
  );
  // Jobs only one member may see (a job that used their own browser): built here because the isolation policy asks it
  // which jobs are private; joined to the job service and terminals further down (attach).
  const jobPrivacy = new JobPrivacy(sqliteClient);
  // Nothing a private job wrote leaves for the BE (every member reads what it stores) or a live session: set before
  // anything can write there (services/beOutboundPrivacy.ts).
  setBeOutboundPrivacy(jobPrivacy);
  let httpRequestHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;
  const isolationPolicy = new IsolationPolicy({
    dataDir: config.dataDir,
    ownerHome: process.env.HOME || '/root',
    enabled: () => serverSettingsService.get(config.serverId).isolateJobs === true,
    accounts: principalAccounts,
    // A browser job runs in a tree no other uid can write and holds no shared group: true from
    // its creation (JobPrivacy.makePrivate), so a job never stops being private under a running process. One started
    // while the switch was off has no such tree, and does not launch once it is on (IsolationPolicy).
    isPrivateJob: (jobId) => jobPrivacy.holderOfJob(jobId) !== null,
    recordPrivateBranch: (jobId, branch) => jobPrivacy.recordBranch(jobId, branch),
    requestHandler: (req, res) => {
      if (httpRequestHandler) return httpRequestHandler(req, res);
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: 'The server is starting' }));
    },
    toolDirs: () => runtimeToolBinds,
    // Only trees strictly under these are ever made group-shared (an allowlist; see IsolationPolicy.assertShareable).
    projectRoots: () => [getProjectBaseDir(), path.join(process.env.HOME || '/root', 'worktrees')],
    ...(bootTaint ? { bootTaint } : {}),
    // A private browser job's tree starts from the project's reviewed upstream on GitHub, fetched by root into a
    // server-held copy — never from the shared checkout's refs, which any collaborative
    // job can move. The installation token rides in the fetch's environment, never its argv. A project with no GitHub
    // link has no such upstream: the tree starts empty.
    privateBase: async (projectId) => {
      const project = projectId ? projectService.get(projectId) : null;
      const link = project?.github;
      if (!project || !link || !github) return null;
      const { token } = await github.tokenFor(linkRepoRef(link));
      const branch = project.baseBranch || link.defaultBranch || 'main';
      // The host the credential is for: github.com, or the owner's GitHub Enterprise host.
      const host = github.gitHost;
      return {
        url: `https://${host}/${encodeURIComponent(link.repoOwner)}/${encodeURIComponent(link.repoName)}.git`,
        ref: `refs/heads/${branch}`,
        env: {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
        },
      };
    },
  });
  // A private browser job works in its own tree for good: nothing re-points the job at a shared worktree.
  jobService.setWorktreePin((jobId) => isolationPolicy.privateTreeOf(jobId));
  // The edition's browsers for jobs (edition/jobBrowsers.ts), built below once what they hang off exists.
  let jobBrowsers: EditionJobBrowsers | null = null;
  const jobShellEnv = (jobId: string): Record<string, string> => {
    const env = createJobReadyEnv(jobId, jobReadyTokenSecret);
    const job = jobService.get(jobId);
    // A job's browser: its token and the note telling the coder about it (none when no browser serves the job).
    const browser = jobBrowsers?.jobEnv(jobId) ?? {};
    // The project's deploy environments, for a job `runhq deploy` serves (a trusted job of a project): the coder
    // hears they exist and how to read them, or that there are none and how to add one
    // (deployEnvironments/instructions.ts), in the same note as its browser.
    const deployProject = job && !job.untrusted && job.projectId ? projectService.get(job.projectId) : null;
    const deployNote = deployProject
      ? deployEnvironmentsInstructionsText((deployProject.deployConfig?.environments ?? []).map((e) => e.name))
      : null;
    const note = joinJobNotes(browser[JOB_NOTE_ENV], deployNote);
    // Every model call the job's coder (and its subagents) makes says it is a job's and names the job, ticket,
    // project and person, so the usage ledger can say which work used the tokens (coderUsageAttribution.ts).
    const attribution = job
      ? coderUsageAttributionEnv(job, process.env.ANTHROPIC_CUSTOM_HEADERS)
      : callSourceEnv('job', process.env.ANTHROPIC_CUSTOM_HEADERS);
    // The project's coder gateway (Settings › AI › Coder gateway): where its coders send their model calls.
    const gateway = coderGatewayHooks.env(jobId);
    return { ...env, ...browser, ...attribution, ...gateway, ...(note ? { [JOB_NOTE_ENV]: note } : {}) };
  };

  // Who the workspace's members are, as the edition's accounts say (edition/memberDirectory.ts).
  const memberDirectory = edition.createMemberDirectory(editionBoot);
  // A member the directory drops has left the workspace: their sessions on this server are signed out now (their
  // tokens are verified offline and would otherwise live on for up to 24 hours) — auth/departedMembers.ts.
  // Who was a member is also what this server's own tables say (roles, connected browsers, private jobs), so a member
  // removed before the first directory read, or between two reads, is revoked all the same.
  const departedMembers = new DepartedMemberSessions({
    filePath: path.join(config.dataDir, 'member-directory.json'),
    policy: networkPolicy,
    knownMembers: () => persistedMemberIds(sqliteClient, config.serverId),
  });
  memberDirectory.onRefreshed((members) => departedMembers.onDirectory(members));
  // Awaited (bounded) before the boot restore recreates job terminals: a coder's
  // commit identity is fixed into its environment when it starts, so a terminal
  // restored before the directory loads would have no author for its whole life.
  const identityDirectoryLoaded = memberDirectory.refresh();
  const resolveGitIdentity = (userId: string) => {
    const id = memberDirectory.lookup(userId);
    if (!id) memberDirectory.ensureFresh();
    return id;
  };
  // What a job's chat-owned coder runs with — what TerminalSessionManager
  // injects for a job's shell: the job-ready env (so the `runhq` CLI resolves
  // the job) and the owner's commit identity (without it a chat-owned coder
  // cannot commit at all). ONE definition for every surface that spawns one:
  // the job's own launch (workflow subsystem) and every pane / take-over
  // re-attach (HTTP + WS, via the coder's placement).
  const coderJobEnv = createCoderJobEnv({
    jobReadyEnv: jobShellEnv,
    hooksPort: config.port,
    jobOwnerUserId: (jobId) => jobService.get(jobId)?.ownerUserId ?? null,
    resolveGitIdentity,
  });

  // Which confinement a project's / job's processes run under: the edition's
  // sandbox policy decides the default posture, its egress policy the network.
  const getSandboxParams = createSandboxParamsResolver({
    sandboxPolicy: agentSafetyPolicy.sandbox,
    egressPolicy: agentSafetyPolicy.egress,
    jobService,
    projectService,
    projectSandboxService,
    projectWorktreeRulesService,
    ...(agentSafety.egressNetwork ? { egressNetwork: agentSafety.egressNetwork } : {}),
  });

  // The coder chat's processes (stream-json `claude`, `codex app-server`)
  // run in the same sandbox, with the same per-agent HOME, as the terminal of
  // the job/project they belong to — so a confined job has a chat at all, and
  // its chat and terminal hand one conversation back and forth.
  const coderSandbox = new CoderSandbox({ sandboxSpawnService, getSandboxParams, dataDir: config.dataDir });

  // Option B: run a confined job's file tools inside its own bwrap sandbox.

  const sandboxedFileOps = new SandboxedFileOps({ sandboxSpawnService, getSandboxParams });

  const terminalSessionManager = new TerminalSessionManager({
    // Use home directory as default cwd (shorter prompt, more intuitive)
    // TerminalSessionManager defaults to os.homedir() if not specified
    dataDir: config.dataDir,
    jobCheckoutRoots: () => [getProjectBaseDir(), worktreeManager.worktreeRootDir()],
    sandboxSpawnService,
    getJobOwnerUserId: (jobId) => {
      try { return jobService.get(jobId)?.ownerUserId ?? null; } catch { return null; }
    },
    resolveGitIdentity,
    getJobEnv: jobShellEnv,
    // The session id a job's Claude coder is launched under (see
    // jobSession.ts) — lets a terminal's conversation be identified from
    // documented inputs, with the CLI's process registry only as a fallback.
    expectedClaudeSessionId: (jobId) => {
      // undefined: no such job (yet) — the caller must not memoise that.
      const job = jobService.get(jobId);
      if (!job) return undefined;
      return job.todoId ? jobClaudeSessionId(job.todoId) : null;
    },
    getSandboxParams,
    // The coder's own shell guard (git push to a protected branch, deploy commands) where the policy gates them.
    coderShellGuard: agentSafety.coderShellGuard,
  });

  // AI preview-command-setup (Task 4/5): the propose→verify→revise loop that
  // discovers a working `setupCommand` + start commands for a project by
  // actually booting them in a throwaway worktree. `verifyDeps` is passed
  // unconditionally — the service casts it to `VerifyPreviewDeps` internally,
  // so a missing dep would surface as a TypeError deep inside `verify()`
  // rather than at construction.
  const previewCommandSetup = new PreviewCommandSetupService({
    verifyDeps: { worktreeManager, previewManager, terminalManager: terminalSessionManager },
  });
  // Reclaim throwaway "Set up with AI" verify worktrees left behind by a hard
  // stop mid-run (OOM, machine restart, auto-heal). Their teardown lives in a
  // `finally` that a SIGKILL skips, and what they leave behind is a full
  // `node_modules` on the workspace volume. Runs off the boot path — it
  // snapshots the orphans up front and deletes each under the project's verify
  // gate, so a user retrying "Set up with AI" while it works can never have a
  // live worktree pulled out from under them. Does no git work at all unless a
  // project actually has an orphan on disk.
  void reclaimOrphanedVerifyWorktrees({
    projects: projectService.list(config.serverId),
    worktreeManager,
    lock: (projectId, fn) => previewCommandSetup.withProjectLock(projectId, fn),
  }).then((reclaimed) => {
    if (reclaimed.length === 0) return;
    console.log(`[Server] Reclaimed ${reclaimed.length} orphaned preview-setup worktree(s): ${reclaimed.join(', ')}`);
    logService.info('lifecycle', `Reclaimed ${reclaimed.length} orphaned preview-setup worktree(s) on startup`);
  });

  // Streams `PreviewSetupProgress` to clients as the loop advances — same
  // server→client push `pr-audit:updated` / `pr-preview:status` use
  // (piggybacked on the 'jobs' subscription channel).
  const pushPreviewSetupProgress = (projectId: string, progress: import('@runhq/server-protocol').PreviewSetupProgress) => {
    wsServer?.broadcast({ type: 'preview:ai-setup:progress', projectId, progress } as any, 'jobs');
  };

  // Claude Code (stream-json) session manager — backs the GUI "Claude Code"
  // workspace tab. Constructed only when the feature flag is on; left undefined
  // otherwise so the modality is fully inert (the HTTP route also gates on the
  // flag as defense-in-depth).
  const claudeCodeSessionManager = config.flags.CLAUDE_CODE_TAB
    ? new ClaudeCodeSessionManager({
        claudeBin: process.env.RUNHQ_CLAUDE_BIN || 'claude',
        modeLedger: new SqliteConversationModeLedger(sqliteClient),
        settingsLedger: new SqliteConversationSettingsLedger(sqliteClient),
        branchLedger: new SqliteConversationBranchLedger(sqliteClient),
        // A conversation older than its replay is read from the CLI's
        // transcript: the owner's, or a confined coder's in its per-agent
        // HOME. Enumerated per lookup: those homes appear lazily.
        transcripts: new ClaudeConversationStore({
          projectRoots: () => [projectsRoot(accountHome()), ...claudeProjectRoots(config.dataDir)],
        }),
        // When the CLI may skip its own permission prompts, and the gate hook for protected pushes and deploys.
        coderSafety: agentSafety.coderSafety,
        coderGateSettings: agentSafety.claudeGateSettings,
      })
    : undefined;
  // The same coder chat, Codex behind it: one `codex app-server` per session,
  // running the job's thread. Same flag — it is one surface with two backends.
  // On the RunHQ pool the chip's models are the pool account's, asked of the
  // pool (Codex there never refreshes its own cache — codexPoolCatalog.ts).
  const codexBin = process.env.RUNHQ_CODEX_BIN || 'codex';
  const codexPoolCatalog = new CodexPoolCatalog({
    gateway: () => (runhqInference?.isCodexLive() ? readCodexGateway(codexHomeDir()) : null),
    // Asked on each fetch (at most every ttl), never kept: ChatGPT lists newer
    // models only to newer CLIs, and the CLI on the volume is updated in place.
    clientVersion: () => new Promise((resolve) => {
      execFileCb(codexBin, ['--version'], { timeout: 10_000 }, (err, stdout) => resolve(err ? null : parseCodexVersion(String(stdout))));
    }),
    log: (level, message) => logService[level]('session', message),
  });
  const codexChatSessionManager = config.flags.CLAUDE_CODE_TAB
    ? new CodexChatSessionManager({
        codexBin,
        catalog: () => readCodexModelCatalog(codexHomeDir(), codexPoolCatalog.models()),
        // A confined job's codex — chat or terminal — keeps its threads in its
        // per-agent coder HOME; those are this server's threads too (history
        // on resume, mirrors). Enumerated per lookup: the homes appear lazily.
        rolloutRoots: () => [defaultRolloutRoot(), ...codexSessionRoots(config.dataDir)],
        coderSafety: agentSafety.coderSafety,
        // Signed in on its own (auth.json), or running on the RunHQ pool's provider (below).
        loggedIn: () => runhqInference?.isCodexLive() === true || codexAuthFilePresent(),
        onGateway: () => runhqInference?.isCodexLive() === true,
      })
    : undefined;
  // Signing the workspace in to its coder CLIs: `claude auth login` in a pty,
  // `codex login --device-auth` — for the workspace's HOME, the same logins
  // the coder terminals, the coder chats and the assistant's coder agents
  // read. Always constructed: the chat dock's agents need them even where
  // the coder chat surface (CLAUDE_CODE_TAB) is off; each route gates itself.
  const claudeLoginService = new ClaudeLoginService({ claudeBin: process.env.RUNHQ_CLAUDE_BIN || 'claude' });
  const codexLoginService = new CodexLoginService({ codexBin: process.env.RUNHQ_CODEX_BIN || 'codex' });
  // The Claude accounts the live sign-in rotates through (Server settings ›
  // Claude accounts). Each pooled account is a Claude config dir in the vault;
  // the CLI signs in, renews and signs out there with CLAUDE_CONFIG_DIR set,
  // and the live slot is the workspace's own (claudeLoginService's) HOME.
  const claudeBin = process.env.RUNHQ_CLAUDE_BIN || 'claude';
  // The models New job offers for Claude Code: probed once, then kept current
  // wherever the coders' model chips are told of a new list (below).
  const claudeModelList = new ClaudeModelList(() => probeClaudeModels(claudeBin), (message) => logService.warn('session', message));
  // Asked now, so the first New job opened after a boot does not wait on the CLI.
  void claudeModelList.list();
  const liveClaude = liveClaudeLocation(process.env);
  const claudeCliFor = (location: ClaudeConfigLocation): ClaudeLoginService =>
    location.configDir === liveClaude.configDir
      ? claudeLoginService
      : new ClaudeLoginService({ claudeBin, env: { ...process.env, CLAUDE_CONFIG_DIR: location.configDir } });
  // A pool of accounts the coders can run on through a gateway (cloud: RunHQ pool, Claude and ChatGPT accounts);
  // none in an edition without one.
  const runhqInference = edition.createClaudePool?.({
    ...editionBoot,
    live: liveClaude,
    codexHome: codexHomeDir(),
    hasOwnSignIn: async () => (await claudeLoginService.status()).loggedIn,
  }) ?? undefined;
  // Which coder CLIs are signed in, for everything that picks one (chat
  // agents, deploy and PR audits). Each counts as signed in while it runs on
  // the RunHQ pool: Claude on the gateway keys, Codex on the gateway's model
  // provider, neither with a credentials file of its own.
  const coderResolver = makeCoderResolver({
    claudeGatewayLive: () => runhqInference?.isLive() === true,
    codexGatewayLive: () => runhqInference?.isCodexLive() === true,
  });
  // Codex onto the pool, off it, or on a new token: each Codex chat's process is
  // replaced so its next turn runs on that, and chats held behind a sign-in (or a
  // refused token) go again where what Codex runs on now lets them — off the pool,
  // on the workspace's own sign-in if it has one. Each chat at most once a minute
  // (retrySignInRefused), so a gateway that keeps refusing new tokens is not hammered.
  runhqInference?.on('codex', () => {
    codexChatSessionManager?.providerChanged();
    void codexPoolCatalog.refresh();
    // Off the pool, what waited for its capacity goes on what Codex runs on now.
    if (!runhqInference.isCodexLive()) codexChatSessionManager?.retryUsageLimited();
    const retried = codexChatSessionManager?.retrySignInRefused() ?? 0;
    if (retried > 0) logService.info('session', `Codex ${runhqInference.isCodexLive() ? 'on the RunHQ pool' : 'off the RunHQ pool'}: sent ${retried} chat(s) their held turn`);
  });
  // A Codex chat's turn refused the credentials Codex runs on now (one refused an
  // older provider's is resent by the chat itself). On the pool that is the
  // gateway token: renewed when it is still the one held — a new token comes back
  // through 'codex' above — and the held turns go again either way.
  codexChatSessionManager?.on('sign-in-refused', () => {
    const refused = runhqInference?.codexToken();
    if (!refused) return;
    void runhqInference!.renewToken({ refused })
      .then(() => codexChatSessionManager.retrySignInRefused())
      .catch((err) => logService.error('session', `Could not renew the RunHQ pool token for Codex: ${err instanceof Error ? err.message : err}`));
  });
  // Moving onto the pool drops the model rows an earlier Claude sign-in left in
  // the CLI's config; coders already running still offer them until restarted.
  runhqInference?.on('models', () => {
    void probeClaudeModels(claudeBin).then((probe) => {
      if ('models' in probe) {
        claudeModelList.set(probe.models);
        claudeCodeSessionManager?.modelsChanged(probe.models);
      } else logService.warn('session', `Could not read the Claude CLI's models after dropping cached ones: ${probe.error}`);
    });
  });
  runhqInference?.start();
  const claudeAccountPool = new ClaudeAccountPool({
    vault: new ClaudeAccountVault(path.join(config.dataDir, 'claude-accounts')),
    live: liveClaude,
    api: createAnthropicAccountApi(),
    cliFor: claudeCliFor,
    loginFor: claudeCliFor,
    settings: {
      get: () => serverSettingsService.getClaudeAccountsSettings(config.serverId),
      update: (input) => serverSettingsService.updateClaudeAccountsSettings(config.serverId, input),
    },
    gateway: runhqInference,
    log: (level, message, meta) => logService[level]('session', message, meta),
  });
  runhqInference?.on('change', () => eventBus.emit('claude-accounts:changed', { at: Date.now() }));
  // Turns the gateway refused for want of capacity go out when it has room.
  runhqInference?.on('capacity', (model: string | null, provider: PoolProvider) => {
    const retried = (provider === 'openai'
      ? codexChatSessionManager?.retryUsageLimited(Date.now(), model)
      : claudeCodeSessionManager?.retryUsageLimited(Date.now(), model)) ?? 0;
    if (retried > 0) logService.info('session', `RunHQ pool has room again for ${model ?? 'any model'} (${provider}): sent ${retried} conversation(s) their refused turn`);
  });
  // A Codex chat's turn refused for the pool's capacity: watch its ChatGPT accounts for room for that model.
  codexChatSessionManager?.on('usage-limited', (_instanceId: string, notice: CodexUsageLimitedNotice) => {
    if (runhqInference?.isCodexLive()) runhqInference.awaitCapacity(notice.model, 'openai');
  });
  claudeAccountPool.on('change', () => eventBus.emit('claude-accounts:changed', { at: Date.now() }));
  // A coder refused for a usage limit tells the pool at once (it may switch
  // now, not at its next reading); the pool saying the live account has room
  // sends what coders were refused — a job that hit a limit carries on.
  claudeCodeSessionManager?.on('usage-limited', (_instanceId: string, notice: ClaudeUsageLimitedNotice) => {
    // On RunHQ pool the limit was the gateway's; the accounts here have nothing to do with it.
    if (runhqInference?.isLive()) {
      runhqInference.awaitCapacity(notice.model);
      return;
    }
    void claudeAccountPool.noteLiveRefused(notice.hit);
  });
  claudeCodeSessionManager?.on('usage-reported', (_instanceId: string, windows: ClaudeUsageWindow[]) => {
    // On RunHQ pool the windows are a pool account's, not this workspace's live sign-in.
    if (runhqInference?.isLive()) return;
    claudeAccountPool.noteLiveUsage(windows);
  });
  claudeAccountPool.on('headroom', () => {
    // On RunHQ pool only the gateway's capacity (above) says a refused turn may go out.
    if (runhqInference?.isLive()) return;
    const retried = claudeCodeSessionManager?.retryUsageLimited() ?? 0;
    if (retried > 0) logService.info('session', `Claude has room again: sent ${retried} conversation(s) their turn refused for a usage limit`);
  });
  // Likewise a coder refused for want of a sign-in (Anthropic ended the live
  // one): the pool looks now and, with auto-switch, moves to a working
  // account — and the refused turns go out again on it. Only after an
  // automatic switch: one made from a chat's sign-in panel restarts that chat
  // itself, which re-sends what was refused.
  claudeCodeSessionManager?.on('sign-in-refused', () => {
    // On RunHQ pool the refused sign-in is the gateway token: take a new one and send the turns again.
    if (runhqInference?.isLive()) {
      void runhqInference.renewToken()
        .then(() => claudeCodeSessionManager?.retrySignInRefused())
        .catch((err) => logService.error('session', `Could not renew the RunHQ pool token: ${err instanceof Error ? err.message : err}`));
      return;
    }
    void claudeAccountPool.noteLiveSignInRefused();
  });
  claudeAccountPool.on('switched', (_accountId: string, reason: ClaudeAccountSwitchReason) => {
    if (reason !== 'auto') return;
    const retried = claudeCodeSessionManager?.retrySignInRefused() ?? 0;
    if (retried > 0) logService.info('session', `Claude account switched: sent ${retried} conversation(s) their turn refused for want of a sign-in`);
  });
  void claudeAccountPool.start();
  // Dictation on those same sign-ins: Claude's speech-to-text and Codex's,
  // each credential kept fresh by its own CLI (never refreshed here).
  const dictationService = new DictationService({
    claude: new ClaudeVoiceCredentials({ refreshViaCli: () => claudeLoginService.status(), gateway: () => runhqInference?.voiceConnection() ?? null }),
    codex: new CodexVoiceCredentials({ readAuth: codexAppServerAuthReader({ codexBin: process.env.RUNHQ_CODEX_BIN || 'codex', env: { ...process.env } }) }),
  });
  // Dictation on the edition's own speech-to-text keys (the cloud: RunHQ's, which stay on the BE: it meters and bills them).
  const cloudDictation = editionRuntime.dictation;
  // A finished Codex sign-in runs whatever the coder chats were holding behind
  // it (on a new workspace, the job's kickoff), from whichever surface the
  // person signed in on.
  codexLoginService.on('change', (phase: CodexLoginPhase) => {
    if (phase.phase === 'done' && phase.status.loggedIn) codexChatSessionManager?.resumeAfterSignIn();
  });
  if (claudeCodeSessionManager) {
    // The chat reads two CLI internals (its process registry and transcript
    // format). Say so at startup, and after every update, when the installed
    // CLI is ahead of the last version those assumptions were verified against.
    const reportClaudeCliVersion = () => void checkClaudeCliVersion(claudeBin).then((check) => {
      const drift = describeVersionDrift(check);
      if (drift) console.warn(drift);
      else console.log(`[ClaudeCode] claude ${check.installed} — within the validated range (last verified ${check.validated})`);
    });
    reportClaudeCliVersion();
    // New models reach the coder's model menu only through a newer CLI, and
    // nothing else updates it after the first-boot install.
    if (process.env.RUNHQ_CLAUDE_AUTO_UPDATE !== 'false') {
      new ClaudeCliUpdater({
        claudeBin,
        onUpdated: ({ models }) => {
          reportClaudeCliVersion();
          claudeModelList.set(models);
          claudeCodeSessionManager.modelsChanged(models);
        },
      }).start();
    }
  }
  if (codexChatSessionManager) {
    codexChatSessionManager.on('event', (instanceId: string, event) => {
      const session = codexChatSessionManager.getSession(instanceId);
      if (session && wsServer) {
        // The same per-agent frame the Claude backend uses: the client's one
        // Formatted view subscribes by instance id and renders either coder.
        wsServer.broadcastToAgentViewers(session.agentId, {
          type: 'claude:event',
          agentId: session.agentId,
          instanceId,
          event,
        } as any, 'agents');
      }
    });
    codexChatSessionManager.on('exit', (instanceId: string, end) => {
      // A Codex chat session ends only when closed (there is no long-lived
      // process to die), so this is the record of who closed it and why.
      logService.info('session', `Codex chat session ended: ${end.reason ?? 'closed'}`, { instanceId, agentId: end.agentId, threadId: end.claudeSessionId || null });
    });
  }
  if (claudeCodeSessionManager) {
    console.log('[Server] Claude Code tab enabled — stream-json session manager active');
    claudeCodeSessionManager.on('event', (instanceId: string, event) => {
      const session = claudeCodeSessionManager.getSession(instanceId);
      if (session && wsServer) {
        // Per-agent, not a blanket `agents` broadcast: this payload is the
        // conversation itself — prompts, file contents, command output — and
        // the `agents` subscription is open to every authenticated client.
        wsServer.broadcastToAgentViewers(session.agentId, {
          type: 'claude:event',
          agentId: session.agentId,
          instanceId,
          event,
        } as any, 'agents');
      }
    });
    claudeCodeSessionManager.on('exit', (instanceId: string, end) => {
      // The job whose coder this conversation is, if any — matched by the
      // conversation, not the channel's first job (a channel can hold several).
      const backingJob = jobService.listByChannel(end.agentId).find((job) => isJobCoderConversation(job, end));
      // Durable: a coder that vanishes mid-turn is otherwise only a
      // `runhq:exited` in a replay buffer nobody keeps. Stdout goes to the
      // console, so this is the record that says whether the server closed
      // it and why, or it died — and with what. Read off `end`, not the
      // session record: a deliberate close() has already forgotten it.
      logService[end.reason || end.code === 0 ? 'info' : 'warn']('session', `Claude Code process ended: ${end.reason ?? 'on its own'}`, {
        instanceId,
        agentId: end.agentId,
        claudeSessionId: end.claudeSessionId,
        jobId: backingJob?.id ?? null,
        code: end.code,
        signal: end.signal,
        stderr: end.stderr.slice(-500),
      });
      // Ended to relaunch the same conversation from an earlier point (a
      // rewind): the pane attaches the relaunch, and the job's coder has not
      // stopped — nothing to tear down or report.
      if (end.relaunch) return;
      const session = claudeCodeSessionManager.getSession(instanceId);
      // Session record is still present for a process that died on its own
      // (close() is what removes it), so we can emit the tab-teardown signal.
      if (session) {
        if (backingJob) {
          // A native job chat is the coder pane, not an ad-hoc closable tab.
          // Keep its exited replay visible so the existing Continue control can
          // resume the saved conversation; a later live-coder delivery also
          // resumes it through JobClaudeSessionService.
          const needsHelp = jobService.updateStatus(backingJob.id, 'needs_help', {
            statusSummary: 'Claude Code chat ended; continue the saved conversation to resume.',
          });
          if (needsHelp) eventBus.emit('job:change', needsHelp, 'updated');
          return;
        }
        eventBus.emit('instance:closed', session.agentId, instanceId);
      }
    });
  }

  // Recreate startup terminals for active sessions — they're lost when the server restarts (in-memory only).
  // Without this, sessions that had 'terminal' in startupTools show no Terminal tab after restart.
  // When persisted scrollback exists, restore ALL terminals (not just one) with their saved output.
  {
    const activeSessions = jobService.listActive(config.serverId);
    let recreated = 0;
    // Each job's widget-origin classification below is a BE round trip
    // (0.65 s each in production). Done one job at a time it held every
    // terminal restore behind the previous one — 79 active jobs on the
    // dogfood workspace ≈ 50 s after every machine wake before the last
    // terminal came back. The lookups are independent: run them eight at a
    // time up front; each job's restore still waits for its own verdict.
    const restorable = activeSessions.filter((sess) => {
      if (!sess.channelId) return false;
      // A session a person ended had its terminals torn down; a restart must
      // not hand it a fresh one. Working it again (a message, Resume) clears
      // `endedAt` and brings its terminal back through the normal path.
      if (sess.endedAt != null) return false;
      const channel = channelService.get(sess.channelId);
      return !!channel?.agentConfig?.startupTools?.includes('terminal');
    });
    // The member directory loads alongside the classification lookups below;
    // the restore waits for it (at most a few seconds — an unreachable cloud
    // must not hold terminals back) so restored coders start with an author.
    const identityWait = Promise.race([
      identityDirectoryLoaded,
      new Promise<void>((resolve) => setTimeout(resolve, IDENTITY_BOOT_WAIT_MS).unref()),
    ]);
    const classifications = new Map(
      (await mapWithConcurrency(restorable, 8, (sess) => classifyLegacyJobForRestore(sess, async (todoId) => {
        const todo = await workspaceTaskReadService.get(todoId);
        return todo?.sourceType ?? null;
      }))).map((c, i) => [restorable[i].id, c] as const),
    );
    if (restorable.length > 0) await identityWait;
    for (const sess of restorable) {
      const channel = channelService.get(sess.channelId!);
      if (!channel) continue;

      // Classify a legacy widget job (created before jobs.untrusted existed,
      // still untrusted=0) BEFORE restoring its PTY, so the strict sandbox
      // applies. New jobs are already flagged at creation; this only touches
      // unflagged ones, and only the small set actually being restored right
      // here — bounded and ordering-safe, unlike a global startup sweep,
      // which would (a) re-query the BE for every native job on every boot
      // forever (they never flip, never get marked "checked") and (b), being
      // unordered, might not reach a legacy widget job before a time budget
      // expired, leaving it restored unconfined. `getSandboxParams` re-reads
      // `jobService.get(jobId).untrusted` fresh inside `createSession`, so
      // the just-persisted flag takes effect for the PTY spawned below.
      // Fail CLOSED (Task 19/P1) on classification FAILURE: if the BE lookup
      // errors/times out (e.g. a BE outage at boot), we cannot confirm this
      // ambiguous legacy job is safe to spawn unconfined — so we DEFER
      // restoring its terminal entirely rather than risk an unconfined
      // widget PTY. A successful native classification (sourceType !==
      // 'widget') still restores normally, unconfined and correct. New jobs
      // are flagged at creation and never hit this branch; this only
      // affects pre-existing unflagged legacy jobs, and only during a BE
      // outage — a recoverable convenience deferred to next boot. See
      // classifyLegacyJobForRestore.ts for the extracted, unit-tested logic.
      const classification = classifications.get(sess.id)!;
      if (classification.classificationFailed) {
        console.warn('[Server] skipping terminal restore for job ' + sess.id + ' — could not classify widget-origin (BE lookup failed); will retry next boot');
        continue;
      }
      if (classification.untrusted && !sess.untrusted) {
        jobService.setUntrusted(sess.id, true);
      }
      sess.untrusted = classification.untrusted;

      // Worktree-backed jobs run their terminal INSIDE the isolated worktree
      // (mirrors defaultCwdForJob in wireWorkflowSubsystem). Prefer the recorded
      // worktree path so a restart doesn't drop the terminal back to the shared
      // project checkout — but only if the worktree still exists on disk (it
      // survives process/pm2 restarts; a full container recreate would lose it,
      // in which case we fall back to the project folder).
      const worktreeCwd = sess.gitWorktreePath && fs.existsSync(sess.gitWorktreePath)
        ? sess.gitWorktreePath
        : null;
      const defaultCwd = worktreeCwd
        || (sess.projectId ? projectService.get(sess.projectId)?.startingFolder : null)
        || path.resolve(config.dataDir, 'sessions', channel.id);

      // Check for persisted terminal sessions (may have multiple terminals per job)
      const persisted = terminalSessionManager.loadPersistedSessions(sess.id);
      if (persisted && persisted.length > 0) {
        for (const entry of persisted) {
          // For a worktree job, always restore into the worktree (the persisted
          // manifest cwd can be a stale project path if the terminal was ever
          // spawned there before the worktree existed).
          const cwd = worktreeCwd || entry.cwd || defaultCwd;
          if (!fs.existsSync(cwd)) {
            try { fs.mkdirSync(cwd, { recursive: true }); } catch {}
          }
          try {
            terminalSessionManager.createSession(channel.id, {
              cwd,
              jobId: sess.id,
              projectId: sess.projectId ?? undefined,
              label: entry.label,
              title: entry.title,
              source: 'server:startup-recreate',
              initialScrollback: entry.scrollback,
            });
            recreated++;
          } catch (error) {
            if (error instanceof SandboxUnavailableError) {
              console.warn(
                `[Server] skipping terminal restore for job ${sess.id} — ` +
                  (error.reason === 'sandbox-enabled'
                    ? `the Filesystem Sandbox is enabled for project ${error.projectId} but this host cannot confine`
                    : `secure sandboxing is unavailable for project ${error.projectId}`),
              );
              continue;
            }
            throw error;
          }
        }
      } else {
        // No persisted data — create a single default terminal
        if (!fs.existsSync(defaultCwd)) {
          try { fs.mkdirSync(defaultCwd, { recursive: true }); } catch {}
        }
        try {
          terminalSessionManager.createSession(channel.id, {
            cwd: defaultCwd,
            jobId: sess.id,
            projectId: sess.projectId ?? undefined,
            source: 'server:startup-recreate',
          });
          recreated++;
        } catch (error) {
          if (error instanceof SandboxUnavailableError) {
            console.warn(
              `[Server] skipping terminal restore for job ${sess.id} — ` +
                (error.reason === 'sandbox-enabled'
                  ? `the Filesystem Sandbox is enabled for project ${error.projectId} but this host cannot confine`
                  : `secure sandboxing is unavailable for project ${error.projectId}`),
            );
            continue;
          }
          throw error;
        }
      }
    }
    if (recreated > 0) console.log(`[Server] Recreated ${recreated} startup terminal(s) for active sessions`);
  }

  // Narrow, non-blocking background sweep for legacy widget jobs that respawn
  // mid-session (not via boot restoration above) — e.g. a design-loop
  // respawn inherits `untrusted` from its originating job, so the
  // originating legacy job needs to get flagged too. Fire-and-forget: the
  // boot-critical case (a job about to be restored) is already handled
  // inline, in order, above, so this doesn't need to block boot or race a
  // timeout.
  backfillUntrustedJobs({
    jobService,
    resolveSourceType: async (todoId) => {
      try {
        const todo = await workspaceTaskReadService.get(todoId);
        return todo?.sourceType ?? null;
      } catch {
        return null;
      }
    },
  })
    .then((n) => {
      if (n) console.log(`[Server] background sweep flagged ${n} widget job(s) as untrusted`);
    })
    .catch((e) => console.error('[Server] background untrusted backfill sweep failed:', e));

  const fileService = new FileService({
    dataDir: config.dataDir,
  });
  const sshService = new SSHService();

  // Jobs only one member may see (private jobs: services/privacy/JobPrivacy.ts). The privacy check sits where every path already passes: RoleService (a private job's
  // channel/agent grants nothing to anyone else, owners and administrators included), every WebSocket send, and the
  // /api/jobs/:id routes.
  jobPrivacy.attach({
    channelOf: (jobId) => jobService.get(jobId)?.channelId ?? null,
    jobOfTerminal: (sessionId) => terminalSessionManager.getSession(sessionId)?.jobId ?? null,
    jobOfChannel: (channelId) => jobService.jobIdOfChannel(channelId),
    channelOfMessage: (messageId) => channelService.getChatMessageMeta(messageId)?.channelId ?? null,
    terminalsOfJob: (jobId) => terminalSessionManager.getSessionsByJob(jobId).map((s) => s.id),
  });
  roleService.setPrivateAccess((id, userId) => jobPrivacy.accessOf(id, userId));
  // A chat message is checked as the channel it was posted in (a private job's included).
  roleService.setMessageChannel((messageId) => channelService.getChatMessageMeta(messageId)?.channelId ?? null);
  // A private job's agent is no room's member (group chat would run it on teammates' messages and feed its state to
  // the coordinator): never linked, and links made before that rule are removed now.
  keepPrivateAgentsOutOfRooms(channelService, jobPrivacy, (jobId) => jobService.get(jobId)?.channelId, (msg) => console.log(msg));
  // Every branch a private job ever held is its for good: no other job is pointed at it, no shared worktree is made on
  // it, and the merge guard asks every job that ever held a PR's head (JobPrivacy.recordBranch).
  jobService.setBranchPrivacy({ owners: (branch) => jobPrivacy.privateJobsOnBranch(branch), record: (jobId, branch) => jobPrivacy.recordBranch(jobId, branch) });
  // A task a private job works is its member's: no job is created on it by anyone else (RunHQ itself included).
  jobService.setTaskPrivacy(jobPrivacy);
  worktreeManager.setPrivateBranches((branch) => jobPrivacy.privateJobsOnBranch(branch).length > 0);
  // The team's lists drop what they held of a job the moment it becomes private (its record now reaches them redacted).
  jobPrivacy.onChange((jobId) => {
    const job = jobService.get(jobId);
    if (job) eventBus.emit('job:change', job, 'updated');
  });
  // The edition's browsers for jobs (cloud: a member's own browser for "Use my browser" jobs, the team browser).
  jobBrowsers = edition.createJobBrowsers?.({
    config,
    sqlite: sqliteClient,
    jobService,
    projectService,
    serverSettingsService,
    eventBus,
    jobPrivacy,
    isolation: isolationPolicy,
    memberDirectory,
    notifications: notificationSink,
    taskReads: workspaceTaskReadService,
    setJobStatus: (jobId, status, summary) => jobActivityMonitor.setStatusFromAgent(jobId, status, summary),
    memberToldJobNeedsThem: (jobId) => jobNeedsYouNotifier.alreadyTold(jobId),
    ws: () => wsServer,
  }) ?? null;
  // "Isolate jobs" switched (Server settings): the policy activates (and self-checks) or stands down. Browser jobs do
  // not depend on it: their links stay as they are.
  eventBus.on('server-settings:change', () => {
    isolationPolicy.active();
  });
  // Who the workspace's members are is read again every few minutes (the cloud does not tell the workspace of a
  // removal); what hangs off the directory (signed-out sessions, an edition's browsers) follows each read.
  every(() => void memberDirectory.refresh(), MEMBER_DIRECTORY_REFRESH_MS).unref();

  // Wire up terminal session events for WebSocket broadcasting
  terminalSessionManager.on('output', (sessionId: string, data: string) => {
    // Find the agentId for this session
    const session = terminalSessionManager.getSession(sessionId);
    if (session && wsServer) {
      wsServer.broadcast({
        type: 'terminal:output',
        agentId: session.agentId,
        instanceId: sessionId,
        data,
      } as any, 'agents');
    }
  });

  // Activity changes — a process starting or ending in the shell, a `claude`
  // appearing with its conversation identified. Sent twice on purpose: the
  // terminal viewport listens per session, and the tool tabs patch the
  // instance list so a tab can be labelled by what runs in it.
  terminalSessionManager.on('state', (sessionId: string, state: import('./services/TerminalSessionManager.js').TerminalSessionState) => {
    const session = terminalSessionManager.getSession(sessionId);
    if (!session) return;
    wsServer?.broadcast({
      type: 'terminal:stateChanged',
      agentId: session.agentId,
      instanceId: sessionId,
      ...state,
    } as any, 'agents');
    eventBus.emit('instance:stateChanged', session.agentId, sessionId, state as unknown as Record<string, unknown>);
  });

  terminalSessionManager.on('exit', (sessionId: string, code: number) => {
    const session = terminalSessionManager.getSession(sessionId);
    if (session && wsServer) {
      wsServer.broadcast({
        type: 'terminal:exit',
        agentId: session.agentId,
        instanceId: sessionId,
        code,
      } as any, 'agents');
      // Also emit instance:closed so ModalityServer removes the dead tab.
      // Without this, PTY exits left ghost tabs in the client state that
      // accumulated as stale "WS-only" entries across refreshes.
      eventBus.emit('instance:closed', session.agentId, sessionId);
    }
  });

  // Create OpenClaw manager for voice/messaging agents
  // Determine openclaw binary path: env var > npm global > PATH
  const openclawBinary = process.env.OPENCLAW_BINARY ||
    (process.platform === 'win32'
      ? `${process.env.APPDATA}\\npm\\openclaw.cmd`
      : 'openclaw');

  const openclawManager = new OpenClawManager({
    dataDir: config.dataDir + '/agents',
    basePort: 18789,
    maxAgents: 100,
    openclawBinary,
    defaultMcpServers: edition.openClawDefaultMcpServers,
  });
  console.log(`[Server] OpenClaw manager initialized (binary: ${openclawBinary})`);

  // Create local servers service (for dev mode multi-server support)
  // Only enabled when running in 'none' auth mode (local development)
  let localServersService: LocalServersService | undefined;
  let dockerServersService: DockerServersService | undefined;

  if (config.authMode === 'none') {
    // Check if Docker-based isolation is enabled (USE_DOCKER_PROJECTS env var)
    const useDockerProjects = process.env.USE_DOCKER_PROJECTS === 'true';

    if (useDockerProjects) {
      // New: Docker-based server isolation (each server = separate container)
      dockerServersService = new DockerServersService({
        dataDir: config.dataDir,
      });
      const dockerStatus = dockerServersService.checkDocker();
      if (dockerStatus.available) {
        console.log(`[Server] Docker servers service initialized (${dockerServersService.list().length} servers)`);
      } else {
        console.warn(`[Server] Docker servers service initialized but Docker unavailable: ${dockerStatus.error}`);
        console.warn(`[Server] Servers will not start automatically until Docker is available`);
      }
    } else {
      // Legacy: All servers share one process (no isolation)
      localServersService = new LocalServersService({
        dataDir: config.dataDir,
      });
      console.log(`[Server] Local servers service initialized (${localServersService.list().length} servers) - no Docker isolation`);
      console.log(`[Server] Set USE_DOCKER_PROJECTS=true for per-server Docker containers`);
    }
  }

  // Create monitoring service
  const monitoringService = new MonitoringService({
    agentService,
    terminalSessionManager,
  });

  // Secret variables (project- and server-scoped), kept as the edition's policy
  // says: the project's `.env` and `<dataDir>/.env` (cloud), or the encrypted
  // vault under `<dataDir>/secrets` (Community).
  const { projectSecretsService, serverSecretsService } = await createSecretsServices({
    policy: agentSafetyPolicy.secrets,
    dataDir: config.dataDir,
    projects: {
      get: (id) => projectService.get(id),
      list: () => projectService.list(config.serverId),
    },
    env: process.env,
  });

  // Every shared service the edition's post-boot work reads exists now.
  editionRuntime.onServicesReady?.({ projectSecretsService });
  // A deploy's tests and deploy command run in the project's own checkout; base
  // syncs must not move it under them. The guard is the one record of that,
  // shared by both; what a deploy defers is applied when it ends. Starting a
  // job refreshes the same checkout (WorktreeManager.pullBase), so it obeys it too.
  const deployCheckoutGuard = new DeployCheckoutGuard();
  worktreeManager.setCheckoutGuard(deployCheckoutGuard);
  const projectRepoService = new ProjectRepoService(projectService, projectService, github ?? undefined, undefined, deployCheckoutGuard);
  const deferredBaseSyncs = new DeferredBaseSyncs({
    eventBus,
    guard: deployCheckoutGuard,
    repo: projectRepoService,
    projects: projectService,
    filePath: path.join(config.dataDir, 'deferred-base-syncs.json'),
  });
  // Latest base-branch reconcile outcome per project, served on demand to a
  // client that missed the broadcast (boot catch-up, WS reconnect).
  const baseBranchSyncRegistry = new BaseBranchSyncRegistry(eventBus, projectService);
  // Ends a standing failure as soon as the checkout is caught up by anyone (a
  // coder, a hand pull) — not only by RunHQ's next sync. Reads the registry's
  // folded record, so it is constructed after it.
  const baseSyncRecheck = new BaseSyncRecheck(eventBus, baseBranchSyncRegistry, projectRepoService);
  /**
   * A job's chat-process coder (Codex, or Claude in stream-json) and what it is
   * doing — the activity monitor's view of it, and the half of
   * {@link jobCoderMidTurn} a terminal cannot answer.
   */
  const coderChatForJob = (jobId: string, channelId?: string | null): CoderChatActivity | null => {
    // A Codex chat coder is keyed by the job itself — the cheapest question first.
    const codex = codexChatSessionManager?.liveForJob(jobId);
    if (codex) return codexChatSessionManager!.activity(codex.id) ?? null;
    if (!claudeCodeSessionManager) return null;
    // The monitor asks this for every tracked job every tick. Read the
    // job row (a full Drizzle query build — the single largest DB cost
    // on an idle server, measured) only when the channel actually has a
    // live chat process to match it against; the idle majority has none.
    const channel = channelId ?? jobService.get(jobId)?.channelId ?? null;
    if (!channel) return null;
    const live = claudeCodeSessionManager.getSessionsForAgent(channel).filter((s) => s.kind === 'process' && !s.exited);
    if (live.length === 0) return null;
    const job = jobService.get(jobId);
    if (!job) return null;
    const session = jobCoderChatSession(job, live);
    return session ? claudeCodeSessionManager.activity(session.id) ?? null : null;
  };
  // Whether a job's coder is mid-turn right now, by the coder's own account.
  // Every automatic archive asks it: a job's status can read `completed` while
  // its coder works (see jobCoderTurn.ts).
  const jobCoderMidTurn = createJobCoderMidTurn({
    coderChatForJob: (jobId) => coderChatForJob(jobId),
    terminalsForJob: (jobId) => terminalSessionManager.getSessionsByJob(jobId),
    terminalClaudeOpenAgents,
  });

  // The coder deploy audits prefer: the one the workspace's jobs run on.
  const preferredAuditCoder = (): 'claude' | 'codex' => {
    const jobAgent = resolveDefaultJobAgent(serverSettingsService, agentEntityService, config.serverId);
    return isCoderTemplate(jobAgent?.starterTemplate) ? coderKindFor(jobAgent?.starterTemplate) : 'claude';
  };

  const deployAuditSkillStore = new DeployAuditSkillStore({ dataDir: config.dataDir });
  // The coder a deploy audit runs on — inline or as a job: the preferred one when signed in, else whichever is.
  const resolveAuditCoder = (): 'claude' | 'codex' | null => {
    const preferred = preferredAuditCoder();
    const order: Array<'claude' | 'codex'> = preferred === 'codex' ? ['codex', 'claude'] : ['claude', 'codex'];
    return order.find((kind) => coderResolver.isLoggedIn(kind)) ?? null;
  };

  const deployService = new DeployService({
    serverId: config.serverId,
    projectService,
    terminalManager: terminalSessionManager,
    eventBus,
    jobService,
    taskReadService: workspaceTaskReadService,
    executionStateService: todoService,
    canonicalTaskApi,
    projectSecretsService,
    repoService: projectRepoService,
    coderMidTurn: jobCoderMidTurn,
    checkoutGuard: deployCheckoutGuard,
    getJob: (jobId) => jobService.get(jobId),
    // Deploy audits run on the coder the workspace's jobs run on (Server
    // settings › Agent defaults › Jobs) when it is signed in, else on whichever
    // coder CLI is — in a terminal the Deploy tab shows live.
    auditRunner: new DeployAuditRunner({
      terminal: terminalSessionManager,
      skills: deployAuditSkillStore,
      resolveCoder: () => resolveAuditCoder(),
      preferredCoder: () => preferredAuditCoder(),
    }),
  });
  // Backfill existing project->repo links into the credentials' own record of
  // links (cloud: the mirror behind the cross-server PR aggregate), where they
  // keep one. Best-effort, fire-and-forget.
  if (github?.syncProjectRepo) {
    void projectRepoService.backfillCloudLinks(projectService.list(config.serverId));
  }

  // MCP client manager (spawns MCP servers, bridges tools into peonbot)
  const mcpClientManager = new MCPClientManager({
    serverSecretsService,
  });

  // Create tool loop runner (replaces simple AgentRunner)
  const apiEndpoint = config.apiUrl || config.cloudApiUrl;
  console.log(`[Server] Agent API endpoint: ${apiEndpoint || 'NOT CONFIGURED'}`);

  const toolLoopRunner = new ToolLoopRunner({
    config,
    canonicalTaskApi,
    // A private job's agent is driven by its member alone (services/privacy/JobPrivacy.ts), whoever calls the runner.
    privacy: jobPrivacy,
    apiUrl: apiEndpoint,
    agentService,
    serverSettingsService,
    jobService,
    todoService,
    terminalService,
    terminalSessionManager,
    fileService,
    sshService,
    dataDir: config.dataDir,
    eventBus,
    monitoringService,
    mcpClientManager,
    workflowService,
    accessGuard: worktreeAccessGuard,
    sandboxedFileOps,
  });

  // Wire up monitoring service with the runner (breaks circular dependency)
  monitoringService.setRunner(toolLoopRunner);
  monitoringService.start();

  // What the server's own model calls run on (services/modelProvider): a model
  // the owner configured for the call's role (Settings › AI), else RunHQ AI on
  // a plan that has it (an edition with hosted AI: the cloud says which on
  // every registration and heartbeat answer and stays the enforcer either
  // way), else the coder CLI the owner signed in on this computer.
  const hostedAi = edition.createHostedAi?.({
    ...editionBoot,
    apiEndpoint: apiEndpoint ?? null,
    // A call no person asked for: prefer a real user bearer (keeps usage
    // attributed to the acting user), else the workspace's own token.
    getAuthToken: () => resolveMonitorAuthToken(toolLoopRunner.getLatestAuthToken(), config.serverToken),
  }) ?? null;
  const modelRouter = new ModelRouter({
    hosted: hostedAi?.provider ?? null,
    coders: {
      claude: new CoderModelProvider({ kind: 'claude', workDir: coderModelWorkDir(config.dataDir) }),
      codex: new CoderModelProvider({ kind: 'codex', workDir: coderModelWorkDir(config.dataDir) }),
    },
    configured: configuredModels,
    ...(hostedAi
      ? { hostedAi: () => hostedAi.hostedAi(), noteRefusedForPlan: () => hostedAi.noteRefusedForPlan() }
      : {}),
    onOwnComputer: edition.host.enrolledComputer,
    // The CLI's own credential — the owner's sign-in. Not `coderResolver`,
    // which also counts the RunHQ pool: that is RunHQ's keys.
    signedIn: (kind) => isCoderLoggedIn(kind),
    preferredCoder: preferredAuditCoder,
  });
  hostedAi?.onChange(() => {
    const { provider, hostedAi: included } = modelRouter.status();
    console.log(`[ServerAi] the owner's plan ${included ? 'includes' : 'does not include'} RunHQ AI; server features run on ${provider ?? 'nothing (no coder is signed in)'}`);
  });

  // The job factory every server-side creation path shares (workflow kickoff,
  // widget triage). It used to be introduced by the todo cron
  // scheduler that stood here; that scheduler is gone — a workspace machine
  // suspends when idle, so its 30-second tick could not fire a daily task, and
  // recurring work is a chat automation held in the cloud now
  // (`migrateScheduledTodosToChatAutomations` carries the old rows over).
  const jobCreator = new JobCreator({
    jobService, todoService, canonicalTaskApi, agentEntityService, channelService,
    eventBus, terminalManager: terminalSessionManager,
    projectService: projectService ?? undefined,
    worktreeManager,
    serverId: config.serverId, dataDir: config.dataDir, db, config,
    jobAdmissionController,
  });
  jobCreator.deps.agentRunner = toolLoopRunner;

  if (!toolLoopRunner.isConfigured()) {
    console.log(`[Server] WARNING: No API endpoint configured - agent prompts will not work`);
  }

  // Which engine finds the issues. The CLI engines run the review through the
  // workspace's own claude/codex session — the same subscription that already
  // pays for the coder that FIXES the issues — so an audit costs no AI credits.
  // 'api' selects the original metered proxy call, kept fully wired. 'auto'
  // (the default) takes Claude Code when the workspace is signed in to it and
  // the API otherwise.
  //
  // The selected engine and CLI model/effort are read fresh per audit so an
  // owner can change Server Settings and the next audit uses the new values —
  // no restart. `RUNHQ_AUDIT_ENGINE` is the engine fallback when unset.
  const apiAuditEngine = new ApiAuditEngine({ model: modelRouter });
  const makeCliAuditEngine = (kind: 'claude' | 'codex', settings = serverSettingsService.get(config.serverId)): AuditEngine => new CliAuditEngine({
    kind,
    // `resolveDefaultCliAuditModel` is the same ladder the settings UI labels its
    // "Server default" option with — null there means "pass no --model", which is
    // what CliAuditEngine reads an empty string as.
    model: (kind === 'claude' ? settings.auditClaudeModel : settings.auditCodexModel)
      ?? resolveDefaultCliAuditModel(kind, config)
      ?? '',
    effort: (kind === 'claude' ? settings.auditClaudeThinkingEffort : settings.auditCodexThinkingEffort) ?? undefined,
    // Only used as the process's cwd — the review reads the diff from its prompt,
    // never the working tree (which is routinely on a different branch than the
    // PR). See CliAuditEngine's header.
    resolveCwd: (projectId) => projectService.get(projectId)?.startingFolder ?? null,
    // Run the review in a real PTY the user can open from the "Auditing…" badge
    // and watch, instead of an invisible spawn. The manager is passed as the
    // narrow TerminalCoderHost slice it satisfies structurally.
    terminal: terminalSessionManager,
    // An untrusted job's PR (a widget ticket's, an error report's) is reviewed
    // confined: its patch is model-written input in the reviewer's prompt. A
    // host that cannot sandbox refuses it (the wrap throws), never runs it bare.
    runConfined: (run) => runConfinedCoder(
      { runId: `pr-audit-${randomUUID()}`, ...run },
      { dataDir: config.dataDir, ownerHome: repairedHome() ?? process.env.HOME ?? '/root', sandboxSpawnService },
    ),
  });
  // Owner override (server settings) wins; otherwise the RUNHQ_AUDIT_ENGINE
  // default; otherwise 'auto'. Read fresh on every audit — the settings and,
  // for 'auto', the Claude Code sign-in — so a change applies to the next one.
  const resolveAuditEngine = (): AuditEngine => {
    const settings = serverSettingsService.get(config.serverId);
    const selected = settings.auditEngine ?? resolveDefaultAuditEngine(config);
    const kind = selected === 'auto'
      ? resolveAutoAuditEngine({ claude: coderResolver.isLoggedIn('claude'), codex: coderResolver.isLoggedIn('codex') }, modelRouter.usesHosted())
      : selected;
    return kind === 'api' ? apiAuditEngine : makeCliAuditEngine(kind, settings);
  };
  console.log(`[PrAudit] default engine: ${resolveAuditEngine().model} (override via Server Settings)`);

  // PR AI audits — manual runs from the Pull Requests tab plus automatic runs
  // when an implementation job completes (gated per-project by the GitHub
  // link's autoAuditEnabled). Results broadcast over WS as 'pr-audit:updated'.
  // Which pull requests are being merged right now, and by whom. Held in memory
  // on purpose (see the class docstring): the record describes a promise this
  // process is holding, so a restart must forget it — a restart also kills the
  // merge it describes.
  const prMergeRegistry = new PrMergeRegistry({
    emit: (payload) => eventBus.emit('pr-merge:change', payload),
  });

  const prAuditService = github
    ? new PrAuditService({
        db,
        projectService,
        github,
        resolveEngine: resolveAuditEngine,
        // What the audit is really taken against: an audit describes a commit,
        // so the head lets a completion that pushed nothing re-use the stored
        // one instead of re-reviewing an identical diff.
        resolveBranchHeadSha: (projectId, branch) => projectRepoService.getBranchHeadSha(projectId, branch),
        // Lets startup reconciliation tell a fix round that is still coming from
        // one whose completion was lost with a previous process.
        isJobActive: (jobId) => {
          const job = jobService.get(jobId);
          return !!job && job.status !== 'completed' && job.status !== 'idle';
        },
        // Untrusted when either job that can claim the PR is: the one the
        // audit is recorded against, or the one holding its head branch in
        // this project. Either way the patch may be a model's.
        confinesPr: (projectId, pr) => auditRunsConfined(projectId, pr, {
          getJob: (jobId) => jobService.get(jobId),
          getJobByBranch: (branch) => jobService.getByGitBranch(config.serverId, branch),
          confinesUntrustedJobs: (pid) => projectWorktreeRulesService.confinesUntrustedJobs(pid),
        }),
        emit: (audit) => eventBus.emit('pr-audit:change', audit),
      })
    : undefined;

  // Magic-wand auto-setup — investigates a project's working folder and proposes
  // Preview (local run) and Deploy config via a single forced-tool model call,
  // mirroring PrAuditService. Same identity ladder for usage attribution.
  const projectSetupService = new ProjectSetupService({
    projectService,
    model: modelRouter,
  });

  // Test-failure inference parser for the Deploy tab. Late-bound onto the
  // already-constructed deployService (which is created above, before apiEndpoint
  // and toolLoopRunner exist). The SERVER_TOKEN fallback lets it run outside a
  // request context (the deploy exit handler has no user bearer).
  deployService.setTestResultParser(new TestResultParser({ model: modelRouter }));
  deployService.setDeployFailureSummarizer(new DeployFailureSummarizer({ model: modelRouter }));

  // Finalize deploys orphaned as `running` by a previous server instance whose
  // PTY sessions are gone, so they don't masquerade as live in the Deploy tab.
  deployService.reconcileOrphanedRuns();
  // A deleted ticket stops being a failed run's ticket: its panel offers to file again.
  eventBus.on('todo:change', (todo, action) => {
    if (action === 'deleted') deployService.forgetTicket(todo);
  });

  // Helper: one small question to the server's model (Haiku where the
  // provider speaks Anthropic's models) — the activity monitor's assessments.
  // `context` attributes the spend to the originating agent / channel on the
  // admin /usage page. Null when there was no answer: the monitor counts it.
  async function callHaiku(
    system: string,
    userPrompt: string,
    maxTokens = 128,
    context?: ClaudeCallContext,
  ): Promise<string | null> {
    try {
      return await modelRouter.text({
        role: 'routing',
        caller: 'Activity Monitor',
        system,
        user: userPrompt,
        model: 'claude-haiku-4-5-20251001',
        maxTokens,
        timeoutMs: 15000,
        cacheSystem: true,
        ...(context ? { context } : {}),
      });
    } catch {
      // Logged by the router.
      return null;
    }
  }

  // Helper: gather context for an agent channel (for status inference)
  function gatherAgentContext(agentId: string): { lastUserMessage: string; recentActivity: string; terminalOutput: string } {
    let lastUserMessage = '(none)';
    let recentActivity = '(none)';
    let terminalOutput = '(none)';

    try {
      const msgs = channelService.getConversationMessages(agentId);
      // Last user message
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'user') {
          lastUserMessage = msgs[i].content.slice(0, 300);
          break;
        }
      }
      // Last few messages
      const recent = msgs.slice(-6);
      if (recent.length > 0) {
        recentActivity = recent.map(m => `${m.role}: ${m.content.slice(0, 150)}`).join('\n');
      }
    } catch { /* ignore */ }

    try {
      const sessions = terminalSessionManager.getSessionsForAgent(agentId);
      if (sessions.length > 0) {
        const buf = terminalSessionManager.getOutputBuffer(sessions[0].id);
        if (buf) {
          // Last ~20 lines
          const lines = buf.split('\n');
          terminalOutput = lines.slice(-20).join('\n').slice(-2000);
        }
      }
    } catch { /* ignore */ }

    return { lastUserMessage, recentActivity, terminalOutput };
  }

  // Create activity monitor (derives agent status from content changes)
  const activityMonitor = new ActivityMonitor({
    agentService,
    channelService,
    terminalManager: terminalSessionManager,
    executionTracker: toolLoopRunner,
    onStatusChange: (agentId, status, summary) => {
      // ActivityMonitor only manages agent/channel-level status.
      // Job status is owned exclusively by JobActivityMonitor.
      channelService.updateRuntime(agentId, { status, statusSummary: summary });
      const agent = agentService.get(agentId);
      if (agent) wsServer?.broadcast({ type: 'agent:updated', agent }, 'agents');
    },
    generateSummary: async (agentId) => {
      const ctx = gatherAgentContext(agentId);
      if (!ctx.lastUserMessage || ctx.lastUserMessage === '(none)') return null;
      const hasActivity = ctx.recentActivity !== '(none)';
      const prompt = hasActivity
        ? 'Summarize what the AI agent is CURRENTLY DOING in max 60 chars. Output ONLY the summary, nothing else.\n\nRules:\n- Describe the current task/action, e.g. "Fixing invite link generation", "Debugging Playwright click handling", "Deploying server changes"\n- Use recent activity to determine what the agent is working on RIGHT NOW, not just the original request\n- NEVER describe the agent itself ("Agent is running...", "Working on...", "Processing...")\n- NEVER mention notifications, updates, or completion status'
        : 'Summarize the USER\'S REQUEST to the AI agent in max 60 chars. Output ONLY the task summary, nothing else.\n\nRules:\n- Describe WHAT the user wants done, e.g. "Fixing invite link generation", "Adding dark mode to settings"\n- NEVER describe the agent itself ("Agent is running...", "Working on...", "Processing...")\n- NEVER mention notifications, updates, or completion status\n- If unclear, paraphrase the user\'s last message';
      const context = hasActivity
        ? `User request: ${ctx.lastUserMessage}\n\nRecent activity:\n${ctx.recentActivity}\n\nSummarize what the agent is currently doing in max 60 chars:`
        : `User request: ${ctx.lastUserMessage}\n\nSummarize this request in max 60 chars:`;
      const agentEntity = agentService.get(agentId);
      const result = await callHaiku(prompt, context, 128, {
        agentId,
        ...(agentEntity?.name ? { agentLabel: agentEntity.name } : {}),
      });
      if (!result) return null;
      // Reject conversational LLM responses that leak through as status text
      const looksConversational = /^(I\s|I'|sorry|unfortunately|sure|yes|no|okay|hello|hi\s|thank|let me|here)/i.test(result);
      if (looksConversational) return null;
      return result.slice(0, 80);
    },
    assessStall: async (agentId) => {
      // Check if last message has a choiceRequest/ask_user —
      // these are the only reliable signals that an agent needs help.
      try {
        const msgs = channelService.getConversationMessages(agentId);
        if (msgs.length > 0) {
          const last = msgs[msgs.length - 1];
          const meta = last.metadata as any;
          if (meta?.choiceRequest) {
            return { status: 'needs_help', summary: meta.choiceRequest.question?.slice(0, 80) || 'Waiting for input' };
          }
          if (last.role === 'assistant' && meta?.askUser) {
            return { status: 'needs_help', summary: (meta.askUser.question || last.content).slice(0, 80) };
          }
        }
      } catch { /* ignore */ }

      return { status: 'completed', summary: '' };
    },
  });

  // Wire terminal output → activity tracking (stamps terminal activity for the modality poller)
  terminalSessionManager.on('output', (sessionId: string) => {
    const session = terminalSessionManager.getSession(sessionId);
    if (session) {
      // Only treat as agent working-status activity when tool loop is running
      if (toolLoopRunner.isRunning(session.agentId)) {
        activityMonitor.onActivity(session.agentId);
      }
    }
  });

  // =========================================================================
  // Job Activity Monitor (per-job status detection)
  // =========================================================================
  // Label/format for the in-chat status line live in ./services/agentChatStatusLine.
  // Last status we posted a chat line for, per job. Pure modality flips
  // (terminal→browser while still "working") re-fire onStatusChange but must
  // NOT spam the chat — only a genuine status transition gets a chat line.
  // The icon still updates on every call via the job:change emit below.
  const lastChatStatusByJob = new Map<string, string>();

  // How much NEW work this job's resumed session has produced, measured from
  // the point its branch last published (see WorktreeManager.getResumedRoundWork).
  // Null for a job with no worktree, or when git can't answer — neither is
  // evidence that a ticket's status should move.
  const jobResumedRoundWork = async (
    job: { gitWorktreePath?: string | null },
  ): Promise<ResumedRoundWork | null> => {
    if (!job.gitWorktreePath) return null;
    try {
      return await worktreeManager.getResumedRoundWork(job.gitWorktreePath);
    } catch (err) {
      console.warn('[Server] Failed to measure resumed-round work for ticket status:', err);
      return null;
    }
  };

  // Keep the job's recorded branch on the branch its worktree is really on, so
  // the deploy net, the job header, preview and restore all follow the work
  // when the coder moves it to a new branch (see jobBranchFollow.ts).
  const followJobBranchOf = (job: FollowJobBranchJob): Promise<string | null> =>
    followJobBranch(job, {
      readWorktreeBranch: (worktreePath) => worktreeManager.currentBranch(worktreePath),
      sharedBranches: (projectId) => {
        const project = projectService.get(projectId);
        const shared = new Set<string>();
        // Same base the job's worktree was cut from (provisionWorktreeForJob).
        shared.add(project?.baseBranch || project?.github?.defaultBranch || 'main');
        for (const env of project?.deployConfig?.environments ?? []) {
          const branch = deployEnvironmentBranch(env, project);
          if (branch) shared.add(branch);
        }
        return shared;
      },
      jobIdsOnBranch: (branch) => jobService.jobIdsOnGitBranch(config.serverId, branch),
      setJobBranch: (jobId, branch, worktreePath) => jobService.setGitBranch(jobId, branch, worktreePath),
      setTicketBranch: (todoId, branch) => todoService.setGitBranchByTodoId(todoId, branch),
      onChanged: (jobId) => {
        const refreshed = jobService.get(jobId);
        if (refreshed) eventBus.emit('job:change', refreshed, 'updated');
      },
    });

  // Keep a resumed job's ticket status honest. A `done` ticket falls back to
  // `in_progress` on any real change; a SHIPPED ticket (reviewed/merged/
  // deployed) does so only for a round of work that clears the significance
  // bar, and records what it fell from so the status comes back if the round
  // evaporates. See resumedRoundTicketSync.ts for the full rule and for why
  // the reversibility is the load-bearing part.
  const syncTicketToJobRound = async (
    job: { id: string; todoId?: string | null; gitWorktreePath?: string | null },
    trigger: ResumeTrigger,
  ): Promise<void> => {
    const todoId = job.todoId;
    if (!todoId) return;
    try {
      const outcome = await syncTicketToResumedRound(trigger, {
        getTicket: () => workspaceTaskReadService.get(todoId),
        getMarker: () => jobService.getReopenedFrom(job.id),
        getRoundWork: () => jobResumedRoundWork(job),
        // The same call the deploy pipeline makes to promote a ticket
        // (`DeployService.applyTaskStatusUpdates`), including for the
        // `deployed:<env>` values the restore path puts back — that path is
        // exercised on every deploy, and the BE stores `status` verbatim.
        setStatus: async (canonicalTaskId, status) => {
          await canonicalTaskApi.updateTask(canonicalTaskId, { status });
        },
        // Autonomous: no acting user, so the entry is authored by the system,
        // exactly like any other status change nobody clicked.
        recordStatusChange: async (canonicalTaskId, from, to) => {
          const entry = await canonicalTaskApi.addActivity(canonicalTaskId, {
            type: 'status_change',
            metadata: { from, to, reason: 'resumed_round' },
            createdByType: 'system',
            createdById: null,
            createdByName: null,
          });
          eventBus.emit('activity:created', toActivityLogEntry(entry));
        },
        setMarker: async (marker) => { jobService.setReopenedFrom(job.id, marker); },
        onChanged: async (ticketId) => {
          const refreshed = await workspaceTaskReadService.get(ticketId);
          if (refreshed) eventBus.emit('todo:change', refreshed, 'updated');
        },
      });
      if (outcome === 'reopened' || outcome === 'restored') {
        console.log(`[Server] Resumed round ${outcome} todo ${todoId} (job=${job.id.slice(0, 8)})`);
      }
    } catch (error) {
      // Name what is still held when a restore could not land: the marker stays
      // and the next observation retries it, so without this the log says a
      // sync failed but not that a ticket is sitting on `in_progress` with a
      // shipping status waiting to go back on.
      const held = jobService.getReopenedFrom(job.id);
      const heldNote = held ? ` (still holding "${held.status}" to restore)` : '';
      console.warn(`[Server] Failed to sync todo ${todoId} to its resumed round${heldNote}:`, error);
    }
  };

  // The forward half of the same bridge: a ticket that HAS a job is being worked
  // on, so it must not read `pending`/`planned`. Subscribing here — rather than
  // at each assign call site — is what makes every entry point consistent: the
  // Todo page, the widget triager, the widget-chat `assign_ticket` tool, widget
  // auto-assign and the cron scheduler all end in a `job:change` carrying a
  // todoId. Disjoint from syncTicketToJobRound above (that one only acts on
  // tickets at or past `done`, or on a reopen of its own), so the two never
  // fight over a ticket.
  wireTicketWorkStart(eventBus, {
    getTicket: (todoId) => workspaceTaskReadService.get(todoId),
    setInProgress: async (canonicalTaskId) => {
      await canonicalTaskApi.updateTask(canonicalTaskId, { status: 'in_progress' });
    },
    onStarted: async (ticketId) => {
      const refreshed = await workspaceTaskReadService.get(ticketId);
      if (refreshed) eventBus.emit('todo:change', refreshed, 'updated');
    },
  });

  // The auto-close-deployed-jobs anchor follows the canonical status wherever
  // it is observed. A task leaves `deployed` through doors the deploy pipeline
  // never sees — its follow-up PR merging (BE moves it back to `merged`), a
  // resumed session reopening it, a board edit — and the anchor is set-once,
  // so left in place it would make the next deploy inherit the old clock.
  wireDeployedAnchorSync(eventBus, todoService);

  // The other half of that story: the reaper ARCHIVES a shipped task's job, and
  // the work does not stay finished. A follow-up PR or a board edit brings the
  // task back to `in_progress`, and resuming the session brings the JOB back to
  // `working` (the signal that matters while a shipped ticket's resumed round
  // has not yet cleared the bar to reopen it — see resumedRoundTicketSync.ts).
  // Either way the row used to stay hidden from every list while the task still
  // pointed at it, with the Todo panel's "View Process" the only door to it.
  // Same seams, same conditional-write discipline.
  const activeTaskJobRestoreDeps: ActiveTaskJobRestoreDeps = {
    getJob: (jobId) => jobService.get(jobId),
    unarchiveJob: (jobId) => jobService.unarchive(jobId),
    onRestored: (job) => eventBus.emit('job:change', job, 'updated'),
  };
  wireActiveTaskJobRestore(eventBus, activeTaskJobRestoreDeps);

  const jobActivityMonitor = new JobActivityMonitor({
    terminalManager: terminalSessionManager,
    jobService,
    // A chat-mode job's coder is a stream-json process with no terminal to
    // watch; its stream is the activity source instead.
    coderChats: claudeCodeSessionManager || codexChatSessionManager ? { forJob: coderChatForJob } : undefined,
    getConversationMessages: (channelId: string) => {
      return channelService.getConversationMessages(channelId);
    },
    onStatusChange: (jobId, status, summary, modality, reason) => {
      const updated = jobService.updateStatus(jobId, status as any, {
        statusSummary: summary,
        activeModality: modality,
      });
      if (updated) {
        eventBus.emit('job:change', updated, 'updated');

        // Always log the full reasoning to the server console for debugging.
        console.log(`[JobActivityMonitor] ${updated.status} ${reason}${summary ? ` — "${summary}"` : ''} (job=${jobId.slice(0, 8)})`);

        // Surface a clean status line in the job's AGENT CHAT — the
        // conversation surface (`messages` table, rendered by ToolAgentChat),
        // NOT the team chat channel (`chatChannelMessages`), which is a
        // different panel the user never sees while talking to the agent.
        // Posting to the wrong surface is exactly why these lines were
        // invisible before. The chat line is deliberately minimal — just the
        // friendly label (plus the summary on `completed`). The full transition
        // `reason` is monitor machinery and stays in the server console above;
        // it never goes on the user-facing surface. The helper dedupes on
        // genuine status transitions so pure modality flips (terminal→browser
        // while still "working") don't spam the chat.
        try {
          postAgentChatStatusLine(
            {
              channelService,
              emitAgentMessage: (channelId, message) => {
                eventBus.emit('agent:message', channelId, {
                  id: message.id,
                  role: message.role,
                  content: message.content,
                  senderId: message.senderId,
                  senderName: message.senderName,
                  seq: message.seq,
                  createdAt: message.createdAt,
                  metadata: message.metadata,
                });
              },
              lastChatStatusByJob,
            },
            {
              jobId,
              channelId: updated.channelId,
              status: updated.status,
              summary,
            },
          );
        } catch (err) {
          // Non-critical — don't break status updates if chat posting fails
        }

        // When a job resumes working, bring its linked ticket in line with what
        // the round has actually produced — see syncTicketToJobRound. Session
        // activity alone must not un-finish a ticket: the coder's trailing
        // wrap-up output after `ready-for-review` re-triggers 'working' here,
        // and the measurement is what tells that apart from real work.
        // Fire-and-forget: the helper swallows its own errors so an unhandled
        // rejection can't crash the process.
        if (status === 'working' && updated.todoId) {
          void syncTicketToJobRound(updated, 'working');
        }
        if (status === 'working' || status === 'completed') void followJobBranchOf(updated);

        // Bridge: when JobActivityMonitor autonomously flips a job to completed
        // (deterministic heuristics or haiku inference, NOT via the agent calling
        // task_update), advance the linked canonical task to `done` ("work
        // complete, awaiting review") so the BE emits the cross-server
        // notification. `needs_help` no longer forces a task status — the
        // lifecycle has no task-level "blocked" state; the job's own needs_help
        // indicator surfaces it. Monotonic: a task already at or past `done`
        // (reviewed/merged/deployed) is never downgraded — a racing tool-call or
        // the ready-for-review path may have advanced it further.
        if (status === 'completed' && updated.todoId) {
          const target: TodoStatus = 'done';
          // Resolve project context so the BE can snapshot a real
          // "<project> · <channel>" on the notification instead of the bare
          // tank_<...> id.
          const projectIdForJob = updated.projectId || null;
          const projectNameForJob = projectIdForJob
            ? (projectService.get(projectIdForJob)?.name ?? null)
            : null;
          void (async () => {
            try {
              const todo = await workspaceTaskReadService.get(updated.todoId!);
              if (!todo || !todo.canonicalTaskId) return;
              if (todoStatusRank(todo.status) >= todoStatusRank(target)) return; // already at/past target
              await canonicalTaskApi.updateTask(todo.canonicalTaskId, {
                status: target,
                workspaceProjectId: projectIdForJob,
                workspaceProjectName: projectNameForJob,
              });
              const refreshed = await workspaceTaskReadService.get(todo.id);
              if (refreshed) eventBus.emit('todo:change', refreshed, 'updated');
            } catch (error) {
              console.warn(`[Server] Failed to sync canonical task to ${target} for job ${jobId.slice(0, 8)}:`, error);
            }
          })();

          // Turn-end matters for two of the three cases: a SHIPPED ticket whose
          // round began and ended between two periodic observations is seen
          // here, and a reopen of ours whose round was thrown away is UNDONE
          // here. Only `done` stands down at turn-end — the completed→done sync
          // above owns that state. The rule itself stays in
          // resumedRoundTicketSync.ts rather than being half-encoded here.
          void syncTicketToJobRound(updated, 'completed');
        }

        // Emit agent-entity:change so client refreshes sidebar. Agent-less
        // jobs (QuickTask flow) have nothing to emit here.
        const entity = updated.agentId ? agentEntityService.get(updated.agentId) : null;
        if (entity) {
          eventBus.emit('agent-entity:change', entity, 'updated');
        }
      }
    },
    // A round announces itself once, when the job flips to `working` — before
    // it has written anything. Everything the ticket status depends on happens
    // AFTER that, so the question has to be re-asked while the session runs;
    // this is the seam that does it (throttled inside the monitor).
    onWorkingObservation: (jobId) => {
      const job = jobService.get(jobId);
      if (job?.todoId) void syncTicketToJobRound(job, 'working');
      if (job) void followJobBranchOf(job);
    },
    assessStall: (jobId, context) =>
      assessStall({ callHaiku, jobService, agentService }, jobId, context),
  });

  // Auto-track jobs on creation, sync monitor state on updates
  eventBus.on('job:change', (job, action) => {
    if (action === 'created') {
      jobActivityMonitor.track(job.id, job.channelId);
    } else if (action === 'deleted') {
      jobActivityMonitor.untrack(job.id);
      lastChatStatusByJob.delete(job.id);
    } else if (action === 'updated') {
      // Keep monitor in-memory state in sync with DB so it doesn't
      // overwrite externally-set statuses (e.g., AI calling job_status tool),
      // and pick the job back up when Resume or Unarchive returns one the
      // monitor had dropped (see JobActivityMonitor.reconcile).
      jobActivityMonitor.reconcile({ ...job, status: job.status as JobStatus });
    } else if (action === 'closed') {
      // The JobLifecycleService untracks a closed job; this syncStatus call is
      // a no-op once the entry is gone, and must not re-track it.
      jobActivityMonitor.syncStatus(job.id, job.status as JobStatus, job.statusSummary);
    }
  });

  // =========================================================================
  // Channel teardown + Job lifecycle services
  // Single source of truth for releasing a channel's runtime resources and
  // for closing/deleting jobs. Both job routes and channel routes route
  // through these so the cleanup paths cannot drift.
  // =========================================================================
  const channelTeardownService = new ChannelTeardownService({
    agentRunner: toolLoopRunner,
    terminalManager: terminalSessionManager,
    claudeChatSessions: claudeCodeSessionManager ?? undefined,
    codexChatSessions: codexChatSessionManager ?? undefined,
    openclawManager,
    mcpClientManager,
    eventBus,
  });

  // Guarded worktree removal, shared by the explicit delete endpoint and the
  // opt-in cleanup a session's end can request. `prPreviewService` is built
  // further down (it needs things that don't exist yet), so it's reached through
  // a closure — by the time any cleanup runs, startup is long finished.
  const jobWorktreeCleanup = new JobWorktreeCleanup({
    jobService,
    projectService,
    worktreeManager,
    projectRepoService,
    prPreviewService: {
      stopForJob: (jobId, reason, actor) => prPreviewService?.stopForJob(jobId, reason, actor),
    },
    eventBus,
  });

  // Worktree removal by branch — the Git tab's bulk delete and the Storage
  // section's cleanup, one code path. Same closure over prPreviewService as
  // the cleanup above, for the same reason.
  const projectWorktreeRemoval = new ProjectWorktreeRemoval({
    projectService,
    worktreeManager,
    jobService,
    prPreviewService: {
      stopForJob: (jobId, reason, actor) => prPreviewService?.stopForJob(jobId, reason, actor),
    },
    eventBus,
  });

  // The disk survey behind Server settings › Storage: every project's
  // worktrees (sizes and divergence from WorktreeMetricsService, never a walk
  // of its own), leftover folders under the worktree root, the toolchains'
  // caches, Docker's accounting. Held in memory; announced as storage:changed.
  const storageService = new StorageService({
    serverId: config.serverId,
    dataDir: config.dataDir,
    worktreeRoot: worktreeManager.worktreeRootDir(),
    homeDir: os.homedir(),
    tmpDir: process.env.TMPDIR ?? null,
    projectService,
    worktreeManager,
    worktreeMetricsService,
    jobService,
    todoService,
    taskReadService: workspaceTaskReadService,
    eventBus,
  });

  const memberCommitActivityService = new MemberCommitActivityService({
    serverId: config.serverId,
    projectService,
    worktreeManager,
    identities: memberDirectory,
  });

  const jobLifecycleService = new JobLifecycleService({
    jobService,
    channelService,
    channelTeardown: channelTeardownService,
    jobActivityMonitor,
    previewManager,
    terminalManager: terminalSessionManager,
    eventBus,
    worktreeCleanup: jobWorktreeCleanup,
    admission: jobAdmissionController,
  });

  // Reaper: closes the live session of jobs whose parent task has been deployed
  // for longer than the project's configured threshold, then archives the job.
  // Created after jobLifecycleService because it terminates sessions through it.
  const autoCloseDeployedJobsService = new AutoCloseDeployedJobsService({
    jobService,
    jobLifecycleService,
    projectService,
    canonicalTaskApi,
    eventBus,
    coderMidTurn: jobCoderMidTurn,
    serverId: config.serverId,
  });
  autoCloseDeployedJobsService.start();

  // One catch-up pass for the rule wired above. `todo:change` fires on a
  // CHANGE, so a task reopened before the rule existed — or while this
  // workspace was suspended — would keep its job hidden until something else
  // touched it. Off the boot path (the BE round-trip is not worth blocking
  // startup for) and bounded by the statuses the rule acts on.
  void (async () => {
    try {
      const tasks = await workspaceTaskReadService.list({ serverId: config.serverId });
      const restored = reconcileActiveTaskJobs(activeTaskJobRestoreDeps, tasks);
      if (restored > 0) {
        console.log(`[Startup] Restored ${restored} archived job(s) of tasks that are back in progress`);
      }
    } catch (error) {
      console.warn('[Startup] Active-task job reconciliation failed:', error);
    }
  })();

  // Track existing active jobs on startup, syncing actual DB status
  const activeJobs = jobService.listActive(config.serverId);
  for (const job of activeJobs) {
    // Track it and sync the actual DB status so the monitor doesn't default
    // everything to 'idle'.
    jobActivityMonitor.reconcile({ ...job, status: job.status as JobStatus });
  }

  // Recover jobs stuck in 'closing' (server crashed mid-teardown). Their
  // process-scoped resources died with the previous server, so we just
  // complete the state transition.
  const stuckClosing = jobService.listByStatus(config.serverId, 'closing');
  for (const job of stuckClosing) {
    jobLifecycleService.finishCloseFromCrash(job.id);
    console.log(`[Startup] Recovered stuck job ${job.id} from 'closing' → 'completed'`);
  }

  // NOTE: jobs stuck in 'queued' are recovered near the END of startup, once
  // every service their start descriptors resume through exists (the workflow
  // subsystem, the editor-chat service, and the widget coder launcher are all
  // wired below). See `jobAdmissionController.recoverQueuedJobs()` there.

  // Wire JobActivityMonitor callbacks into ToolLoopRunner (breaks creation-order dependency)
  (toolLoopRunner as any).deps.onDeclareRunning = (jobId: string, reason: string, heartbeatMs?: number) => {
    jobActivityMonitor.declareRunning(jobId, reason, heartbeatMs);
  };
  (toolLoopRunner as any).deps.onSetJobStatus = (jobId: string, status: string, summary: string) => {
    jobActivityMonitor.setStatusFromAgent(jobId, status as any, summary);
  };
  (toolLoopRunner as any).deps.onResetToolCount = (jobId: string) => {
    jobActivityMonitor.resetToolCount(jobId);
  };

  // Wire AI CLI detection → broadcast to clients for branded terminal indicators
  terminalSessionManager.on('cli-detected', (sessionId: string, cliName: string, cliIcon: string) => {
    const session = terminalSessionManager.getSession(sessionId);
    if (session) {
      wsServer?.broadcast({
        type: 'terminal:cli-detected',
        agentId: session.agentId,
        sessionId,
        cliName,
        cliIcon,
      }, 'agents');
    }
  });

  // Create agent summary service
  const summaryService = new AgentSummaryService({
    channelService,
    fileService,
    model: modelRouter,
  });

  // Whether someone owns the workspace, connected or not: their live session's
  // word, else the member directory's (an offline owner — the one who started a
  // job and closed the tab — is still the owner). @mentions, automations acting
  // as a person, and a job's deploy edits ask it.
  const isOwnerOf = createWorkspaceOwnerCheck({
    liveSessions: () => wsServer?.clients.values() ?? [],
    directory: memberDirectory,
  });
  const chatMentionNotifier = new ChatMentionNotifier({
    send: (input) => notificationSink.emitChatMentionNotification(input),
    canViewChannel: (userId, channelId) =>
      config.authMode === 'none' || roleService.hasPermission(config.serverId, userId, channelId, 'view_channel', isOwnerOf(userId)),
    projectName: (projectId) => projectService.get(projectId)?.name ?? null,
  });


  // Create group chat service
  const groupChatService = new GroupChatService({
    channelService,
    fileService,
    summaryService,
    model: modelRouter,
    getAuthToken: () => toolLoopRunner.getLatestAuthToken(),
    broadcast: (message: any, channel?: string) => {
      wsServer?.broadcast(message, channel as any);
    },
    startAgentWork: async (agentChannelId: string, prompt: string, authToken?: string, actingUserId?: string | null) => {
      await toolLoopRunner.run(agentChannelId, prompt, authToken, undefined, { actingUserId: actingUserId ?? null });
    },
    resumeAgentWork: async (agentChannelId: string, message: string, authToken?: string, options?: { silent?: boolean; actingUserId?: string | null }) => {
      await toolLoopRunner.resume(agentChannelId, message, authToken, undefined, { ...options, actingUserId: options?.actingUserId ?? null });
    },
    isPrivateAgent: (agentChannelId: string) => jobPrivacy.privateJobOf(agentChannelId) !== null,
    isAgentRunning: (agentChannelId: string) => {
      return toolLoopRunner.isRunning(agentChannelId);
    },
    hasActiveLoop: (agentChannelId: string) => {
      return toolLoopRunner.hasActiveLoop(agentChannelId);
    },
    canInteractWithAgent: (userId: string, agentId: string, categoryId?: string | null) => {
      if (config.authMode === 'none') return true;
      if (!config.serverId) return true;
      return roleService.hasAgentPermission(config.serverId, userId, agentId, 'interact_agent', isOwnerOf(userId), categoryId);
    },
  });

  // Wire group chat events via EventEmitter (replaces callback monkey-patching)
  toolLoopRunner.events.on('agent:response', (agentId: string, text: string) => {
    groupChatService.onAgentResponse(agentId, text);
  });
  toolLoopRunner.events.on('agent:done', (agentId: string) => {
    const agent = agentService.get(agentId);
    groupChatService.onAgentComplete(agentId, agent?.result ?? undefined);
    summaryService.regenerate(agentId).catch(() => {});
  });

  // ============================================================================
  // EventBus Subscribers — translate bus events into WebSocket broadcasts
  // ============================================================================

  // Entity CRUD broadcasts
  eventBus.on('agent:change', (agent, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'agent:deleted', agentId: agent.id }, 'agents');
      // Also broadcast channel:deleted so channelStore removes it from sidebar + channel agents
      wsServer.broadcast({ type: 'channel:deleted', channelId: agent.id }, 'agents');
    } else {
      wsServer.broadcast({ type: action === 'created' ? 'agent:created' : 'agent:updated', agent }, 'agents');

      // When a new agent is created, notify clients about its auto-links so
      // they can update their member lists in real-time — as ONE frame of ids.
      // The client already holds every channel object; sending the agent object
      // once per linked channel was ~1,001 frames and ~1.4 MB per client per
      // job creation on the dogfood workspace, each a store write.
      if (action === 'created') {
        // An agent IS a channel; the channel store only learns channels from
        // `channel:created`, so publish it there too (every other creation path
        // does) — the id-only membership frame below refers to it.
        const agentChannel = channelService.get(agent.id);
        if (agentChannel) wsServer.broadcast({ type: 'channel:created', channel: agentChannel }, 'agents');
        const linkedChatIds = channelService.getChannelsForAgent(agent.id);
        if (linkedChatIds.length > 0) {
          wsServer.broadcast({ type: 'channel:agent_added', channelIds: linkedChatIds, agentChannelIds: [agent.id] }, 'agents');
        }
      }
    }
  });

  eventBus.on('category:change', (category, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'category:deleted', categoryId: category.id } as any, 'agents');
    } else {
      wsServer.broadcast({ type: action === 'created' ? 'category:created' : 'category:updated', category } as any, 'agents');
    }
  });

  eventBus.on('group:change', (group, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'group:deleted', groupId: group.id }, 'agents');
    } else {
      wsServer.broadcast({ type: action === 'created' ? 'group:created' : 'group:updated', group }, 'agents');
    }
  });

  eventBus.on('channel:change', (channel, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'channel:deleted', channelId: channel.id }, 'agents');
    } else {
      wsServer.broadcast({ type: action === 'created' ? 'channel:created' : 'channel:updated', channel }, 'agents');
      // When a channel is created, broadcast its auto-linked agent membership
      // as one frame of ids (see the agent:change handler above for why).
      if (action === 'created') {
        if (channel.enabledFeatures.includes('agent')) {
          // New agent was auto-linked to all chat channels
          const linkedChatIds = channelService.getChannelsForAgent(channel.id);
          if (linkedChatIds.length > 0) {
            wsServer.broadcast({ type: 'channel:agent_added', channelIds: linkedChatIds, agentChannelIds: [channel.id] }, 'agents');
          }
        } else if (channel.enabledFeatures.includes('chat')) {
          // New chat channel had all agents auto-linked to it
          const agentIds = channelService.getAgentIdsInChannel(channel.id);
          if (agentIds.length > 0) {
            wsServer.broadcast({ type: 'channel:agent_added', channelIds: [channel.id], agentChannelIds: agentIds }, 'agents');
          }
        }
      }
    }
  });

  eventBus.on('chat-channel:change', (channel, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'chat:channel_deleted', channelId: channel.id } as any, 'chat');
    } else if (action === 'updated') {
      wsServer.broadcast({ type: 'chat:channel_updated', channel } as any, 'chat');
    } else {
      wsServer.broadcast({ type: 'chat:channel_created', channel } as any, 'chat');
    }
  });

  eventBus.on('role:change', (role, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'role:deleted', roleId: role.id } as any, 'chat');
    } else {
      wsServer.broadcast({ type: `role:${action}`, role } as any, 'chat');
    }
  });

  eventBus.on('role:assignment', (userId, roleId, action) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: `role:user_${action}`, userId, roleId } as any, 'chat');
  });

  eventBus.on('role:pending-change', () => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'role:pending_changed' } as any, 'chat');
  });

  // Redesign entity events
  eventBus.on('project:change', (project, action) => {
    if (wsServer) {
      if (action === 'deleted') {
        wsServer.broadcast({ type: 'tank:deleted', tankId: project.id } as any, 'projects');
      } else {
        wsServer.broadcast({ type: `tank:${action}`, tank: project } as any, 'projects');
      }
    }
  });

  // Per-project filesystem sandbox state changes — broadcast to all clients
  // so SandboxSection re-fetches and reflects the current allowlist.
  eventBus.on('project:sandbox-changed', (state) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'project:sandbox-changed', projectId: state.projectId, state } as any, 'projects');
  });

  // Per-project worktree access rules changes — broadcast to all clients so
  // the worktree-rules UI re-fetches and reflects the current deny-glob config.
  eventBus.on('project:worktree-rules-changed', (state) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'project:worktree-rules-changed', projectId: state.projectId, state } as any, 'projects');
  });

  // Deploy run lifecycle — broadcast so the Deploy tab's history/log update live
  // for every viewer of the project (not just the user who triggered it).
  eventBus.on('deploy:update', ({ projectId, record }) => {
    if (!wsServer) return;
    // Deploy records carry commands, logs, and branches — gated on
    // manage_project by the HTTP /deploy/history route (see deploy.ts).
    // Since every authenticated client now subscribes to 'projects', the
    // WS fan-out must enforce the same gate or it leaks the HTTP-only data.
    wsServer.broadcastToPermitted({ type: 'deploy:update', projectId, record } as any, 'manage_project', 'projects');
  });

  eventBus.on('agent-entity:change', (entity, action) => {
    if (wsServer) {
      if (action === 'deleted') {
        wsServer.broadcast({ type: 'agent-entity:deleted', entityId: entity.id } as any, 'agents');
      } else {
        wsServer.broadcast({ type: `agent-entity:${action}`, entity } as any, 'agents');
      }
    }
    // A built-in agent was deleted: another takes its place before anything needs it.
    if (action === 'deleted') {
      for (const created of builtInAgents().created) eventBus.emit('agent-entity:change', created, 'created');
    }
  });

  eventBus.on('todo:change', (todo, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'todo:deleted', todoId: todo.id } as any, 'todos');
    } else {
      wsServer.broadcast({ type: `todo:${action}`, todo } as any, 'todos');
    }
  });

  eventBus.on('activity:created', (entry) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'activity:created', entry } as any, 'todos');
  });

  eventBus.on('activity:deleted', (entryId, todoId) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'activity:deleted', entryId, todoId } as any, 'todos');
  });

  eventBus.on('job:change', (job, action) => {
    if (!wsServer) return;
    if (action === 'deleted') {
      wsServer.broadcast({ type: 'job:deleted', jobId: job.id } as any, 'jobs');
    } else {
      wsServer.broadcast({ type: `job:${action}`, job } as any, 'jobs');
    }
  });

  // Auto-audit hook: a job reaching 'completed' (autonomously via the activity
  // monitor, via the agent's task tool, or via user close) may have an open PR
  // on its branch — audit it when the project opted in.
  eventBus.on('job:change', (job, action) => {
    if (!prAuditService) return;
    if (action === 'updated' || action === 'closed') prAuditService.maybeAuditForJob(job);
    // A deleted job must be cleared from every audit that names it, or the
    // dangling id travels through the cloud mirror to the Home cockpit as a
    // "View job" link to a session that no longer exists. detachJob emits each
    // cleared audit, so the pr-audit:change listener below pushes the update.
    else if (action === 'deleted') prAuditService.detachJob(job.id);
  });

  // PR audit lifecycle → clients (badge updates in the Pull Requests tab).
  // Piggybacks on the 'jobs' subscription channel like workflow events do.
  // Mirror an audit to the cloud so the Home cockpit shows the chip
  // cross-server without a live workspace call. Fire-and-forget.
  const pushAuditToCloud = (audit: PrAudit) => {
    if (!canonicalTaskApi?.syncAudit || !audit.projectId) return;
    void canonicalTaskApi
      .syncAudit({
        workspaceProjectId: audit.projectId,
        prNumber: audit.prNumber,
        status: audit.status,
        verdict: audit.verdict,
        issueCount: audit.issues.length,
        summary: audit.summary,
        jobId: audit.jobId,
        headSha: audit.headSha ?? null,
        updatedAt: audit.updatedAt,
      })
      .catch((err) => console.warn('[pr-audit] cloud mirror push failed:', err));
  };

  eventBus.on('pr-audit:change', (audit) => {
    if (wsServer) wsServer.broadcast({ type: 'pr-audit:updated', audit } as any, 'jobs');
    pushAuditToCloud(audit);
  });

  // Boot-time backfill: push every stored audit up once, so a restart/deploy
  // populates the cloud mirror for PRs audited before this shipped (the
  // event stream only carries future changes). Same recovery role as
  // ProjectMirrorPush.pushNow() on boot.
  if (prAuditService) {
    void (async () => {
      // BEFORE the push, not after. A 'running'/'fixing' row is a promise the
      // previous process took with it; reconciliation repairs it silently, so if
      // the backfill ran first it would mirror the stranded state up to the cloud
      // and nothing would ever correct it there — the workspace badge would clear
      // on the next refetch while Home kept spinning "Fixing…". Repair local
      // truth, then mirror it.
      //
      // Its OWN try: the backfill is the pre-existing recovery and must still run
      // even if reconciliation throws. Sharing one would let a DB hiccup in the
      // repair silently cancel the mirror push for every audit on the server.
      try {
        await prAuditService.reconcileStrandedAudits();
      } catch (err) {
        console.warn('[pr-audit] startup reconciliation failed:', err);
      }
      try {
        for (const project of projectService.list(config.serverId)) {
          for (const audit of prAuditService.listForProject(project.id)) {
            // Heal audits whose job was deleted before the delete→detachJob
            // hook existed (or while it was missed): detach instead of pushing
            // the stale row — detachJob emits, and the pr-audit:change listener
            // above pushes each cleared audit to the mirror.
            if (audit.jobId && !jobService.get(audit.jobId)) {
              prAuditService.detachJob(audit.jobId);
              continue;
            }
            pushAuditToCloud(audit);
          }
        }
      } catch (err) {
        console.warn('[pr-audit] boot backfill failed:', err);
      }
    })();
  }

  // PR linked to a job's branch (pushed by the BE) → clients, so the "PR #N"
  // chip appears live without a refresh. Piggybacks on the 'jobs' channel.
  // Also tears down any active PR preview when the PR leaves the open state
  // (merged, closed) — prPreviewService is constructed before createHttpServer
  // so it is always in scope by the time any pr:linked event fires.
  eventBus.on('pr:linked', (payload) => {
    // Tear down the preview of a PR that is no longer open. Prefer the exact
    // job identity: `payload.projectId` is `job?.projectId ?? ''` from a
    // workspace-wide branch lookup (internal-pr-linked.ts), so with duplicate
    // branch names across projects it can name the wrong project — and both a
    // branch-only match (which would kill an unrelated project's preview) and
    // a wrong-project match (which would kill nothing) are worse than matching
    // the job that actually owns the slot. If the webhook resolved no job at
    // all there is no preview to stop, since start() requires one.
    if (payload.state !== 'open') {
      if (payload.jobId) {
        prPreviewService.stopForJob(payload.jobId, 'pr_closed');
      } else if (payload.projectId) {
        prPreviewService.stopForBranch(payload.projectId, payload.branch, 'pr_closed');
      }
    }
    if (!wsServer) return;
    console.log(`[pr-linked] broadcasting pr:linked PR #${payload.number} branch ${payload.branch} on 'jobs' channel`);
    wsServer.broadcast({ type: 'pr:linked', ...payload } as any, 'jobs');
  });

  // A merge started or ended. Broadcast so every viewer's Merge button agrees —
  // including the ones that never clicked, and the one that reloaded mid-merge.
  eventBus.on('pr-merge:change', (payload) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'pr-merge:change', ...payload } as any, 'jobs');
  });

  // A ref the server moved may have changed these branches' merge signals. Drop
  // the server's own memoised statuses first (they're keyed on ref SHAs, so this
  // is belt-and-braces), then tell clients to revalidate what they're tracking.
  // Piggybacks on the 'jobs' channel like the other PR events.
  eventBus.on('branch-status:invalidated', (payload) => {
    projectRepoService.invalidateBranchStatuses(payload.projectId, payload.branches);
    if (!wsServer) return;
    wsServer.broadcast({ type: 'branch-status:invalidated', ...payload } as any, 'jobs');
  });

  // The local base branch followed (or failed to follow) a move on GitHub that
  // no client initiated. Piggybacks on the 'jobs' channel like the other repo
  // events; the client raises the same feedback a UI merge's sync result gets.
  eventBus.on('base-branch:synced', (payload) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'base-branch:synced', ...payload } as any, 'jobs');
  });

  // A worktree's size or base divergence finished measuring in the background.
  // The Git tab's worktree list rendered that row as pending; this fills it in.
  // Piggybacks on the 'jobs' channel like the other repo events.
  eventBus.on('worktree-metrics:updated', (payload) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'worktree-metrics:updated', ...payload } as any, 'jobs');
  });

  // The Claude account pool moved. Coarse, like storage: the Claude accounts
  // page refetches its permission-gated snapshot.
  eventBus.on('claude-accounts:changed', (payload) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'claude-accounts:changed', ...payload } as any, 'jobs');
  });

  // A storage survey finished. Coarse: the Storage page refetches GET /api/storage.
  // Piggybacks on the 'jobs' channel like the other repo events.
  eventBus.on('storage:changed', (payload) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'storage:changed', ...payload } as any, 'jobs');
  });

  // NOTE: deliberately NOT bridged from `pr:linked`. Linking (or resolving) a PR
  // moves no local ref, so the workspace's git has nothing to recompute — and the
  // resulting invalidation would make clients re-read GitHub's PR list, which
  // routinely lags the push and would flip a just-merged chip back to "open".
  // The events that DO move refs — an in-app merge, a worktree deletion — emit
  // the invalidation themselves, from the routes that performed them.

  // PR preview lifecycle → clients (Preview buttons in PRs tab / JobView).
  eventBus.on('pr-preview:status', (payload) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'pr-preview:status', ...payload } as any, 'jobs');
  });

  // Workflow engine events — piggyback on the 'jobs' subscription channel so
  // clients already subscribed to jobs receive workflow run/step events too.
  eventBus.on('workflow:event', (_jobId, event) => {
    if (!wsServer) return;
    wsServer.broadcast(event as any, 'jobs');
  });

  eventBus.on('chat:message', (channelId, message) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'chat:message', channelId, message } as any, 'chat');

    // The agent template-editor chat reuses ToolAgentChat, which renders the
    // agent-conversation store keyed by channel id and listens on the
    // `agent:message` stream — not `chat:message`. Bridge the editor
    // channel's messages (user + assistant, incl. approval-prompt metadata)
    // into that stream so they appear live. History is served by the
    // GET /api/agents/:id/messages agent-edit branch. (PK+type lookup per
    // chat message — human-paced volume, indexed, negligible.)
    if (chatChannelService.getAgentEditChannel(channelId)) {
      const conv = editorChatMessageToConversation(message);
      eventBus.emit('agent:message', channelId, {
        role: conv.role,
        content: conv.content,
        senderId: message.userId,
        senderName: message.userName,
        ...(conv.metadata ? { metadata: conv.metadata } : {}),
      });
    }
  });

  eventBus.on('agentWorkflow.updated', (agentEntityId, version, channelId) => {
    if (!wsServer) return;
    wsServer.broadcast({ type: 'agentWorkflow:updated', agentEntityId, version, channelId } as any, 'chat');
  });

  eventBus.on('jobWorkflow.updated', (jobId, updatedAt, channelId) => {
    if (!wsServer) return;
    // The coder the graph now declares rides along: a job-scoped design run
    // or a coder switch (POST /jobs/:id/coder) can change which coder runs
    // in which terminal, and the pane's Terminal/Chat switch reads exactly
    // this (it was seeded from /api/init's `coderTerminals` and would
    // otherwise keep the old answer until a reload). `workflowSubsystem` is
    // built further down in this boot; the listener only runs once it is.
    let coderTerminal: ReturnType<typeof jobCoderTerminal> = null;
    try {
      coderTerminal = jobCoderTerminal({ workflowSubsystem }, jobId);
    } catch {
      // Emitted before the subsystem exists (boot): the frame says nothing
      // about the coder rather than nothing at all.
    }
    wsServer.broadcast({ type: 'jobWorkflow:updated', jobId, updatedAt, channelId, coderTerminal } as any, 'jobs');
  });

  // M8 D20: forward channel-active-goal changes to clients so the
  // `ActiveGoalBanner` updates in real time. Broadcast over the `chat`
  // channel because the banner sits in the chat surface and clients
  // subscribed to chat already have the relevant context.
  eventBus.on('agent:active_goal', (payload) => {
    if (!wsServer) return;
    wsServer.broadcast(
      { type: 'agent:active_goal', channelId: payload.channelId, goal: payload.goal } as any,
      'chat',
    );
  });

  eventBus.on('instance:created', (agentId, instance) => {
    console.log(`[Server] Broadcasting instance:created for agent ${agentId}:`, instance);
    if (!wsServer) {
      console.log(`[Server] No wsServer - cannot broadcast instance:created`);
      return;
    }
    wsServer.broadcast({
      type: 'instance:created',
      agentId,
      instance,
    } as any, 'agents');
  });

  eventBus.on('instance:closed', (agentId, instanceId) => {
    if (!wsServer) return;
    wsServer.broadcast({
      type: 'instance:closed',
      agentId,
      instanceId,
    } as any, 'agents');
  });

  eventBus.on('instance:stateChanged', (agentId, instanceId, state) => {
    if (!wsServer) return;
    wsServer.broadcast({
      type: 'instance:stateChanged',
      agentId,
      instanceId,
      state,
    } as any, 'agents');
  });

  // Agent execution event broadcasts (Chain C: ToolLoop)
  eventBus.on('agent:chunk', (agentId, chunk) => {
    activityMonitor.onActivity(agentId);

    // Stamp chat output for job-level activity tracking
    const chunkJobId = toolLoopRunner.getActiveJobId(agentId);
    if (chunkJobId) {
      jobActivityMonitor.onChatOutput(chunkJobId);
    }
    wsServer?.broadcast({ type: 'stream:chunk', agentId, chunk }, 'agents');
  });

  eventBus.on('agent:tool-start', (agentId, tool) => {
    activityMonitor.onActivity(agentId);
    // Stamp job-level tool activity so JobActivityMonitor knows tools are executing
    const toolJobId = toolLoopRunner.getActiveJobId(agentId);
    if (toolJobId) {
      jobActivityMonitor.onToolStart(toolJobId, tool.name);
    }
    const msg: ServerMessage = { type: 'tool:start', agentId, tool };
    wsServer?.broadcast(msg, 'agents');
  });

  eventBus.on('agent:tool-end', (agentId, tool, result) => {
    activityMonitor.onActivity(agentId);
    // Stamp job-level tool activity
    const toolEndJobId = toolLoopRunner.getActiveJobId(agentId);
    if (toolEndJobId) {
      jobActivityMonitor.onToolEnd(toolEndJobId, tool.name);
    }
    const msg: ServerMessage = {
      type: 'tool:end',
      agentId,
      tool,
      result: {
        success: result.success,
        error: result.error,
        output: result.output,
        exitCode: result.exitCode,
        waitingForUser: result.waitingForUser,
        completed: result.completed,
        summary: result.summary,
      },
    };
    wsServer?.broadcast(msg, 'agents');

    // If tool result contains a choice request, emit as a message
    if (result.choiceRequest) {
      const choiceMsg: ServerMessage = {
        type: 'agent:message',
        agentId,
        message: {
          id: `msg_${Date.now()}`,
          role: 'assistant',
          content: result.choiceRequest.question || 'Please make a selection',
          createdAt: new Date().toISOString(),
          choiceRequest: result.choiceRequest,
        } as any, // Extended message with choiceRequest
      };
      wsServer?.broadcast(choiceMsg, 'agents');
    }
  });

  eventBus.on('agent:server-tool', (agentId, toolName, input, result) => {
    const msg: ServerMessage = { type: 'server_tool:used', agentId, toolName, input, result };
    wsServer?.broadcast(msg, 'agents');
  });

  eventBus.on('agent:thinking', (agentId, text, costCents, inputTokens, outputTokens) => {
    activityMonitor.onActivity(agentId);
    const clientCount = wsServer?.clients?.size || 0;
    console.log(`[BROADCAST] claude:thinking to ${clientCount} clients | agent=${agentId} | text="${text?.substring(0, 50)}..." | cost=${costCents ?? 'n/a'} | tokens=${inputTokens ?? '?'}/${outputTokens ?? '?'}`);
    const msg: any = { type: 'claude:thinking', agentId, text, ...(costCents !== undefined ? { costCents } : {}), ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}) };
    wsServer?.broadcast(msg, 'agents');
  });

  eventBus.on('agent:response', (agentId, text, costCents, inputTokens, outputTokens) => {
    activityMonitor.onActivity(agentId);
    const clientCount = wsServer?.clients?.size || 0;
    console.log(`[BROADCAST] claude:response to ${clientCount} clients | agent=${agentId} | text="${text?.substring(0, 50)}..." | cost=${costCents ?? 'n/a'} | tokens=${inputTokens ?? '?'}/${outputTokens ?? '?'}`);
    const msg: any = { type: 'claude:response', agentId, text, ...(costCents !== undefined ? { costCents } : {}), ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}) };
    wsServer?.broadcast(msg, 'agents');
  });

  eventBus.on('agent:message', (agentId, message, excludeSenderId) => {
    activityMonitor.onActivity(agentId);

    // Surface metadata-carried interactive blobs (choiceRequest,
    // questionsBatch) at the top level too — the client's WS handler reads
    // data.message.choiceRequest / data.message.questionsBatch directly
    // (agentStore.ts), not data.message.metadata.*.
    // History-load via getConversationMessages already spreads metadata at
    // the client side, so this only needs to bridge the live-push path.
    const choiceRequest = (message.metadata as { choiceRequest?: unknown } | undefined)?.choiceRequest;
    const questionsBatch = (message.metadata as { questionsBatch?: unknown } | undefined)?.questionsBatch;

    const msg: ServerMessage = {
      type: 'agent:message',
      agentId,
      message: {
        // Prefer the persisted id/seq/createdAt when the emitter wrote the
        // message first (operator subsystem); legacy emitters omit them and
        // we synthesize. The real id lets the client key messages stably and
        // apply later `agent:message_updated` patches in place.
        id: message.id ?? `msg_${Date.now()}`,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt ?? new Date().toISOString(),
        ...(message.seq !== undefined ? { seq: message.seq } : {}),
        senderId: message.senderId,
        senderName: message.senderName,
        ...(message.metadata ? { metadata: message.metadata } : {}),
        ...(choiceRequest ? { choiceRequest } : {}),
        ...(questionsBatch ? { questionsBatch } : {}),
      } as any,
    };
    // For user messages, exclude the sender to prevent echo.
    // Assistant + system messages go to everyone.
    wsServer?.broadcast(msg, 'agents', excludeSenderId);
  });

  // In-place update of an already-posted conversation message (operator
  // tool-activity line transitioning running → result, etc.). The client
  // locates the message by `id` and re-renders it without a refetch.
  eventBus.on('agent:message_updated', (agentId, message) => {
    activityMonitor.onActivity(agentId);
    const msg: ServerMessage = {
      type: 'agent:message_updated',
      agentId,
      message: {
        id: message.id,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt ?? new Date().toISOString(),
        ...(message.seq !== undefined ? { seq: message.seq } : {}),
        senderId: message.senderId,
        senderName: message.senderName,
        ...(message.metadata ? { metadata: message.metadata } : {}),
      } as any,
    };
    wsServer?.broadcast(msg, 'agents');
  });

  eventBus.on('agent:state-change', (agentId, state, data) => {
    if (state === 'running') {
      // Immediately transition to 'working' — don't wait for ActivityMonitor's 15s threshold
      activityMonitor.onExecutionStarted(agentId);
    } else if (state === 'waiting_for_user') {
      const d = data as { question: string; reason?: string };
      const msg: ServerMessage = { type: 'state:waiting_for_user', agentId, question: d.question, reason: d.reason };
      wsServer?.broadcast(msg, 'agents');
      // end_turn (no question, no reason): agent finished talking — transition to idle
      // and block passive terminal output from re-triggering 'working'.
      // stop_chat (no question, WITH reason): agent delegated to a subprocess — transition
      // to idle via onDelegated (which allows terminal activity to re-trigger 'working').
      console.log(`[Server] waiting_for_user: agentId=${agentId.slice(0, 12)}, question=${!!d.question}, reason=${JSON.stringify(d.reason)}`);
      if (!d.question && !d.reason) {
        activityMonitor.onTurnEnded(agentId);
      } else if (!d.question && d.reason) {
        // stop_chat: transition to idle now, but allow terminal subprocess to re-trigger working
        activityMonitor.onDelegated(agentId);
      }
    } else if (state === 'waiting_for_choice') {
      const d = data as { question: string; options: string[]; context?: string; allowCustom: boolean };
      const msg: ServerMessage = { type: 'state:waiting_for_choice', agentId, ...d };
      wsServer?.broadcast(msg, 'agents');
    } else if (state === 'complete') {
      const d = data as { summary: string };
      const msg: ServerMessage = { type: 'state:complete', agentId, summary: d.summary };
      wsServer?.broadcast(msg, 'agents');
      activityMonitor.onCompleted(agentId, d.summary || null);
    } else if (state === 'error') {
      const d = data as { error: string };
      const msg: ServerMessage = { type: 'state:error', agentId, error: d.error };
      wsServer?.broadcast(msg, 'agents');
    } else if (state === 'usage_limit') {
      const d = data as {
        code: 'INSUFFICIENT_CREDITS' | 'PAYMENT_PAST_DUE' | 'NO_SUBSCRIPTION';
        message: string;
        balanceCents: number;
        plan: string;
        hasPaymentMethod: boolean;
        periodEnd: string;
        graceEndsAt?: string | null;
        fix?: 'add_credit' | 'update_card' | 'add_card' | 'raise_limit' | 'wait_for_refill' | null;
      };
      const msg: ServerMessage = {
        type: 'state:usage_limit',
        agentId,
        code: d.code,
        message: d.message,
        balanceCents: d.balanceCents,
        plan: d.plan,
        hasPaymentMethod: d.hasPaymentMethod,
        periodEnd: d.periodEnd,
        graceEndsAt: d.graceEndsAt ?? null,
        fix: d.fix ?? null,
      };
      wsServer?.broadcast(msg, 'agents');
    }
    // Also update agent status
    const agent = agentService.get(agentId);
    if (agent) wsServer?.broadcast({ type: 'agent:updated', agent }, 'agents');
  });

  eventBus.on('agent:done', (agentId) => {
    const agent = agentService.get(agentId);
    if (agent) wsServer?.broadcast({ type: 'agent:updated', agent }, 'agents');
  });

  eventBus.on('agent:error', (agentId, error) => {
    console.error(`[ToolLoopRunner] ${agentId}: ${error}`);
    const agent = agentService.get(agentId);
    if (agent) wsServer?.broadcast({ type: 'agent:updated', agent }, 'agents');
  });

  // Wire the workflow subsystem (WORKFLOWS_V1 flag-gated). Routes are mounted
  // inside createHttpServer: CRUD routes on the auth-protected api sub-app,
  // webhook + cron-fire on the root app.
  // Wire the workflow subsystem. The V1.5 tool-execution path for the Agent
  // node needs the same deps the chat ToolLoopRunner uses, plus the activity-
  // monitor callbacks already attached to toolLoopRunner.deps above. We pull
  // those off the runner so workflow Agent runs honour the same job_status
  // and declare-running semantics as chat-driven runs.
  const tlrDeps = (toolLoopRunner as unknown as { deps: { onDeclareRunning?: any; onSetJobStatus?: any } }).deps;
  // Who holds and fires schedules (cloud: RunHQ's API; Community: this process).
  const scheduler = edition.createScheduler(editionBoot);
  const workflowSubsystem = wireWorkflowSubsystem({
    db,
    config,
    ...(scheduler ? { scheduler } : {}),
    agentEntities: agentEntityService,
    jobService,
    projectService,
    worktreeManager,
    eventBus,
    todoService,
    canonicalTaskApi,
    terminalManager: terminalSessionManager,
    claudeCodeManager: claudeCodeSessionManager,
    codexChatManager: codexChatSessionManager,
    coderConfinement: (jobId, agentId) => {
      const job = jobService.get(jobId);
      return job ? coderSandbox.confinementFor(agentId, job.projectId, job.id) : null;
    },
    jobEnv: coderJobEnv,
    // A chat-owned Codex coder runs on its project's coder gateway, like a terminal one (its env).
    codexConfig: coderGatewayHooks.codexConfig,
    codexGateway: coderGatewayHooks.codexGateway,
    channelService,
    // V1.5 agent-loop dependencies — enables real tool execution in workflow
    // Agent nodes. Without these, workflow Agents fall back to single-call mode.
    agentService,
    serverSettingsService,
    terminalService,
    fileService,
    sshService,
    mcpClientManager,
    onDeclareRunning: tlrDeps.onDeclareRunning,
    onSetJobStatus: tlrDeps.onSetJobStatus,
    // Fallback when WORKFLOWS_SERVICE_AUTH_TOKEN isn't provisioned (the current
    // state of every Fly machine). Mirrors the legacy agent path's reliance on
    // ToolLoopRunner-cached user tokens.
    getLatestUserAuthToken: () => toolLoopRunner.getLatestAuthToken(),
    // Secret variables — enables the engine to resolve {{secret.*}} placeholders
    // and inject project-scoped secrets into node execution.
    projectSecretsService,
    // Deny-glob guard (Task 12) — File node + its agentic file_* tools, plus
    // every agentic-mode ServerToolExecutor this subsystem constructs.
    worktreeAccessGuard,
    // Option B — route confined workflow-agent file tools through bwrap.
    sandboxedFileOps,
  });
  // Every way into a job's run (a start, a message into its loop, a cancel) asks who acts: a private browser job is its
  // member's alone, and RunHQ itself (the monitor's reflection, a cron, a webhook, a follow-up) acts on none. Set
  // before anything can enqueue.
  workflowSubsystem?.engine.setActGuard(jobPrivacy);

  // Automatic GitHub follow-ups: when a project opts in, a failing PR audit
  // auto-starts the fix and a branch that finishes conflicting with its base
  // auto-starts a conflict resolution — the same coder dispatch the manual
  // buttons perform, so it needs the workflow subsystem (triggerRouter) to drive
  // a coder. Both behaviors default OFF; opted-out projects see no change.
  const followupActivityRecorder = createFollowupActivityRecorder({
    executionStates: todoService,
    canonicalTaskApi,
    eventBus,
  });
  const autoGithubFollowupService = workflowSubsystem && prAuditService
    ? new AutoGithubFollowupService({
      serverId: config.serverId,
      privacy: jobPrivacy,
      coderMidTurn: jobCoderMidTurn,
      jobService,
      channelService,
      todoService,
      eventBus,
      triggerRouter: workflowSubsystem.triggerRouter,
      workflowSvc: workflowSubsystem.workflowSvc,
      projectService,
      projectRepoService,
      prAuditService,
      // Lets a base-moved sweep limit itself to branches with an OPEN PR, instead
      // of reopening coders on every stale branch a merge made conflict.
      github,
      // Log every automatic fix / conflict-resolution / base sync to the ticket ACTIVITY feed.
      activityRecorder: followupActivityRecorder,
    })
    : null;
  autoGithubFollowupService?.start();

  // Auto-merge: a finished job's pull request merges itself once it is ready
  // (job at rest, task done, PR out of draft, audit passed when audits are on).
  // Uses the Merge button's own executor, so it needs the GitHub client; the
  // follow-ups it relies on for conflicts/findings/local base live above.
  const autoMergeService = github && projectRepoService
    ? new AutoMergeService({
      serverId: config.serverId,
      coderMidTurn: jobCoderMidTurn,
      // Conflicts holding a merge are auto-resolve's: asked directly, since a
      // job that settled without a completion event never brings it there.
      resolveConflicts: autoGithubFollowupService
        ? (job, baseBranch) => autoGithubFollowupService.resolveConflictsFor(job, baseBranch)
        : null,
      // A finished round's PR left in draft (GitHub failed the promotion
      // ready-for-review asked for): ask again, exactly as that route does.
      markPullRequestReady: async (job, todo) => {
        if (!todo.canonicalTaskId) throw new Error('the task has no canonical id');
        let result: PrOpenResult | null = null;
        await canonicalTaskApi.updateTask(todo.canonicalTaskId, {
          status: 'done',
          readyForReview: true,
          readyForReviewBranch: job.gitBranch ?? null,
          workspaceProjectId: job.projectId || null,
          workspaceProjectName: (job.projectId ? projectService.get(job.projectId)?.name : null) ?? null,
        }, { onPrResult: (r) => { result = r; } });
        const outcome = result as PrOpenResult | null;
        if (outcome?.status === 'error') throw new Error(outcome.message);
        if (outcome?.status === 'skipped') throw new Error(outcome.reason);
      },
      // A round it handed back: the "Ready for review" its `done` held back.
      announceReadyForReview: async (job) => {
        const canonicalTaskId = job.todoId ? todoService.getCanonicalTaskExecutionState(job.todoId)?.canonicalTaskId : null;
        if (!canonicalTaskId) throw new Error('the job has no canonical task');
        await canonicalTaskApi.announceReadyForReview(
          canonicalTaskId,
          (job.projectId ? projectService.get(job.projectId)?.name : null) ?? null,
        );
      },
      privacy: jobPrivacy,
      projectService,
      jobService,
      taskReadService: workspaceTaskReadService,
      prAuditService,
      projectRepoService,
      github,
      prMergeRegistry,
      eventBus,
      todoService,
      activityRecorder: followupActivityRecorder,
    })
    : null;
  autoMergeService?.start();
  // A ready task whose job auto-merge will merge says nothing until it merges
  // ("Completed") or is handed back ("Ready for review").
  if (autoMergeService) {
    canonicalTaskApi.setAutoMergingResolver((jobId) => {
      const job = jobService.get(jobId);
      return !!job && autoMergeService.takesOver(job);
    });
  }
  // What it concludes reaches every viewer: the job header says what auto-merge
  // is waiting for (the audit, a fix round, GitHub) from the server's own word.
  eventBus.on('auto-merge:status', (status) => {
    wsServer?.broadcast({ type: 'auto-merge:status', status }, 'jobs');
  });

  // Deploy after merging: work landing on the branch a project's chosen
  // environment deploys schedules a deploy of it, bundling every landing that
  // arrives before it runs. The scheduled deploy is a one-shot in the
  // edition's scheduler (cloud: mirrored to RunHQ's API so it wakes a
  // suspended machine; Community: LocalScheduler) — the same scheduler as
  // workflow crons and chat schedules. Without one it fires while awake only.
  const deployCronSync = workflowSubsystem?.cronSync;
  const autoDeployService = new AutoDeployService({
    serverId: config.serverId,
    projectService,
    deployService,
    eventBus,
    // A merged branch whose task is Fix failed deploys' latest fix redeploys the
    // environment whose deploy failed, at once (AutoDeployService.onTestFixLanded).
    testFixEnvironmentFor: (projectId, branch) => {
      const project = projectService.get(projectId);
      const job = jobService.getByGitBranch(config.serverId, branch);
      if (!project || job?.projectId !== projectId) return null;
      // Deploy until it works' own job redeploys the same way, at once.
      return testFixEnvironmentOf(project, job.todoId) ?? activeDeployFixLoopOfTask(project, job.todoId)?.environmentId ?? null;
    },
    wake: deployCronSync
      ? {
          set: (projectId, dueAt) => {
            try {
              deployCronSync.scheduleSync(
                { kind: 'project', projectId },
                // A project has no workflow graph — the same synthetic 0 chats use.
                0,
                dueAt === null ? [] : [{ triggerNodeId: 'scheduled-deploy', runAt: new Date(dueAt).toISOString(), oneShot: true }],
              );
            } catch (err) {
              console.error(`[auto-deploy] could not schedule ${projectId}'s deploy:`, err);
            }
          },
        }
      : null,
  });
  autoDeployService.start();

  // Forward workflow engine events to WebSocket clients.
  if (workflowSubsystem) {
    eventBus.on('workflow:event', (jobId, event) => {
      wsServer?.broadcast({ type: 'workflow:event', jobId, event } as any, 'agents');
    });

    // Wire the engine into JobActivityMonitor so stall detection can inject
    // a [REFLECTION:STALL] message into the job's active workflow loop (the
    // monitor is constructed before the workflow subsystem boots).
    jobActivityMonitor.setEngine(workflowSubsystem.engine);

    // Wire trigger router into JobCreator so job-started triggers fire on creation.
    jobCreator.setTriggerRouter(workflowSubsystem.triggerRouter);
    // Wire workflow service so JobCreator can fork the agent's master into
    // a per-job copy at creation time (so the Graph tab has data without
    // requiring a workflow trigger to fire first).
    jobCreator.setWorkflowService(workflowSubsystem.workflowSvc);
  }

  // ---------------------------------------------------------------------------
  // Chat automations — what an agent chat is waiting for.
  //
  // A TRIGGER waits on this server's own event bus (see the watcher below). A
  // SCHEDULE is held by the edition's scheduler — the SAME one the workflow
  // cron triggers use (cloud: mirrored into RunHQ's API, because a cloud
  // machine suspends when idle and nobody is here at 9am to fire it;
  // Community: LocalScheduler, in this process). One scheduler means one
  // debounce map per owner, so a burst of edits to one chat collapses into a
  // single replace.
  //
  // The push is always the chat's COMPLETE set of armed schedules: a sync
  // REPLACES an owner's rows, so an automation left out of the payload is a
  // deleted one. That is the only way a delete reaches the scheduler at all.
  // ---------------------------------------------------------------------------
  const chatCronSync = workflowSubsystem?.cronSync;
  const pushChatSchedules = (channelId: string): void => {
    if (!chatCronSync) return;
    try {
      chatCronSync.scheduleSync(
        { kind: 'chat', channelId },
        // A chat has no workflow graph, so it has no version. Zero is the same
        // synthetic "no upstream master" convention an agent-less job fork uses.
        0,
        chatCronSchedules(chatAutomationService.list(channelId)),
      );
    } catch (err) {
      console.error(`[ChatAutomations] could not mirror the schedules of ${channelId}:`, err);
    }
  };
  // Which chats are active — working a turn, or armed and waiting — for the
  // Agent Chat button's count. The hub is told by both owners (the automation
  // rows below, the turn locks in AssistantService) and tells each chat's
  // viewers. Built first: the automation service reports into it.
  const chatActivity = new ChatActivityHub({
    armedCount: (channelId) => chatAutomationService.armedCount(channelId),
    armedCounts: () => chatAutomationService.armedCounts(),
    publish: (channelId, activity) => {
      wsServer?.broadcastToRoomViewers({ type: 'chat:activity', channelId, activity });
    },
  });
  const chatAutomationService = new ChatAutomationService(db, config.serverId, {
    onScheduleChanged: ({ channelId }) => pushChatSchedules(channelId),
    onArmedChanged: (channelId) => chatActivity.armedChanged(channelId),
  });

  // Re-mirror on BOOT. A schedule armed while the cloud was unreachable, or a
  // row restored from a backup, is armed HERE and unknown THERE — and a
  // schedule the cloud does not hold never fires. One pass, grouped by chat.
  if (chatCronSync) {
    try {
      const armedSchedules = chatAutomationService.listForServer(config.serverId, { kind: 'schedule', enabled: true });
      const byChannel = groupByChannel(armedSchedules);
      for (const [channelId, list] of byChannel) {
        chatCronSync.scheduleSync({ kind: 'chat', channelId }, 0, chatCronSchedules(list));
      }
      console.log(`[ChatAutomations] boot mirror: ${armedSchedules.length} armed schedule(s) across ${byChannel.size} chat(s)`);
    } catch (err) {
      console.error('[ChatAutomations] boot mirror failed:', err);
    }
  } else {
    console.log('[ChatAutomations] this server has no scheduler — chat SCHEDULES will not fire; triggers are unaffected');
  }

  // ---------------------------------------------------------------------------
  // Operator (M5) — per-channel turn lifecycle owner. Lazily provisions
  // operator_agents rows on first message and drives Anthropic streaming
  // calls through the read-only tool catalog (graph_inspect / graph_validate
  // / run_history / run_inspect / run_inspect_node). Only constructed when
  // (a) the workflow subsystem is wired and (b) we have an Anthropic API key.
  // Otherwise the routing helper falls back to legacy AgentRunner.
  // ---------------------------------------------------------------------------
  let operatorService: OperatorService | undefined;
  let operatorApprovalService: OperatorApprovalService | undefined;
  // M8 D20: hoisted so the HTTP layer can also reach it (backs
  // `GET /operator/channels/:id/state`).
  let activeGoalService: ActiveGoalService | undefined;
  // M8 D15: hoisted so the HTTP layer can mount
  // `POST /operator/questions/:id/answer`.
  let operatorQuestionService: OperatorQuestionService | undefined;
  // M8 D14: hoisted so the HTTP layer can mount
  // `PATCH /operator/summaries/:id`.
  let operatorMemoryService: OperatorMemoryService | undefined;
  if (workflowSubsystem && config.anthropicApiKey) {
    const operatorAgentService = new OperatorAgentService({ db, ids: idsModule });
    // Live transparency: the operator subsystem persists phase headers,
    // thinking, tool-activity lines, plan/question/summary cards, and the
    // final answer through ChannelService but — unlike the legacy
    // ToolLoopRunner — emits no WS events, so none of it reached the chat
    // until a manual reload. Route every operator write through a
    // broadcasting ChannelService (same DB as the shared instance) so each
    // message streams live via `agent:message` / `agent:message_updated`.
    // The legacy path keeps using the plain `channelService`, so its own
    // typed events (`agent:tool-start`, …) are never double-broadcast.
    const operatorChannelService = new BroadcastingChannelService(db, config.dataDir, {
      onMessagePosted: (channelId, message) => {
        eventBus.emit('agent:message', channelId, {
          id: message.id,
          role: message.role,
          content: message.content,
          senderId: message.senderId,
          senderName: message.senderName,
          seq: message.seq,
          createdAt: message.createdAt,
          metadata: message.metadata,
        });
      },
      onMessageUpdated: (channelId, message) => {
        eventBus.emit('agent:message_updated', channelId, {
          id: message.id,
          role: message.role,
          content: message.content,
          senderId: message.senderId,
          senderName: message.senderName,
          seq: message.seq,
          createdAt: message.createdAt,
          metadata: message.metadata,
        });
      },
    });
    const operatorPhaseMachine = new OperatorPhaseMachine({ db, channelService: operatorChannelService });
    // M8 D20: full CRUD service used both by the context builder (per-turn
    // injection of <active_goal>) and the cooperation tools
    // (set_active_goal / clear_active_goal).
    activeGoalService = new ActiveGoalService(db);
    // M8 D14: contextBuilder is wired with `channelSummary` below (after
    // memoryService is constructed) so the dynamic header prepends a
    // `<channel_summary>` block whenever a pinned summary exists. The
    // construction order is "memory before context builder" — keep it that
    // way; reversing it leaves the builder unable to inject the summary and
    // the integration test (`30-turn channel triggers automatic memory
    // compaction; next turn uses summary`) will fail.

    // M6 surfaces — patch service, approval service, audit log service,
    // and the approval-card poster used by destructive-patch tools to
    // surface the approval gate to users.
    const patchService = new WorkflowPatchService(db, workflowSubsystem.workflowSvc);
    const auditLogService = new WorkflowAuditLogService(db);
    const approvalService = new OperatorApprovalService(db);
    operatorApprovalService = approvalService;
    // M8 D15: question service drives the `ask_user` lifecycle. Used by the
    // `ask_user` tool, the operator routes layer (answer endpoint), the
    // resume path, and the retention sweep below.
    const questionService = new OperatorQuestionService(db, operatorChannelService);
    operatorQuestionService = questionService;
    // M8 D17: plan service drives `set_plan` / `update_plan_step`. One plan
    // per turn; the plan card is a pinned `system` message in the channel.
    const planService = new OperatorPlanService(db, operatorChannelService);
    // M8 D14: memory service drives compaction. Wired with the production
    // Anthropic summarizer (single-tool-forced `summarize_history` call,
    // see {@link createOperatorMemorySummarizer}), a 200k context window for
    // claude-opus-4-7 (matches Task 17 spec), and the V1 ~4-char-per-token
    // approximation. modelRegistry + tokenCount are deliberately inline:
    // the operator subsystem is the only consumer today, and a central
    // tokenizer registry would be over-engineered for one call site.
    const memoryService = new OperatorMemoryService(
      db,
      operatorChannelService,
      createOperatorMemorySummarizer(getAnthropicClient(config.anthropicApiKey)),
      eventBus,
      { contextWindow: () => 200_000 },
      (text: string) => Math.ceil(text.length / 4),
    );
    operatorMemoryService = memoryService;
    const operatorContextBuilder = new OperatorContextBuilder({
      workflowService: workflowSubsystem.workflowSvc,
      workflowRunService: workflowSubsystem.runSvc,
      runEventsStore: workflowSubsystem.runEventsStore,
      activeGoalService,
      // M8 D14: the builder reads the latest pinned summary on every turn
      // assembly and renders it as the leading `<channel_summary>` block of
      // the dynamic system header. Combined with the seq-watermarked history
      // slice on `OperatorService.startTurn`/`resumeTurn`, this is the sole
      // carrier of pre-summary context post-compaction.
      channelSummary: memoryService,
    });
    // M8 D17: turn-row accessor used by `set_plan` (writes planId +
    // planMessageId) and `update_plan_step` (reads planId as the turn-scope
    // guard). Narrow surface so the tool layer doesn't have to import the
    // full Drizzle schema — same pattern as `OperatorTurnAccessor` mocks in
    // tool tests.
    const turnAccessor: OperatorTurnAccessor = {
      get(turnId) {
        const row = db
          .select()
          .from(operatorTurns)
          .where(drizzleEq(operatorTurns.id, turnId))
          .all()[0];
        if (!row) return undefined;
        return {
          planId: row.planId ?? null,
          planMessageId: row.planMessageId ?? null,
        };
      },
      update(turnId, patch) {
        const set: Record<string, unknown> = {};
        if (patch.planId !== undefined) set.planId = patch.planId;
        if (patch.planMessageId !== undefined)
          set.planMessageId = patch.planMessageId;
        if (Object.keys(set).length === 0) return;
        db.update(operatorTurns)
          .set(set)
          .where(drizzleEq(operatorTurns.id, turnId))
          .run();
      },
    };
    /**
     * Closure consumed by `propose_graph_patch` and `graph_revert` to
     * announce a destructive patch in chat. We post a `system` message
     * carrying the structured `operatorApprovalCard` metadata key the
     * client uses to render the Approve / Reject buttons.
     */
    const requestApprovalCard = async (input: {
      channelId: string;
      approvalId: string;
      diffSummary: string;
      expiresAt: number;
    }): Promise<{ cardMessageId: string }> => {
      const msg = operatorChannelService.addConversationMessage(
        input.channelId,
        'system',
        `Approval requested: ${input.diffSummary}`,
        {
          operatorApprovalCard: {
            approvalId: input.approvalId,
            diffSummary: input.diffSummary,
            expiresAt: input.expiresAt,
          },
        } as unknown as Record<string, unknown>,
      );
      return { cardMessageId: msg.id };
    };

    const operatorTools: OperatorServices = {
      workflowService: workflowSubsystem.workflowSvc,
      workflowRunService: workflowSubsystem.runSvc,
      runEventsStore: workflowSubsystem.runEventsStore,
      channelService: operatorChannelService,
      jobService,
      patchService,
      approvalService,
      auditLogService,
      requestApprovalCard,
      // M8 D20: active-goal CRUD + cross-process broadcast. The emitter
      // bridges the tool layer onto `ServerEventBus`, which the WS bridge
      // forwards as a `agent:active_goal` frame so clients can update the
      // channel header without polling.
      activeGoals: activeGoalService,
      emitActiveGoalChanged: (payload) => {
        eventBus.emit('agent:active_goal', payload);
      },
      questions: questionService,
      // M8 D17: plan/turn wiring — set_plan / update_plan_step tools.
      plans: planService,
      turns: turnAccessor,
      hasChannelPermission(callerId, channelId, permission) {
        if (config.authMode === 'none') return null;
        // Owner status is per-request; without a hook here we conservatively
        // deny if the caller is not in any role with the permission. The
        // route layer's `requireAgentPermission` already pre-gates the chat
        // endpoints, so this branch is a defensive backstop.
        const allowed = roleService.hasPermission(
          config.serverId,
          callerId,
          channelId,
          permission,
          /* isOwner */ false,
        );
        return allowed ? null : `missing permission: ${permission}`;
      },
    };
    const operatorToolRegistry = new OperatorToolRegistry(operatorTools);
    for (const t of READ_ONLY_TOOLS) operatorToolRegistry.register(t);
    for (const t of GRAPH_MUTATION_TOOLS) operatorToolRegistry.register(t);
    for (const t of COOPERATION_TOOLS) operatorToolRegistry.register(t);

    const operatorMetrics = createOperatorMetrics();
    operatorService = new OperatorService({
      db,
      operatorAgents: operatorAgentService,
      phaseMachine: operatorPhaseMachine,
      contextBuilder: operatorContextBuilder,
      toolRegistry: operatorToolRegistry,
      channelService: operatorChannelService,
      channelPermission: operatorTools.hasChannelPermission,
      workflowService: workflowSubsystem.workflowSvc,
      anthropic: getAnthropicClient(config.anthropicApiKey),
      metrics: operatorMetrics,
      approvalService,
      patchService,
      questionService,
      // M8 D14: memory service is required for post-turn compaction +
      // pre-turn context truncation. Optional on the deps interface so
      // legacy fixtures can omit it; production wiring always provides it.
      memory: memoryService,
      clock: () => Date.now(),
    });

    // ---------------------------------------------------------------------
    // Approval expiry sweep — runs hourly to mark long-pending approvals
    // as `expired` so the approval-card UI can render them as inert and
    // the model is not held back waiting on a button that nobody will
    // press. Mirrors the workflow retention sweep wiring.
    // ---------------------------------------------------------------------
    every(() => {
      try {
        const expired = runApprovalSweep({ approvalService, now: Date.now() });
        if (expired > 0) {
          console.log(`[operator] approval sweep: expired ${expired} pending approvals`);
        }
      } catch (err) {
        console.error('[operator] approval sweep failed:', err);
      }
    }, APPROVAL_SWEEP_INTERVAL_MS).unref();

    // ---------------------------------------------------------------------
    // M8 D15: question expiry sweep — same cadence as the approval sweep.
    // Expires pending ask_user questions past their 24h TTL, then fails
    // each owning turn with `error='question_expired'` so the lifecycle
    // lock is released and the channel becomes ready for the next turn.
    // ---------------------------------------------------------------------
    const localOperatorService = operatorService;
    every(() => {
      runQuestionSweep({
        questionService,
        operatorService: localOperatorService,
      })
        .then((result) => {
          if (result.expiredQuestionIds.length > 0) {
            console.log(
              `[operator] question sweep: expired ${result.expiredQuestionIds.length} pending questions, failed ${result.failedTurnIds.length} turns`,
            );
          }
        })
        .catch((err) => {
          console.error('[operator] question sweep failed:', err);
        });
    }, APPROVAL_SWEEP_INTERVAL_MS).unref();

    console.log('[Server] OperatorService wired (workflow channels will route through Operator; M6 patch tools + approval gate enabled)');
  } else if (workflowSubsystem) {
    console.log('[Server] OperatorService skipped: ANTHROPIC_API_KEY missing — workflow channels will fall back to legacy AgentRunner');
  }

  // Agent editor-chat service — orchestrates the per-template-editor chat
  // surface. Requires the workflow subsystem for version-guard checks and the
  // standard agent loop factory deps from toolLoopRunner. Constructed
  // unconditionally when agentEntityService is available so the HTTP routes
  // work even when ANTHROPIC_API_KEY is absent (the sendMessage path will
  // fail gracefully at turn-start time, but GET/DELETE still function).
  let agentEditorChatService: AgentConversationService | undefined;
  if (agentEntityService && workflowSubsystem) {
    agentEditorChatService = new AgentConversationService({
      // AgentLoopFactoryDeps (also satisfies AgentConversationServiceDeps.workflowService)
      config,
      apiUrl: config.apiUrl || config.cloudApiUrl || '',
      dataDir: config.dataDir,
      agentService,
      serverSettingsService,
      eventBus,
      jobService,
      todoService,
      canonicalTaskApi,
      terminalService,
      terminalSessionManager,
      fileService,
      sshService,
      mcpClientManager,
      workflowService: workflowSubsystem.workflowSvc,
      // Deny-glob guard (Task 12) — the design/editor-chat loop runs the same
      // ServerToolExecutor project-file tools job-scoped turns do; consistent
      // with the workflow subsystem and toolLoopRunner wiring above.
      accessGuard: worktreeAccessGuard,
      sandboxedFileOps,
      // AgentConversationService-specific deps
      chatChannelService,
      channelService,
      agentEntityService,
      // SAME shared instance the POST /api/workflow-approvals/:token route
      // resolves against (job-mode runs already get this via the workflow
      // subsystem). Threading it here lets destructive modify_workflow ops
      // on the conversational template-editor surface gate on a real
      // approve/reject decision instead of dead-ending.
      approvalStore: workflowSubsystem.approvalStore,
      // Same cached-token fallback the workflow subsystem uses (line ~1861):
      // the editor-chat request alone doesn't carry a Claude-usable bearer
      // under cloud auth, so without this the turn 401s at the BE proxy.
      getLatestUserAuthToken: () => toolLoopRunner.getLatestAuthToken(),
      // Design-time grounding: existing Secret Variable names + project
      // folder for the job's project, plus the set_secret tool. See
      // workflow/designContext.ts for the failure modes this fixes.
      projectSecretsService,
      projectService,
      // Surface the agent's existing cross-run memory namespaces into the
      // design environment context so the design loop extends them rather than
      // inventing parallel ones.
      agentMemory: workflowSubsystem.agentMemory,
    });
    console.log('[Server] AgentConversationService wired');
    // Wire the conversational design loop into JobCreator so todo-assigned
    // jobs for unbuilt-seed agents reach the design loop instead of firing
    // an empty workflow. (jobs.ts receives it via RouteDeps below.)
    jobCreator.setAgentConversationService(agentEditorChatService);
  }

  // Construct the PR preview service. All deps are in scope at this point.
  // Dynamic import avoids a circular-module risk (PreviewSlotService → probePort
  // → preview-internal, which is also imported in the HTTP layer).
  const { PreviewSlotService } = await import('./services/prPreview/PreviewSlotService.js');
  // Slot-event notifications ("your preview was taken", "the slot is free")
  // plus the persisted notify-me-when-free watch registry. Delivery goes
  // through the BE's notification platform via canonicalTaskApi; every send is
  // best-effort inside the service, so an unreachable BE never breaks previews.
  const { PreviewNotificationService } = await import('./services/prPreview/PreviewNotificationService.js');
  const previewNotificationService = new PreviewNotificationService({
    db,
    send: (input) => notificationSink.emitPreviewNotification(input),
    projectName: (projectId) => projectService.get(projectId)?.name ?? null,
    // Ticket/job title for notification copy — a branch id like
    // ticket-e0000053 is illegible; the title is what a teammate recognises.
    jobLabel: (jobId) => jobService.get(jobId)?.name ?? null,
  });
  const prPreviewService = new PreviewSlotService({
    serverId: config.serverId,
    jobService,
    projectService,
    channelService,
    previewManager,
    terminalManager: terminalSessionManager,
    eventBus,
    previewNotifier: previewNotificationService,
  });
  // Cleanup interval: only FAILED previews (serving nothing, kept for logs)
  // are reaped, after 30 quiet minutes. LIVE previews have no idle or
  // lifetime limit — they end by human action only (see checkIdle).
  every(() => prPreviewService.checkIdle(), 60_000).unref();

  // Shared services (databases, queues) start once and are never owned by a
  // preview slot.
  const previewServicesResult = startPreviewServices({
    serverId: config.serverId,
    projectService,
    terminalManager: terminalSessionManager,
  });
  if (previewServicesResult.started.length > 0) {
    console.log(`[preview-services] started ${previewServicesResult.started.length}: ${previewServicesResult.started.join(', ')}`);
  }

  // Slot-mode projects rest with their main checkout in the slot.
  prPreviewService.restoreAllMains();
  // A restart tore every worktree preview down — the slot IS free. Watches
  // persisted before the restart must fire now or the promise is silently lost.
  previewNotificationService.fireBootPending();

  // Boot diagnostics for the preview pipeline: the handle rides along on the
  // pool's requestServe spec so the pool can drive env_copy / setup /
  // start_command / port_probe; the diagnostics route reads it.
  const previewBootReporter = new PreviewBootReporter();

  // The chat — the dock's default view and the `/agent` room command — run
  // as one of the server's own agents (AgentOptions). Reads run here through
  // the caller's permissions; actions run in
  // the caller's browser (ClientToolBridge). Model calls go through the cloud
  // proxy with the caller's own session token, and so do whatever reads the
  // edition's own modules make elsewhere (EditionAssistant).
  const assistantStore = new AssistantStore(db, config.serverId);
  // What each room turn did, event by event, behind the reply that stays.
  // Traces past the retention window go at boot; the replies keep the record.
  const turnTraceStore = new TurnTraceStore(db);
  try {
    const pruned = turnTraceStore.pruneOlderThan(TRACE_RETENTION_MS);
    if (pruned > 0) console.log(`[assistant] pruned ${pruned} chat turn trace(s) older than 30 days`);
  } catch (err) {
    console.warn('[assistant] trace prune failed:', err instanceof Error ? err.message : String(err));
  }
  const assistantCallerIsAdmin = (caller: { userId: string; isOwner: boolean }): boolean =>
    caller.isOwner || roleService.hasServerPermission(config.serverId, caller.userId, 'administrator');
  // Each module is wired with the services it reads; the same list feeds the
  // tool registry and the prompt so neither can drift from the other. A
  // service this deployment lacks (no GitHub broker, no cloud API) leaves
  // its module out rather than advertising reads that would only refuse.
  // Where the assistant's file reads may go, as the file routes judge it (services/files/PathAuthority.ts).
  const pathAuthority = createPathAuthority({
    dataDir: config.dataDir,
    databasePath: config.databasePath,
    homeDir: os.homedir(),
    projectBaseDir: getProjectBaseDir,
    projectFolders: () => projectService.list(config.serverId).map((p) => p.startingFolder),
    worktreeRoot: () => worktreeManager.worktreeRootDir(),
    jobWorktrees: () => jobService.listActive(config.serverId).map((j) => j.gitWorktreePath),
    privateJobs: () => jobPrivacy.privateJobIds().map((jobId) => {
      const job = jobService.get(jobId);
      return { jobId, channelId: job?.channelId ?? null, worktreePath: job?.gitWorktreePath ?? null };
    }),
    privacy: jobPrivacy,
  });
  // Deploy environments: their change log (every save, who made it), the one
  // server-side save the assistant and job coders share, and who may manage
  // them when the one asking is a job acting for its starter (runhq deploy).
  const deployEnvironmentChangeLog = new DeployEnvironmentChangeLog(sqliteClient, (userId) => memberDirectory.lookup(userId)?.name ?? null);
  const saveDeployEnvironments = createSaveDeployEnvironments({
    projectService,
    emitProjectChange: (project) => eventBus.emit('project:change', project, 'updated'),
    changeLog: deployEnvironmentChangeLog,
  });
  const deployAccess = createDeployAccess({
    serverId: config.serverId,
    authModeNone: config.authMode === 'none',
    isOwnerOf,
    roleService,
    nameOf: (userId) => memberDirectory.lookup(userId)?.name ?? null,
  });
  const assistantModuleDeps: ModuleDeps = {
    jobService,
    jobPrivacy,
    // A private browser job's branches, PRs and commits, for the person the assistant answers (RepoPrivacy).
    repoPrivacy: new RepoPrivacy({
      privacy: jobPrivacy,
      jobsOnBranch: (branch) => jobService.jobIdsOnGitBranch(config.serverId, branch),
      resolveCommitRefs: (projectId, ref) => projectRepoService.resolveCommitRefs(projectId, ref),
    }),
    projectRepoService,
    projectService,
    ...(github ? {
      // The same resolution the `/repo/pulls` route makes; the module refuses
      // before calling when the project has no link.
      listPullRequests: (projectId, state) => {
        const link = projectService.get(projectId)?.github;
        if (!link) return Promise.reject(new Error('GitHub is not linked'));
        return github.listPullRequests(linkRepoRef(link), state);
      },
    } : {}),
    ...(prAuditService ? { prAuditService } : {}),
    // `/files/search` with the root derived from the project, never from input.
    searchProjectFiles: (projectId, query, opts) => {
      const root = projectService.get(projectId)?.startingFolder;
      if (!root) return Promise.reject(new Error('Unknown project, or it has no folder'));
      // The whole machine is the owner's and administrators'; every other member's search stays in the team's work.
      const view = pathAuthority.for(opts.asUserId, assistantCallerIsAdmin({ userId: opts.asUserId, isOwner: isOwnerOf(opts.asUserId) }) ? 'machine' : 'work');
      if (view.check(root, 'read')) return Promise.reject(new Error('This folder is not yours to search'));
      return searchProjectFolder(fileService, root, {
        query, regex: opts.regex, glob: opts.glob ? parseGlobList(opts.glob) : undefined, limit: opts.limit,
        mayRead: (abs) => view.check(abs, 'read') === null,
      });
    },
    deployService,
    // What a chat is WAITING for. Without it `buildModules` leaves the
    // `automations` module out entirely and the agent cannot arm a trigger or
    // a schedule at all.
    chatAutomationService,
    analyzeDeploySetup: (projectId) => projectSetupService.analyzeDeploy(projectId),
    // `PATCH /tanks/:id { deployConfig }` without the HTTP (deployEnvironments/saveDeployEnvironments.ts).
    saveDeployEnvironments,
    // The asking user's own tool strip, read straight from the same table the
    // `/tab-layout` routes persist — so the tools module reports the tools
    // that are actually on their screen, not a server-wide guess.
    tabLayoutService: new TabLayoutService(sqliteClient),
  };
  // What the edition adds: its own modules, cross-module reads and brief sections (cloud: the reads of RunHQ's cloud).
  const editionAssistant = edition.createAssistantExtensions?.({ moduleDeps: assistantModuleDeps, apiEndpoint: apiEndpoint ?? null, serverId: config.serverId });
  const assistantModules = buildModules(assistantModuleDeps, editionAssistant?.modules ?? []);
  // One view of the workspace for everything the assistant reads: the tools
  // and the standing project brief count from the same rows, so the preamble
  // can never disagree with the tool the model calls to check it.
  const assistantReads: AssistantWorkspaceReads = {
    serverName: () => config.serverName ?? config.serverId,
    listProjects: () => projectService.list(config.serverId),
    getProject: (projectId) => projectService.get(projectId),
    listTasks: ({ projectId, userId }) => workspaceTaskReadService.list({ projectId, userId }),
    listJobs: (caller, projectId) => (projectId ? jobService.listByProject(projectId) : jobService.listByServer(config.serverId))
      .map((j) => jobPrivacy.forViewer(j, caller.userId)),
    getChannel: (channelId) => channelService.get(channelId),
    roomMessages: (channelId, limit) => channelService.getChatMessages(channelId, { limit }).reverse(),
    memberName: (userId) => memberDirectory.lookup(userId)?.name,
    hasServerPermission: (caller, permission) =>
      caller.isOwner || config.authMode === 'none' || roleService.hasServerPermission(config.serverId, caller.userId, permission),
    hasChannelPermission: (caller, channelId, permission) =>
      config.authMode === 'none' || roleService.hasPermission(config.serverId, caller.userId, channelId, permission, caller.isOwner),
  };
  const assistantTools = new AssistantToolRegistry(assistantReads, {
    serverId: config.serverId, modules: assistantModules, tools: [...(editionAssistant?.tools ?? [])],
    capabilities: buildChatCapabilities({
      listChannels: () => channelService.list(config.serverId),
      lastMessageTimes: (ids) => channelService.getLastChatMessageTimes(ids),
      untrustedChat: (channelId) => jobService.listByChannel(channelId, { includeArchived: true }).some((j) => j.untrusted),
    }),
  });
  const assistantBridge = new ClientToolBridge({
    sendToClient: (clientId, message) => {
      const client = wsServer?.clients.get(clientId);
      if (!client || !client.authenticated || client.ws.readyState !== 1 /* OPEN */) return false;
      wsServer!.send(clientId, message as any);
      return true;
    },
  });
  // Typing indicator for room turns: clients auto-clear it after 10 s, and a
  // turn with tool rounds can outlive that, so it is re-sent while running.
  const assistantTypingTimers = new Map<string, ReturnType<typeof setInterval>>();
  // Live assistant turns a coder CLI reaches back into over the stdio MCP
  // shim; the loopback turn routes are registered by createHttpServer.
  const turnRegistry = new TurnRegistry();
  const claudeSessionEngines = new Map<string, ClaudeSessionEngine>();
  // Which of the server's agents a chat runs on. Every agent is offered —
  // being summoned through the chat is what grants the operator layer — and
  // the agent supplies who it is (name, persona, model) and how it runs: a
  // coder template on its CLI, anything else on the metered API loop.
  const agentOptions = new AgentOptions({
    agents: () => agentEntityService.list(config.serverId),
    defaultAgentId: () => serverSettingsService.getDefaultJobAgentId(config.serverId),
    loggedIn: (kind) => coderResolver.isLoggedIn(kind),
    usesHostedAi: () => modelRouter.usesHosted(),
    signedInCoder: () => modelRouter.signedInCoder(),
    api: (authToken, agent) => new ApiEngine({
      model: new ClaudeApiService(apiEndpoint ?? '', authToken ?? toolLoopRunner.getLatestAuthToken()),
      modelId: agent.model ?? undefined,
      maxRounds: MAX_TOOL_ROUNDS,
    }),
    coder: (kind, agent) => {
      const shared = {
        model: agent.model ?? null,
        registry: turnRegistry,
        serverUrl: `http://127.0.0.1:${config.port}`,
        // `import.meta.url` is dist/server.js: the shim ships beside the engines.
        shimPath: fileURLToPath(new URL('./assistant/mcp/stdioBridge.js', import.meta.url)),
        fallbackCwd: config.dataDir,
      };
      if (kind === 'codex') return new CodexExecEngine(shared);
      if (!claudeCodeSessionManager) {
        throw new Error('Claude Code sessions are disabled on this server (CLAUDE_CODE_TAB), so this agent cannot answer here.');
      }
      // A Claude agent's chats live in real `claude` processes the engine keeps
      // between turns (one conversation per room, resumed after restarts), so
      // the engine is held per agent — a per-turn instance would not know the
      // process it opened on the previous turn. Keyed on the model too: the
      // model is fixed at spawn, and an agent whose model was edited in
      // Settings gets a fresh engine rather than a stale one.
      const key = `${agent.id}\u0000${agent.model ?? ''}`;
      let engine = claudeSessionEngines.get(key);
      if (!engine) {
        engine = new ClaudeSessionEngine({ ...shared, manager: claudeCodeSessionManager, agentId: agent.id });
        claudeSessionEngines.set(key, engine);
      }
      return engine;
    },
  });
  // Where an assistant ACTION runs when the turn has no browser to run it in.
  // Every action is the same one the browser takes, against the same services
  // the browser reaches through the API — and gated on the permission that
  // action's own route enforces, asked of the person who armed the automation.
  const unattendedActions = new UnattendedActionExecutor(buildUnattendedActionDeps({
    config,
    db,
    roleService,
    isOwner: isOwnerOf,
    privacy: jobPrivacy,
    taskPrivacy: jobPrivacy,
    jobService,
    channelService,
    projectService,
    agentEntityService,
    worktreeManager,
    todoService,
    canonicalTaskApi,
    taskReadService: workspaceTaskReadService,
    deployService,
    eventBus,
    workflowSubsystem,
    ...(agentEditorChatService ? { agentConversationService: agentEditorChatService } : {}),
    github,
    projectRepoService,
    prMergeRegistry,
    // Deploys an assistant triggers wait for a person where the edition's policy gates them.
    approvals: { policy: agentSafetyPolicy.approvals, gate: agentSafety.approvals },
  }));

  // A fix job an automation starts about a deploy: the task filed as the member
  // who armed it, the job the automation's own (a system job named `jobName`).
  const startDeployFixJob = (jobName: string) => async (
    { actor, projectId, title, description }: { actor: { userId: string; userName: string }; projectId: string; title: string; description: string },
  ) => {
    // Its own branch: the fix lands through a pull request, which is what
    // "Merge when ready" merges and "Deploy after merging" ships.
    const task = await fileWorkspaceTask(
      { config, channelService, projectService, canonicalTaskApi, todoService, taskReadService: workspaceTaskReadService, eventBus },
      { actor, projectId, title, description, useWorktree: true, origin: 'deploy' },
    );
    const jobAgent = resolveDefaultJobAgent(serverSettingsService, agentEntityService, config.serverId);
    const { job } = await startCoderJob(
      {
        config, db, jobService, channelService, projectService, agentEntityService,
        worktreeManager, todoService, canonicalTaskApi, eventBus, workflowSubsystem,
        ...(agentEditorChatService ? { agentConversationService: agentEditorChatService } : {}),
      },
      {
        // The job is the automation's own — a system job (no person started
        // it), shown with the Deploy tool's icon rather than in the sidebar
        // group of whoever armed the setting. The task above stays filed by
        // them: a task needs an author, and theirs is the authority it runs
        // on. Merge when ready trusts it as the armed automation's fix
        // (AutoMergeService — testFixEnvironmentOf / activeDeployFixLoopOfTask),
        // not by who started it.
        actor: { userId: null, userName: jobName },
        projectId,
        task,
        objective: title,
        // The workspace's job agent when one is set — what every job runs on —
        // else a fresh Claude coder.
        ...(jobAgent ? { agentId: jobAgent.id } : {}),
        coder: 'claude',
        origin: 'deploy',
      },
    );
    return { todoId: task.id, jobId: job.id, branch: jobService.get(job.id)?.gitBranch ?? job.gitBranch ?? null };
  };

  // Whole-project deploy audits run as jobs of the Deploy tool (DeployAuditJobs):
  // a system job in a snapshot of what ships, answering with `runhq audit report`.
  deployService.setAuditJobs(new DeployAuditJobs({
    skills: deployAuditSkillStore,
    resolveCoder: resolveAuditCoder,
    preferredCoder: preferredAuditCoder,
    worktrees: worktreeManager,
    startJob: async ({ projectId, coder, name, prompt, worktree }) => {
      const { job } = await startCoderJob(
        {
          config, db, jobService, channelService, projectService, agentEntityService,
          worktreeManager, todoService, canonicalTaskApi, eventBus, workflowSubsystem,
          ...(agentEditorChatService ? { agentConversationService: agentEditorChatService } : {}),
        },
        // The Deploy tool's own job (no person started it): no task, its own snapshot.
        { actor: { userId: null, userName: 'Deploy audit' }, projectId, task: null, prompt, name, coder, origin: 'deploy', worktree },
      );
      return { jobId: job.id };
    },
    closeJob: async (jobId) => {
      await jobLifecycleService.close(jobId, { cleanupWorktree: true, discardWork: true });
    },
    completeJob: (jobId, summary) => jobActivityMonitor.setStatusFromAgent(jobId, 'completed', summary),
  }));
  // An audit job ended, archived or deleted before it reported: its runs say so, and a deploy waiting on it stops waiting.
  eventBus.on('job:change', (job, action) => deployService.onAuditJobChange(job, action));
  // A reported audit job is cleared away once quiet: no task, so nothing else ever retires it.
  const deployAuditJobReaper = new DeployAuditJobReaper({
    reportedAuditJobs: () => deployService.reportedAuditJobs(),
    jobService,
    jobLifecycleService,
    coderMidTurn: jobCoderMidTurn,
    eventBus,
  });
  deployAuditJobReaper.start();

  // Fix failed deploys: a deploy whose tests or deploy command failed files the
  // failure as a task and starts a job on it, as the member who switched it on — the
  // unattended actions' rule (an automation acts as the person who armed it,
  // gated on the permission its route checks). The job's merge and the next
  // deploy are Automation's other switches.
  const autoFixTestsService = new AutoFixTestsService({
    projectService,
    eventBus,
    mayAct: (actor) =>
      isOwnerOf(actor.userId)
      || config.authMode === 'none'
      || roleService.hasServerPermission(config.serverId, actor.userId, 'manage_project'),
    isJobInProgress: (jobId) => {
      const job = jobService.get(jobId);
      return !!job && !job.endedAt && !job.archivedAt;
    },
    startFix: startDeployFixJob('Fix failed deploys'),
    linkTicket: (input) => deployService.linkTicket(input),
    todoIdOfBranch: (projectId, branch) => {
      const job = jobService.getByGitBranch(config.serverId, branch);
      return job?.projectId === projectId ? job.todoId ?? null : null;
    },
  });
  autoFixTestsService.start();

  // Deploy until it works: the New job dialog's box. Merging and redeploying are
  // AutoMergeService's and AutoDeployService's; this reads each result and hands
  // a failure back to the job.
  const jobOfDeployFixLoop = (todoId: string) => jobService.listByTodoId(todoId, { includeArchived: true }).find((j) => !!j.channelId) ?? null;
  const deployFixLoopService = new DeployFixLoopService({
    projectService,
    eventBus,
    mayAct: (actor) =>
      isOwnerOf(actor.userId)
      || config.authMode === 'none'
      || roleService.hasServerPermission(config.serverId, actor.userId, 'manage_project'),
    todoIdOfBranch: (projectId, branch) => {
      const job = jobService.getByGitBranch(config.serverId, branch);
      return job?.projectId === projectId ? job.todoId ?? null : null;
    },
    sendToJob: async ({ loop, instruction }) => {
      const job = jobOfDeployFixLoop(loop.todoId);
      if (!job?.channelId) return 'its job no longer exists';
      if (job.endedAt) return "its job's session was ended";
      if (!workflowSubsystem) return 'this server cannot run jobs';
      const dispatch = await driveJobMessage(
        {
          privacy: jobPrivacy,
          jobService,
          channelService,
          eventBus,
          triggerRouter: workflowSubsystem.triggerRouter,
          workflowSvc: workflowSubsystem.workflowSvc,
        },
        {
          job: { ...job, channelId: job.channelId },
          instruction,
          reopenSummary: 'Fixing the next deploy failure',
          conversationId: `deploy-fix-loop:${job.id}`,
          logTag: 'deploy-fix-loop',
          sender: { senderId: 'system:deploy-fix-loop', senderName: 'Deploy until it works' },
          actingUserId: loop.armedBy.userId,
          origin: 'runhq',
        },
      );
      return dispatch.dispatched ? null : `its job could not be woken (${dispatch.notDriven ?? 'no run started'})`;
    },
    noteToJob: ({ loop, note }) => {
      const job = jobOfDeployFixLoop(loop.todoId);
      if (!job?.channelId) return;
      try {
        const sender = { senderId: 'system:deploy-fix-loop', senderName: 'Deploy until it works' };
        if (job.agentId) {
          channelService.addConversationMessage(job.channelId, 'user', note, sender);
          eventBus.emit('agent:message', job.channelId, { role: 'user', content: note, ...sender });
        } else {
          eventBus.emit('chat:message', job.channelId, channelService.addChatMessage(job.channelId, sender.senderId, sender.senderName, note));
        }
      } catch (err) {
        console.warn(`[deploy-fix-loop] could not leave a note in job ${job.id}:`, err);
      }
    },
    linkTicket: (input) => deployService.linkTicket(input),
    jobOfTask: (projectId, todoId) => {
      const job = jobOfDeployFixLoop(todoId);
      return job?.projectId === projectId ? job : null;
    },
    nothingToLand: async (projectId, branch) => {
      if (!projectRepoService) return false;
      const summary = await projectRepoService.getBranchSummary(projectId, branch);
      return summary.ahead === 0;
    },
    isRunning: (projectId, environmentId) => deployService.isRunning(projectId, environmentId),
    redeploy: ({ projectId, environmentId, branch, at }) => deployService.trigger({
      projectId,
      environmentId,
      userId: null,
      userName: null,
      automatic: { landings: 1, branches: branch ? [branch] : [], firstLandedAt: at, testFix: true },
    }),
    listProjects: () => projectService.list(config.serverId),
    latestRun: (projectId, environmentId) => deployService.listHistory(projectId)
      .filter((r) => r.environmentId === environmentId)
      .sort((x, y) => y.startedAt - x.startedAt)[0] ?? null,
  });
  deployFixLoopService.start();

  // An audit's "Fix what it blocks": blocking findings start a job to fix them,
  // under Deploy until it works when the fix can ship by itself.
  const deployAuditFixService = new DeployAuditFixService({
    projectService,
    eventBus,
    history: (projectId) => deployService.listHistory(projectId),
    isTaskInProgress: (todoId) => jobService.listByTodoId(todoId).some((j) => !j.endedAt && !j.archivedAt),
    mayAct: (actor) =>
      isOwnerOf(actor.userId)
      || config.authMode === 'none'
      || roleService.hasServerPermission(config.serverId, actor.userId, 'manage_project'),
    startFix: startDeployFixJob('Fix audit findings'),
    linkTicket: (input) => deployService.linkTicket(input),
    armLoop: (input) => deployFixLoopService.arm(input),
  });
  deployAuditFixService.start();

  const assistantService = new AssistantService({
    serverId: config.serverId,
    serverName: () => config.serverName ?? config.serverId,
    // A room runs on the agent stored on it; a dock turn with no room (the
    // `assistant:send` path) and a `/agent` command in an ordinary room run
    // on the server's default agent. A coder engine works in the project's
    // folder.
    engineFor: async (request) => {
      const { source } = request;
      const room = source.kind === 'room' ? channelService.get(source.channelId) : null;
      const agentId = room?.assistantAgentId ?? null;
      const projectId = source.kind === 'room' ? room?.projectId ?? null : assistantSurfaceProjectId(source.context?.view);
      // Model calls are the attended person's; unattended, never the exchanged credential (R51).
      const { engine, agent, note } = agentOptions.resolve(agentId, modelCallToken(request.requester));
      return {
        engine,
        agent,
        note,
        cwd: projectId ? projectService.get(projectId)?.startingFolder ?? null : null,
      };
    },
    tools: assistantTools,
    moduleDescriptions: () => `${renderModuleDescriptions(assistantModules)}\n${renderGroupDescriptions([CHATS_GROUP])}`,
    // The standing PROJECT brief — where this project stands before the turn
    // asks anything. Local counts every turn; the cloud figures cached and
    // budgeted inside the builder, so a slow BE costs the reply nothing.
    projectBrief: (request) => buildProjectBrief({ reads: assistantReads, deployService, sections: editionAssistant?.briefSections ?? [] }, request),
    bridge: assistantBridge,
    store: assistantStore,
    traces: turnTraceStore,
    room: {
      get: (channelId) => channelService.get(channelId),
      recentMessages: (channelId, limit) => channelService.getChatMessages(channelId, { limit }).reverse(),
      memberName: (userId) => memberDirectory.lookup(userId)?.name,
      // The reply is the agent's own message: the AgentEntity is its author
      // and `agentChannelId` marks it agent-sent, which is what keeps
      // GroupChatService from treating it as a human message to answer.
      post: (channelId, agent, content, metadata) => {
        const message = channelService.addChatMessage(channelId, agent.id, agent.name, content, {
          agentChannelId: agent.id,
          metadata,
        });
        wsServer?.broadcast({ type: 'chat:message', channelId, message } as any, 'chat');
      },
      typing: (channelId, agent, on) => {
        const existing = assistantTypingTimers.get(channelId);
        if (existing) { clearInterval(existing); assistantTypingTimers.delete(channelId); }
        if (!on) return;
        const ping = () => wsServer?.broadcast(
          { type: 'chat:agent_typing', channelId, agentChannelId: agent.id, agentName: agent.name } as any,
          'chat',
        );
        ping();
        const timer = setInterval(ping, 8_000);
        timer.unref();
        assistantTypingTimers.set(channelId, timer);
      },
      // The trace goes to the room's viewers only (view_channel): it carries
      // the turn's tool inputs and results, not just that someone is typing.
      trace: (channelId, { turnId, agentId, seq, event }) => {
        wsServer?.broadcastToRoomViewers({ type: 'assistant:trace', channelId, turnId, agentId, seq, event });
      },
      traceEnd: (channelId, turnId) => {
        wsServer?.broadcastToRoomViewers({ type: 'assistant:trace_end', channelId, turnId });
      },
      working: (channelId, working) => chatActivity.setWorking(channelId, working),
      rememberSession: (channelId, sessionId) => channelService.rememberAssistantSession(channelId, sessionId),
      resolveUpload: (channelId, filename) => resolveUploadImage(config.dataDir, channelId, filename),
    },
    isAdmin: assistantCallerIsAdmin,
    // An unattended turn has no socket to tell us who it is, so the identity
    // the automation was armed with is rebuilt here — every permission check
    // that already exists then applies to the person who armed it.
    isOwner: isOwnerOf,
    unattended: unattendedActions,
    sendToUser: (userId, message) => { wsServer?.sendToUser(userId, message as any); },
  });

  // ---------------------------------------------------------------------------
  // A fired automation becomes a turn: the CAUSE is posted into the chat that
  // armed it, then one unattended turn runs the standing instruction. The chat
  // is the log — the next person to open it reads why the agent woke up and
  // what it did, in order.
  // ---------------------------------------------------------------------------
  const chatAutomationRunner = new ChatAutomationRunner({
    automations: chatAutomationService,
    // Authored by the system, not by an agent: this line is the cause, not the
    // answer, and the answer the turn produces is posted under it as the agent.
    postSystemMessage: (channelId, content) => {
      const message = channelService.addChatMessage(channelId, 'system', 'Automation', content, {
        metadata: { chatAutomation: true },
      });
      wsServer?.broadcast({ type: 'chat:message', channelId, message } as any, 'chat');
    },
    runUnattendedTurn: (req) => assistantService.runUnattendedTurn(req),
    // A fire that finds the chat busy runs once more when that turn ends (R100).
    whenChannelIdle: (channelId) => assistantService.whenChannelIdle(channelId),
  });

  // Triggers, off the bus this workspace already broadcasts from. No new
  // emitters, no polling.
  const chatTriggerWatcher = new ChatTriggerWatcher({
    bus: eventBus,
    serverId: config.serverId,
    automations: chatAutomationService,
    runner: chatAutomationRunner,
    projectOfChannel: (channelId) => channelService.get(channelId)?.projectId ?? null,
  });
  chatTriggerWatcher.start();
  console.log('[ChatAutomations] trigger watcher started (job:change, todo:change, pr:linked, deploy:update)');

  // The AI preview-command-setup picker offers the two CLI kinds with their
  // per-kind login state, read from the shared `coderResolver` built above.
  const coderKinds: () => Array<{ kind: 'claude' | 'codex'; label: string; loggedIn: boolean }> =
    () => coderResolver.listKinds();
  // New job's coder + model picker, on the same per-user preference store the UI's own choices use.
  const newJobCoderPreferences = new UserUiPreferencesService(sqliteClient);
  const newJobCoders = new NewJobCoders({
    coderKinds,
    claudeModels: () => claudeModelList.list(),
    codexModels: () => readCodexModelCatalog(codexHomeDir(), codexPoolCatalog.models()).models,
    preferences: {
      get: (userId, key) => newJobCoderPreferences.get(config.serverId, userId, key),
      set: (userId, key, value) => { newJobCoderPreferences.set(config.serverId, userId, key, value); },
    },
  });
  const fireChatAutomation = makeFireChatAutomation({
    channelExists: (channelId) => !!channelService.get(channelId),
    getAutomation: (automationId) => chatAutomationService.get(automationId),
    isChannelBusy: (channelId) => assistantService.isChannelBusy(channelId),
    fire: (automationId) => chatAutomationRunner.fire(automationId, null),
  });

  // One due schedule, whoever delivers it (workflow/cronFire.ts): the edition's
  // in-process scheduler (Community), or RunHQ's API over the signed cron-fire
  // route the cloud edition mounts. A `chat` owner starts an unattended turn in
  // its chat; a `project` owner is the deploy it scheduled after work landed.
  const fireSchedule: CronFireHandler | undefined = workflowSubsystem
    ? createCronFireHandler({
        triggerRouter: workflowSubsystem.triggerRouter,
        agentEntities: agentEntityService,
        jobService,
        runService: workflowSubsystem.runSvc,
        fireChatAutomation,
        fireScheduledDeploy: async (projectId: string) => {
          const result = await autoDeployService.fire(projectId);
          return result.started ? { accepted: true } : { accepted: false, reason: result.reason };
        },
      })
    : undefined;

  // Create HTTP app
  /** Built with the preview proxy's deps below; the privacy guard asks it which jobs a port belongs to. */
  let previewPortPrivacyRef: PreviewPortPrivacy | null = null;
  /** The OS account a uid is, when it is a job's (Isolate jobs: one uid per job). */
  const jobOfUid = (uid: number): string | null => {
    const principal = principalAccounts.byUid(uid)?.principal;
    return principal?.kind === 'job' ? principal.id : null;
  };
  // What the HTTP app started and must stop (HttpServerDeps.onShutdown), run by `close` below.
  const httpAppStops: Array<() => void | Promise<void>> = [];
  // The edition's routes: its own, and its job browsers'.
  const editionRoutes = composeEditionRoutes(editionRuntime.http, jobBrowsers?.http);
  const app = createHttpServer({
    edition: edition.edition,
    ...(edition.cliCommands ? { cliCommands: edition.cliCommands } : {}),
    ...(editionRoutes ? { editionRoutes } : {}),
    ...(editionRuntime.liveSessions ? { liveSessions: editionRuntime.liveSessions } : {}),
    onShutdown: (stop) => { httpAppStops.push(stop); },
    jobsOfPort: (port) => previewPortPrivacyRef?.jobsOfPort(port) ?? [],
    // A private job's processes (its uid, its terminals' trees) are listed to and signalled by its member alone.
    processPrivacy: new ProcessPrivacy({
      privacy: jobPrivacy,
      jobOfUid,
      rootPidsOfJob: (jobId) => {
        const channelId = jobService.get(jobId)?.channelId;
        const sessions = [...terminalSessionManager.getSessionsByJob(jobId), ...(channelId ? terminalSessionManager.getSessionsForAgent(channelId) : [])];
        return sessions.map((s) => s.pty.pid);
      },
    }),
    config,
    jobPrivacy,
    jobCoderMidTurn,
    pathAuthority,
    ...(jobBrowsers ? { browserJobs: jobBrowsers.browserJobs } : {}),
    startTime,
    db,
    auth,
    channelService,
    agentService,
    fileService,
    serverSettingsService,
    chatChannelService,
    chatAutomationService,
    chatActivity,
    ...(fireSchedule ? { fireSchedule } : {}),
    autoDeployService,
    autoFixTestsService,
    deployEnvironmentChangeLog,
    saveDeployEnvironments,
    deployAccess,
    deployFixLoopService,
    roleService,
    agentRunner: toolLoopRunner,
    terminalManager: terminalSessionManager,
    claudeCodeManager: claudeCodeSessionManager,
    codexChatManager: codexChatSessionManager,
    coderSandbox,
    jobEnv: coderJobEnv,
    claudeLoginService,
    codexLoginService,
    claudeAccountPool,
    runhqInference,
    dictationService,
    cloudDictation,
    projectService,
    agentEntityService,
    todoService,
    taskReadService: workspaceTaskReadService,
    canonicalTaskApi,
    jobService,
    jobCreator,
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
    newJobCoders,
    pushPreviewSetupProgress,
    channelTeardownService,
    jobLifecycleService,
    worktreeCleanup: jobWorktreeCleanup,
    openclawManager,
    localServersService,
    dockerServersService,
    eventBus,
    activityMonitor,
    logService,
    projectSecretsService,
    ...(editionRuntime.sensitiveValues ? { heldSecrets: () => editionRuntime.sensitiveValues!() } : {}),
    agentApprovals: agentSafety.approvals,
    configuredModels,
    coderGateways,
    projectRepoService,
    deployService,
    ...(github ? { github } : {}),
    attachmentStore,
    prAuditService,
    prMergeRegistry,
    ...(autoMergeService ? { autoMergeService } : {}),
    baseBranchSyncRegistry,
    baseSyncRecheck,
    projectSetupService,
    gitCredentialSecret,
    onSetJobStatus: tlrDeps.onSetJobStatus,
    serverSecretsService,
    projectSandboxService,
    sandboxSpawnService,
    sandboxMigrationScanner,
    projectWorktreeRulesService,
    workflowSubsystem,
    jobAdmissionController,
    approvalStore: workflowSubsystem?.approvalStore,
    operatorService,
    operatorApprovalService,
    activeGoalService,
    operatorQuestionService,
    operatorMemoryService,
    agentEditorChatService,
    // Same Haiku boundary StallAssessor receives — reused by the super-admin
    // /tests harness AI outcome judge (no second LLM client).
    callModel: callHaiku,
    serverModel: modelRouter,
    previewBootReporter: previewBootReporter ?? undefined,
  });

  // ---------------------------------------------------------------------------
  // Carry the retired task scheduler over to chat automations.
  //
  // A task could once be `scheduled` (a cron) or `delayed` (an instant), fired
  // by a 30-second tick inside this process. That tick could not work — the
  // machine suspends when idle — so every still-armed deferred task becomes a
  // SCHEDULE on a "Scheduled tasks" agent chat, held in the cloud, and the task
  // goes back to being a plain task. Idempotent: a converted task is no longer
  // deferred, so the next boot finds nothing.
  //
  // Nothing here may end the boot. A workspace that cannot reach the BE still
  // has to come up; the tasks it could not carry over keep their schedule on
  // the row, visible, for the next boot or for an operator.
  // ---------------------------------------------------------------------------
  const scheduledTaskResets: Promise<void>[] = [];
  try {
    const migration = await migrateScheduledTodosToChatAutomations({
      listTodos: () => workspaceTaskReadService.list({ serverId: config.serverId, includeArchived: true }),
      findOrCreateScheduledChat: (projectId) => findOrCreateScheduledTasksChat({
        serverId: config.serverId,
        listChannels: () => channelService.list(config.serverId, { type: 'chat' }),
        createChannel: (input) => channelService.create(input as Parameters<typeof channelService.create>[0]),
        // Announced exactly as `POST /chat/agent-chats` announces a new chat,
        // so a client with the sidebar open sees the room appear.
        onCreated: (channel) => {
          eventBus.emit('channel:change', channel, 'created');
          const chatCh = channelService.getChatChannel(channel.id);
          if (chatCh) eventBus.emit('chat-channel:change', chatCh, 'created');
        },
      }, projectId),
      createSchedule: ({ channelId, instruction, cron, timezone, runAt, createdBy, createdByName }) =>
        chatAutomationService.create(
          {
            kind: 'schedule',
            channelId,
            instruction,
            schedule: {
              ...(cron ? { cron } : {}),
              ...(timezone ? { timezone } : {}),
              ...(runAt !== undefined ? { runAt } : {}),
            },
          },
          { userId: createdBy, userName: createdByName },
        ),
      // Back to a plain task, through the canonical path `PATCH /todos/:id`
      // uses — the local row is a snapshot of the BE's, so clearing it here
      // alone would be undone by the next read.
      resetTodo: (todoId) => {
        const canonicalTaskId = todoService.getCanonicalTaskExecutionState(todoId)?.canonicalTaskId ?? null;
        if (!canonicalTaskId) throw new Error('task is not linked to a canonical record');
        scheduledTaskResets.push((async () => {
          await canonicalTaskApi.updateTask(canonicalTaskId, {
            type: 'regular',
            schedule: null,
            scheduledAt: null,
            timezone: null,
          });
          const refreshed = await workspaceTaskReadService.get(todoId);
          if (refreshed) eventBus.emit('todo:change', refreshed, 'updated');
        })().catch((err) => {
          // Loud on purpose: the schedule is already armed on a chat, so a task
          // still reading `scheduled` here would be carried over a SECOND time
          // by the next boot.
          console.error(
            `[migrateScheduledTodos] task ${todoId} was carried over but could NOT be reset to a plain task — ` +
            'reset it by hand before the next restart or it will be carried over twice:',
            err,
          );
        }));
      },
      projectOfTodo: (todo) => todo.projectId
        ?? (todo.channelId ? channelService.get(todo.channelId)?.projectId ?? null : null),
    });
    await Promise.all(scheduledTaskResets);
    const stillArmed = Object.keys(migration.failures).length;
    if (stillArmed > 0) {
      console.warn(`[migrateScheduledTodos] ${stillArmed} task(s) left as they are — see the errors above`);
    }
  } catch (err) {
    console.error('[migrateScheduledTodos] the carry-over failed; deferred tasks were left as they are:', err);
  }

  // ---------------------------------------------------------------------------
  // Admission-queue restart recovery
  //
  // Must run AFTER createHttpServer(): the widget coder launcher registers its
  // own resumer from inside there, and the kickoff resumer below needs the
  // workflow subsystem + editor-chat service wired above. A resumer registered
  // after recovery would be useless — the job would already have taken the
  // fail-loud path.
  // ---------------------------------------------------------------------------
  jobAdmissionController.registerResumer(
    KICKOFF_RESUME_KIND,
    makeKickoffResumer({
      config,
      jobService,
      channelService,
      eventBus,
      serverId: config.serverId,
      agentEntityService,
      agentConversationService: agentEditorChatService,
      workflowSvc: workflowSubsystem?.workflowSvc,
      triggerRouter: workflowSubsystem?.triggerRouter,
      terminalManager: terminalSessionManager,
      projectService,
      agentRunner: toolLoopRunner,
      db,
    }),
  );

  // Jobs the admission queue was holding when the process died: rebuild each
  // start from its persisted descriptor and put it back in the queue, so it
  // runs on its own as soon as the box is under threshold. Jobs whose start
  // can't be rebuilt are reset to 'idle' with a chat notice.
  jobAdmissionController.recoverQueuedJobs();

  // The HMAC key this workspace shares with the cloud API: /be stores
  // SHA256(SERVER_TOKEN) as `servers.token_hash`, so hashing our own
  // SERVER_TOKEN lands on the same secret. Null off-cloud (no SERVER_TOKEN),
  // where every consumer degrades to its pre-cloud behaviour.
  const previewSharedKey = config.serverToken ? deriveSharedKey(config.serverToken) : null;
  // A preview session token is a credential derived from its holder's
  // workspace session, so it dies with that session when they sign out of all
  // devices — judged here, the one place every consumer verifies it.
  const verifyLivePreviewSessionToken = (sharedKey: string, token: string): PreviewSessionClaims | null => {
    const claims = verifyPreviewSessionToken(sharedKey, token, Date.now());
    return claims && !networkPolicy.signedOut(previewCredential(claims)) ? claims : null;
  };
  // The key preview session tokens are signed with: the one shared with the cloud, else the edition's own (Community's
  // preview sign-in, edition/serverEdition.ts EditionPreviewSignIn). None: the preview cookie holds what authenticated.
  const previewSessionKey = previewSharedKey ?? editionRuntime.previewSignIn?.sessionTokenKey ?? null;
  const previewSessionTokens = previewSessionKey
    ? {
        verifyPreviewSessionToken: (token: string) => verifyLivePreviewSessionToken(previewSessionKey, token),
        mintPreviewSessionToken: (claims: PreviewSessionClaims) => signPreviewSessionToken(previewSessionKey, claims),
      }
    : {};
  // Preview sign-in tickets, and who may frame a preview: the edition's, when its app cannot hand previews a token.
  const editionPreviewSignIn = editionRuntime.previewSignIn;
  const previewSignInDeps = editionPreviewSignIn
    ? {
        redeemPreviewTicket: (ticket: string, target: { port: number; host: string }) =>
          editionPreviewSignIn.redeemTicket(ticket, target),
        frameAncestors: () => editionPreviewSignIn.frameAncestors(),
      }
    : {};

  // Build the internal preview handler (health probe + start-channel + widget bootstrap)
  const previewInternalHandler = createPreviewInternalRouter({
    auth,
    // The gateway must defer to the preview slot when the channel's project
    // runs in slot mode, or it spawns a second dev stack on the same commands.
    isSlotModeChannel: (channelId: string) => {
      const ch = channelService.get(channelId);
      if (!ch?.projectId) return false;
      return projectService.get(ch.projectId)?.previewMode === 'slot';
    },
    tracker: channelStartTracker,
    channelService,
    terminalManager: terminalSessionManager,
    cloudApiUrl: config.cloudApiUrl,
    serverId: config.serverId,
    sharedKey: previewSharedKey,
    ...(previewSharedKey
      ? {
          verifyPreviewSessionToken: (token: string) =>
            verifyLivePreviewSessionToken(previewSharedKey, token),
        }
      : {}),
    jobService,
    projectService,
    previewDomain: config.previewDomain || '',
    // A private job's channel and ports are its member's alone; its terminals run what it was created with.
    privacy: jobPrivacy,
    // Fails closed until the preview port map exists (below): with a private job, no port is anyone's to probe.
    mayReachPort: (port, userId) => (mayReachPreviewPort ? mayReachPreviewPort(port, userId) : !jobPrivacy.hasPrivateJobs()),
  });

  // The edition's ingress gate: every request and every upgrade passes it
  // before any handler below — the preview proxy, the SW routes, Hono, every
  // upgrade listener — sees it (auth/gatedServer.ts; cloud: the IP allowlist).
  const networkGate = networkAccess.ingressGate({
    isBeInternalToken: auth.isBeInternalToken ? (token) => auth.isBeInternalToken!(token) : undefined,
  });

  // The one request handler: the TCP listener's, and every isolated principal's Unix socket's (IsolationPolicy).
  /** Set once the preview port map exists (PreviewPortPrivacy, below); until then a private job refuses every port. */
  let mayReachPreviewPort: ((port: number, userId: string | null) => boolean) | null = null;
  /** Set with it: keeps a long-lived preview connection judged (closed when access is lost). */
  let watchPreviewPort: ((port: number, userId: string | null, close: () => void) => () => void) | null = null;
  // May someone without workspace access open this port (a project made its page there public)? One decision for
  // the HTTP path, the WebSocket path, the service-worker compose endpoint, and the watch that ends a public
  // visitor's open connection once it stops being true.
  // …and never on a plan without public ports: previews are then for the workspace's members only, which also
  // closes the staff preview token below (services/preview/EdgeAccess.ts; the cloud API says which, each heartbeat).
  const edgeAccess = new EdgeAccess({ onOwnComputer: edition.host.enrolledComputer });
  const isPreviewPortPublic = edgeAccess.forNonMembers((port: number): boolean =>
    isPortPublicWithService(projectService, config.serverId, port, prPreviewService, jobService));
  const publicPortAccess = new PublicPortAccess({ isPublic: isPreviewPortPublic });
  edgeAccess.onChange(() => void publicPortAccess.recheckAll());
  // Public switched off (or a tab's address moved): end what it let in now, not at the next interval.
  eventBus.on('project:change', () => void publicPortAccess.recheckAll());
  const ingress = edition.ingress;
  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // CF Workers can't override the outbound Host header (cross-zone
    // restriction), so the preview-router Worker forwards the user-facing
    // hostname in `X-RunHQ-Preview-Host` instead. Mirror it onto Host here
    // so every downstream consumer (fly-replay, preview-proxy, cookie
    // scoping) sees the right value with no further changes. Header is
    // never set when the request bypasses the Worker (e.g. gray-cloud DNS
    // direct-to-Fly), so this is a no-op in that path.
    const previewHostHeader = req.headers['x-runhq-preview-host'];
    if (typeof previewHostHeader === 'string' && previewHostHeader.length > 0) {
      req.headers.host = previewHostHeader;
    }

    const ownLoopbackPreviewHost = rewriteOwnLoopbackPreviewHost(
      req,
      config.port,
      config.previewDomain,
      process.env.SERVER_PUBLIC_URL,
    );

    // The edition refuses a request its routing edge should have sent to another instance (the cloud: a preview host
    // naming another Fly machine — ee/http/fly-replay.ts). Runs before any preview handler so every downstream path
    // is guaranteed to see the correct instance.
    if (!ownLoopbackPreviewHost && ingress?.rejectMisdirectedHttp(req, res)) return;
    // The preview edge asks a workspace on someone's own computer for its pass before it lets a stranger through.
    if (edition.host.enrolledComputer && edgeAccess.servePass(req, res)) return;
    try {
      if (!ownLoopbackPreviewHost) {
        // Preview proxy: per-port subdomain (with /preview-proxy/{port} fallback for local dev)
        const previewDeps: PreviewProxyDeps = {
          auth,
          serverSettingsService,
          serverId: config.serverId,
          previewDomain: config.previewDomain,
          clientUrl: config.clientUrl,
          hostExtraSuffix: getPreviewHostExtraSuffix(),
          isPortPublic: isPreviewPortPublic,
          watchPublicAccess: (port, close) => publicPortAccess.watch(port, close),
          ownPort: config.port,
          onPortActivity: (port) => prPreviewService.touchPort(port),
          networkSessions,
          // Fails closed until the boot wiring below has built the port map.
          mayReachPort: (port, userId) => (mayReachPreviewPort ? mayReachPreviewPort(port, userId) : !jobPrivacy.hasPrivateJobs()),
          watchPortAccess: (port, userId, close) => (watchPreviewPort ? watchPreviewPort(port, userId, close) : () => undefined),
          // Widget auto-inject. Resolved only for an HTML response — the
          // decision is a port→project resolution over the projects and jobs
          // tables plus, on a cache miss, a cloud-API fetch, which is far too
          // much to do for every one of the hundreds of module requests a dev
          // page makes (it capped the proxy at ~35 req/s when it ran eagerly
          // on every request). The config itself is fetched from the cloud
          // API on the first HTML response after boot and cached until
          // push-invalidated.
          htmlOnlySetupScript: async (req, port) => {
            if (!config.cloudApiUrl || !config.serverId) return null;
            const cookies = parseCookies(req.headers.cookie);
            // Auth cookie is now `preview_token-<scope>` (app-scoped on Fly,
            // machineId off Fly); the machineId-suffixed and unsuffixed names
            // are checked as fallbacks during the cookie-name transition window.
            const widgetCookieScope = getPreviewCookieScope(process.env.FLY_MACHINE_ID || '');
            const previewToken = getPreviewTokenCookie(cookies, process.env.FLY_MACHINE_ID || '', widgetCookieScope);
            // Any preview credential the browser holds is enough to ask the
            // question: whether to inject is a per-project flag, and the fetch
            // itself authenticates as this WORKSPACE (HMAC over the shared
            // SERVER_TOKEN-derived key), not as the viewer. The cookie is read
            // only to confirm someone is actually viewing a preview.
            if (!previewToken) return null;
            // Resolve port → projectId from the live job table. Fail closed if we
            // can't pin it down — never inject the wrong project's widget.
            const workspaceProjectId = resolveProjectIdForPortWithService(
              jobService,
              projectService,
              config.serverId,
              port,
            );
            const widgetCfg = await fetchPreviewWidgetConfig({
              serverId: config.serverId,
              workspaceProjectId,
              cloudApiUrl: config.cloudApiUrl,
              sharedKey: previewSharedKey,
              // Diagnostics only: names the port in the fail-closed log line
              // when nothing could be resolved from it.
              port,
            });
            return widgetCfg.shouldInject
              ? buildWidgetBootstrapScript(config.cloudApiUrl, config.previewWidgetJsUrl)
              : null;
          },
          // Name the previewed worktree inside the previewed page itself.
          // Only the workspace's single PR preview gets a badge — normal
          // workspace previews resolve to null here and are left untouched.
          memberOnlySetupScript: (port: number) => {
            // Badge + occupancy popup: names the occupant (and owner) inside
            // the previewed page, and — when the visitor's link carries a
            // __runhq_for marker for a different ticket — explains who holds
            // the slot, offers a warned take-over, and says how the visitor's
            // own preview ended. Injected for worktree AND main occupants:
            // main is exactly what an ended-preview visitor lands on in slot
            // mode, and the ended notice must reach them there.
            const occ = prPreviewService.occupantForPort(port);
            if (!occ) return null;
            return buildPreviewOccupancyScript({
              kind: occ.kind,
              jobId: occ.jobId,
              branch: occ.branch,
              ticketTitle: occ.jobId ? jobService.get(occ.jobId)?.name ?? null : null,
              startedByName: occ.startedByName,
              // Subdomain mode serves the API at the origin root; path mode
              // (local dev) nests everything under /preview-proxy/{port}.
              apiBase: config.previewDomain ? '' : `/preview-proxy/${port}`,
            });
          },
          occupancyApi: createPreviewOccupancyApi({
            slotService: prPreviewService,
            jobService,
            ticketForJob: async (jobId: string) => {
              const job = jobService.get(jobId);
              if (!job) return null;
              // Ticket title/description live on the canonical task (BE-backed
              // read-through); the job name is the offline fallback.
              if (job.todoId) {
                try {
                  const todo = await workspaceTaskReadService.get(job.todoId);
                  if (todo?.title) {
                    return {
                      title: todo.title,
                      description: todo.description ? todo.description.slice(0, 4000) : null,
                    };
                  }
                } catch { /* BE unreachable — fall back to the job name */ }
              }
              return job.name ? { title: job.name, description: null } : null;
            },
            watchCount: () => previewNotificationService.watchCount(),
            // Take-over deep-links into the app's own warned flow — the
            // preview origin exposes no mutations (see previewOccupancy.ts).
            jobPageUrl: (jobId: string, projectId: string) =>
              config.clientUrl
                ? `${config.clientUrl.replace(/\/$/, '')}/server/${config.serverId}/project/${projectId}/jobs/${jobId}`
                : null,
          }),
          previewGonePage: (port: number, memberView: boolean) => {
            // A live worktree occupant that stopped answering owns the story;
            // otherwise tell how the port's last occupancy ended.
            const occ = prPreviewService.occupantForPort(port);
            if (occ?.kind === 'worktree') {
              return buildPreviewGonePage(
                {
                  kind: 'crashed',
                  branch: occ.branch,
                  ticketTitle: occ.jobId ? jobService.get(occ.jobId)?.name ?? null : null,
                  startedByName: occ.startedByName,
                },
                memberView,
              );
            }
            const ended = prPreviewService.lastEndedForPort(port);
            return buildPreviewGonePage(
              ended
                ? {
                    kind: 'ended',
                    ended,
                    ticketTitle: ended.jobId ? jobService.get(ended.jobId)?.name ?? null : null,
                  }
                : null,
              memberView,
            );
          },
          ...(previewSharedKey
            ? {
                validateStaffPreviewToken: edgeAccess.forNonMembers((token: string, port: number) =>
                  verifyPreviewToken(
                    previewSharedKey,
                    token,
                    port,
                    Date.now(),
                    prPreviewService.jobIdForPort(port),
                  )),
              }
            : {}),
          ...previewSessionTokens,
          ...previewSignInDeps,
        };
        // Under a loopback preview domain (Community's default) no edge routes previews: they are this server's own
        // port and scheme, under the fixed loopback label (preview-host.ts), whatever machine it runs on.
        const loopbackOrigin = loopbackPreviewOriginOf(config);
        const swConfig: SwConfig = {
          machineId: loopbackOrigin ? loopbackOrigin.machineLabel : process.env.FLY_MACHINE_ID || '',
          previewDomain: config.previewDomain || '',
          mode: (config.previewDomain ? 'subdomain' : 'path') as 'subdomain' | 'path',
          serverPort: config.port,
          // Per-tenant Fly-app suffix — empty string when not on Fly.
          hostExtraSuffix: loopbackOrigin ? '' : getPreviewHostExtraSuffix(),
          loopbackOrigin,
        };
        const setupScript = buildSetupScript(swConfig);
        // The widget bootstrap is NOT part of this: its inject decision is
        // resolved per HTML response, on demand — see `htmlOnlySetupScript`
        // in `previewDeps` above.

        // Internal health probe (/__preview/health?port=N) — must come before SW/proxy handlers
        if (await previewInternalHandler(req, res)) return;
        // SW endpoints (/__runhq-sw.js, /__runhq-compose-sw)
        // The compose endpoint reads the previewed port for the caller, so the caller must be one the proxy would
        // let open that port: same decision, same inputs (preview-sw.ts SwAccess).
        if (await handleSwRequest(req, res, swConfig, {
          mayReadPort: async (swReq, port) => {
            const machineId = config.previewDomain
              ? parsePreviewSubdomain(swReq.headers.host, config.previewDomain)?.machineId ?? null
              : process.env.FLY_MACHINE_ID || '';
            return (await isPreviewPortAuthorized(swReq, port, previewDeps, machineId)).authorized;
          },
        })) return;
        // Transparent proxy (per-port subdomains, /preview-proxy/{port} path-based)
        if (await handleNewPreviewRequest(req, res, previewDeps, setupScript)) return;
        if (await handleNewPathBasedPreview(req, res, previewDeps, setupScript)) return;
      }

      // Convert Node request to Fetch API request
      const url = `http://${config.host}:${config.port}${req.url || '/'}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value) {
          headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        }
      }

      let body: BodyInit | undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        // Stream the body as a ReadableStream to preserve binary data.
        // Previously .toString() corrupted non-UTF-8 bytes (e.g. PNG 0x89 header).
        body = Readable.toWeb(req) as ReadableStream;
      }

      const request = new Request(url, {
        method: req.method,
        headers,
        body,
        // @ts-expect-error -- duplex is required for streaming body in Node.js
        duplex: 'half',
      });

      // The Node bindings (`@hono/node-server`'s HttpBindings shape) are what
      // `getConnInfo` reads the peer address from; without them the loopback
      // check on the internal assistant-turn routes fails closed.
      const response = await app.fetch(request, { incoming: req, outgoing: res });

      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      // Stream the response body instead of buffering with arrayBuffer().
      // arrayBuffer() blocks until the entire body is available, which hangs
      // forever for streaming responses (e.g. SSE from streamSSE). pipeline()
      // forwards chunks with backpressure AND ends the body when the client
      // goes away: a cancelled download stops reading its file (and closes
      // it) instead of waiting forever on a 'drain' a closed socket never sends.
      if (response.body) {
        try {
          await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), res);
        } catch (err) {
          // The client leaving mid-body is not a server error; anything else is
          // (pipeline has already destroyed the socket either way).
          if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('HTTP response stream error:', err);
        }
      } else {
        res.end();
      }
    } catch (err) {
      // Ensure the response is always ended, even if an error occurs.
      // Without this, unhandled exceptions in the async handler leave the
      // connection open and the browser loading indicator spinning forever.
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ success: false, error: 'Internal server error' }));
      }
      console.error('HTTP handler error:', err);
    }
  };

  // Create HTTP server
  // Without authentication, only this computer's own pages and tools may use
  // the server (auth/localOnlyGuard.ts); config.ts already bound it to loopback.
  // Otherwise the edition's own guard, when it has one (Community: browsers).
  const requestGuard = config.authMode === 'none' ? unauthenticatedLocalRefusal : edition.requestGuard?.(config);
  // Community serving other computers itself terminates TLS (TLS_CERT_FILE + TLS_KEY_FILE; config.ts).
  const tlsFiles = config.authMode === 'local' ? config.local?.tls ?? null : null;
  const httpServer: Server = tlsFiles
    ? new NetworkGatedTlsServer(
        networkGate,
        { cert: fs.readFileSync(tlsFiles.certFile), key: fs.readFileSync(tlsFiles.keyFile) },
        handleHttpRequest,
        requestGuard,
      )
    : new NetworkGatedServer(networkGate, handleHttpRequest, requestGuard);

  httpRequestHandler = handleHttpRequest; // the principal sockets serve the same handler as TCP from now on
  // Activates (and self-checks) at boot when the switch is already on, so the first launch does not pay for it.
  if (isolationPolicy.active()) void isolationPolicy.runSelfCheck().catch(() => undefined);
  // Turning the switch ON only affects NEW launches; job workloads started while it was off keep running as root and
  // could read a browser job's tokens or files. Relaunch/stop them (the boot restore path respawns terminals).
  eventBus.on('server-settings:change', (settings) => {
    if (settings.isolateJobs) {
      isolationPolicy.active();
      void isolationPolicy.enforceIsolation();
    }
  });

  // A private browser job's preview ports are its member's alone (services/preview/PreviewPortPrivacy.ts): mapped to
  // their job by allocation, PR-preview slot and the uid listening on them (each job its own uid with Isolate jobs).
  const previewPortPrivacy = new PreviewPortPrivacy({
    privacy: jobPrivacy,
    previewPortOf: (jobId) => jobService.get(jobId)?.previewPort ?? null,
    slotJobOfPort: (port) => prPreviewService.jobIdForPort(port),
    jobOfUid,
    knownUid: (uid) => principalAccounts.byUid(uid) !== null,
  });
  mayReachPreviewPort = (port, userId) => previewPortPrivacy.mayReach(port, userId);
  watchPreviewPort = (port, userId, close) => previewPortPrivacy.watch(port, userId, close);
  // A job made private, shared or unshared: every open preview connection is judged again at once.
  jobPrivacy.onChange(() => void previewPortPrivacy.recheckAll());
  previewPortPrivacyRef = previewPortPrivacy;

  // Auth-bearing deps for the preview WebSocket upgrade path. A WS upgrade must
  // clear the SAME authorization bar as the HTTP preview path — without this a
  // raw localhost pipe would expose the previewed app's WebSocket (HMR, data
  // channels) to unauthenticated callers. Mirrors the HTTP `previewDeps`
  // auth-relevant fields (session auth + staff token + public-port).
  const previewUpgradeDeps: PreviewProxyDeps = {
    auth,
    serverId: config.serverId,
    previewDomain: config.previewDomain,
    isPortPublic: isPreviewPortPublic,
    watchPublicAccess: (port, close) => publicPortAccess.watch(port, close),
    // Read when asked: these deps are built before the listener has its port (it may be assigned at listen).
    get ownPort() { return config.port; },
    onPortActivity: (port) => prPreviewService.touchPort(port),
    networkSessions,
    mayReachPort: (port, userId) => previewPortPrivacy.mayReach(port, userId),
    watchPortAccess: (port, userId, close) => previewPortPrivacy.watch(port, userId, close),
    ...(previewSharedKey
      ? {
          validateStaffPreviewToken: edgeAccess.forNonMembers((token: string, port: number) =>
            verifyPreviewToken(
              previewSharedKey,
              token,
              port,
              Date.now(),
              prPreviewService.jobIdForPort(port),
            )),
        }
      : {}),
    ...previewSessionTokens,
    ...previewSignInDeps,
  };

  // Preview proxy WebSocket upgrade handlers (before Fly.io routing)
  httpServer.on('upgrade', (req, socket, head) => {
    // Mirror X-RunHQ-Preview-Host onto Host for the WS upgrade path too
    // (see HTTP handler above for rationale).
    const previewHostHeader = req.headers['x-runhq-preview-host'];
    if (typeof previewHostHeader === 'string' && previewHostHeader.length > 0) {
      req.headers.host = previewHostHeader;
    }
    const ownLoopbackPreviewHost = rewriteOwnLoopbackPreviewHost(
      req,
      config.port,
      config.previewDomain,
      process.env.SERVER_PUBLIC_URL,
    );
    // Misdirected upgrades: same contract as the HTTP path above.
    if (!ownLoopbackPreviewHost && ingress?.rejectMisdirectedUpgrade(req, socket)) return;
    // Per-port subdomain WS proxy + /preview-proxy/{port} path-based fallback.
    // These claim the socket synchronously (the app-WS listener bails on
    // preview hosts), then authorize before proxying — a tokenless upgrade is
    // rejected, never piped.
    if (!ownLoopbackPreviewHost && handleNewPreviewUpgrade(req, socket, head, previewUpgradeDeps)) return;
    if (!ownLoopbackPreviewHost && handleNewPathBasedPreviewUpgrade(req, socket, head, previewUpgradeDeps)) return;
  });


  // The microphone's own socket for Claude dictation (binary audio, so not /ws).
  attachDictationSocket({
    httpServer,
    dictation: dictationService,
    authorize: async (token, network) => {
      const result = await auth.authenticate(token, network);
      if (result.reason === 'network' && result.network) return { verdict: 'network', refusal: result.network };
      if (!result.success) return { verdict: 'unauthenticated' };
      if (!mayDictateWithCoders(config, roleService, result)) return { verdict: 'forbidden' };
      return { verdict: 'ok', credential: result.credential ?? { userId: result.userId ?? null } };
    },
    cloud: cloudDictation,
    ...(upgradeCredential ? { upgradeCredential } : {}),
    networkSessions,
    previewDomain: config.previewDomain ?? undefined,
    ...(editionRuntime.dictationRelays ? { relays: editionRuntime.dictationRelays } : {}),
  });

  // The edition's browsers' own sockets (cloud: the RunHQ desktop link), judged by the network policy.
  jobBrowsers?.attachToHttpServer(httpServer, { networkPolicy, networkSessions });

  // Create WebSocket server
  wsServer = createWsServer({
    httpServer,
    privacy: jobPrivacy,
    ...(jobBrowsers ? { editionMessages: jobBrowsers.wsMessages } : {}),
    agentService,
    channelService,
    roleService,
    projectService,
    jobService,
    groupChatService,
    chatMentionNotifier,
    assistantService,
    serverId: config.serverId,
    authMode: config.authMode,
    terminalManager: terminalSessionManager,
    coderSandbox,
    jobEnv: coderJobEnv,
    claudeCodeManager: claudeCodeSessionManager,
    codexChatManager: codexChatSessionManager,
    fileService,
    networkSessions,
    ...(upgradeCredential ? { upgradeCredential } : {}),
    onAuthenticate: async (token, network) => {
      const result = await auth.authenticate(token, network);
      // Store valid auth tokens so GroupChatService can make API calls (never a local session: it leaves no server).
      if (result.success && token && result.userId && auth.mode !== 'local') {
        toolLoopRunner.setExternalAuthToken(`ws_${result.userId}`, token);
      }
      return result;
    },
    eventBus,
    activityMonitor,
    jobActivityMonitor,
    previewDomain: config.previewDomain,
    workflowStateChannel: workflowSubsystem?.workflowStateChannel,
    workflowEngine: workflowSubsystem?.engine,
  });

  // Notification push: every time a status update triggers a notification on
  // the BE, the response carries it back through CanonicalTaskApiClient.
  // Push to the recipient's connected WS sockets so they get sub-second in-app
  // delivery without a separate browser-to-BE WebSocket connection.
  notificationSink.onNotificationEmitted((notification) => {
    if (!wsServer) return;
    // Through sendToUser, so the privacy filter sees it like every other send (a notice naming a private job
    // reaches nobody but its member).
    const delivered = wsServer.sendToUser(notification.user_id, { type: 'notification:new', notification } as unknown as ServerMessage);
    if (delivered === 0) {
      // Recipient isn't currently connected to this server. That's fine — the
      // notification still lives in the BE; the next /api/notifications fetch
      // (on focus or app boot) will pick it up.
      console.log(`[notifications] no live sockets for recipient ${notification.user_id} (notification ${notification.id} stored)`);
    }
  });

  // Start activity monitors
  activityMonitor.start();
  jobActivityMonitor.start();

  // Periodically mark stale completed jobs as idle (every 10 minutes)
  const STALE_JOB_CHECK_INTERVAL_MS = 10 * 60 * 1000;
  const COMPLETED_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
  every(() => {
    const allJobs = jobService.listByServer(config.serverId);
    const now = Date.now();
    for (const job of allJobs) {
      if (job.status === 'completed' && job.closedAt && (now - job.closedAt) > COMPLETED_EXPIRY_MS) {
        const updated = jobService.updateStatus(job.id, 'idle');
        if (updated) {
          console.log(`[Server] Auto-transitioned job ${job.id} from completed to idle (closed ${((now - job.closedAt) / 3600000).toFixed(1)}h ago)`);
          eventBus.emit('job:change', updated, 'updated');
        }
      }
    }
  }, STALE_JOB_CHECK_INTERVAL_MS);

  // Catch every linked project's base branch up with GitHub, ONCE per boot,
  // when the edition says the server is in contact with what its fetches
  // authenticate through (cloud: the first successful registration or
  // heartbeat — the BE tells an online workspace about pushes to its base as
  // they happen, but deliberately not a sleeping one). Fast-forward only,
  // best-effort, never blocks startup.
  let bootBaseReconciled = false;
  const catchUpLinkedBases = (): void => {
    if (bootBaseReconciled) return;
    bootBaseReconciled = true;
    // First the syncs a deploy deferred before the restart: they know
    // whose merges they carry, which the catch-up's own pass cannot.
    void deferredBaseSyncs.resume()
      .catch((err) => console.warn('[deferred-base-sync] boot resume failed:', err))
      .then(() => reconcileAllLinkedBases({
        serverId: config.serverId,
        trigger: 'boot',
        why: 'boot',
        projectService,
        projectRepoService,
        eventBus,
      }))
      .catch((err) => console.warn('[base-branch-boot] reconcile failed:', err))
      // Then auto-merge's own catch-up: a PR that became ready while this
      // workspace was down has no trigger left to bring it back. After the
      // bases, so its conflict probes measure against what GitHub has.
      .then(() => autoMergeService?.sweep())
      .catch((err) => console.warn('[auto-merge] boot catch-up failed:', err));
  };

  // A taken port is the edition's call (edition/takenPort.ts): the cloud frees it, Community refuses to start.
  await listenWithTakenPortPolicy(httpServer, config.port, config.host, edition.takenPort);

  // Server is now listening - run post-listen setup
  await (async () => {
      // Get the actual port (important when config.port is 0 for auto-assignment)
      const addr = httpServer.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
      // Update config with actual port for consistency
      config.port = actualPort;
      console.log(`[Server] HTTP server running at http://${config.host}:${actualPort}`);
      console.log(`[Server] WebSocket server running at ws://${config.host}:${actualPort}`);
      logService.info('lifecycle', 'Server started successfully', { port: actualPort, host: config.host });

      // Install the `runhq` CLI for terminal sessions (Unix only).
      if (process.platform !== 'win32') {
        try {
          const { mkdirSync, readFileSync, rmSync } = await import('fs');
          const { join, resolve } = await import('path');
          const binDir = resolve(config.dataDir, 'bin');
          mkdirSync(binDir, { recursive: true });

          // Install the `runhq` CLI — the coder's only way to mark a job done —
          // both on the terminal PATH and in /usr/local/bin, where a `bash --login`
          // agent shell can still find it. See services/runhqCli.ts for why both
          // copies are real files rather than a link into this data dir.
          const { binPath: runhqPath, warnings: cliWarnings } = installRunhqCli(binDir, { editionCommands: edition.cliCommands ?? [] });
          for (const warning of cliWarnings) {
            console.warn(`[Server] ${warning}`);
          }

          // Earlier servers wrote a `runhq-browser` opener (BROWSER / xdg-open → the retired headless browser pool).
          // Both files outlive this code — the data dir is a volume, and Fly keeps the root filesystem's writable
          // layer across image updates — and the wrapper would make every `xdg-open` "succeed" into a route that
          // no longer exists. Removed while they are still exactly what was written, so a user's own xdg-open stays.
          const openerPath = join(binDir, 'runhq-browser');
          const xdgOpenPath = '/usr/local/bin/xdg-open';
          const readOr = (file: string) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
          if (readOr(xdgOpenPath) === `#!/bin/sh\nexec "${openerPath}" "$@"\n`) rmSync(xdgOpenPath, { force: true });
          if (readOr(openerPath)?.includes('/internal/open-browser')) rmSync(openerPath, { force: true });

          terminalSessionManager.setExtraEnv({
            PATH: `${binDir}:${process.env.PATH || ''}`,
            RUNHQ_BIN_DIR: binDir,
            RUNHQ_SERVER_PORT: String(actualPort),
            RUNHQ_PREVIEW_DOMAIN: config.previewDomain || '',
            RUNHQ_MACHINE_ID: edition.host.machineId ?? '',
          });
          console.log(`[Server] RunHQ terminal helper created at ${runhqPath}`);
        } catch (err) {
          console.warn(`[Server] Failed to install the runhq terminal helper:`, err);
        }
      }

      // What the edition does once the server listens (cloud: the tunnel
      // self-check, registration and heartbeats). Awaited: the first model call
      // and policy read of this boot see what the cloud answered.
      try {
        await editionRuntime.onListening?.({
          httpServer,
          connectedClients: () => wsServer?.clients.size ?? 0,
          hasAgentActivity: () => activityMonitor.hasAnyActivity(),
          catchUpLinkedBases,
          auth,
          cloudAnswerObservers: [...(hostedAi ? [hostedAi.planObserver] : []), edgeAccess],
        });
      } catch (err) {
        console.error('[Server] The edition\'s post-listen step failed:', err);
      }

      // An in-process scheduler fires from here on: what came due while the
      // server was down fires now, into a server that listens with every service up.
      if (fireSchedule) scheduler?.start?.(fireSchedule);

      console.log(`[Server] Ready!`);

      // Restore running OpenClaw agents (check both legacy agents table and unified channels)
      const openclawChannels = channelService.listOpenClawChannels();
      if (openclawChannels.length > 0) {
        console.log(`[Server] Restoring ${openclawChannels.length} OpenClaw agent(s)...`);
        for (const channel of openclawChannels) {
          try {
            const { port, pid } = await openclawManager.spawnAgent(channel.id);
            channelService.updateOpenClawInfo(channel.id, port, pid);
            console.log(`[Server] Restored OpenClaw agent ${channel.id} on port ${port}`);
          } catch (err) {
            console.error(`[Server] Failed to restore OpenClaw agent ${channel.id}:`, err);
            channelService.updateOpenClawInfo(channel.id, null, null);
          }
        }
      }
  })();

  // ── Shutdown reason tracking ────────────────────────────────────────────
  // Write the shutdown reason to a file on persistent storage so the NEXT boot
  // can report WHY the previous instance stopped. This is the key piece that
  // makes restart logs actually useful.
  const shutdownReasonPath = path.join(config.dataDir, '.last-shutdown-reason.json');

  function writeShutdownReason(reason: string, details?: Record<string, unknown>) {
    try {
      const data = {
        reason,
        timestamp: new Date().toISOString(),
        pid: process.pid,
        uptimeMs: process.uptime() * 1000,
        ...details,
      };
      fs.writeFileSync(shutdownReasonPath, JSON.stringify(data));
      // Also append to the restart history log for a complete timeline
      const restartLogPath = path.join(config.dataDir, 'restart-history.jsonl');
      fs.appendFileSync(restartLogPath, JSON.stringify({ event: 'shutdown', ...data }) + '\n');
    } catch {}
  }

  // Log uncaught errors to the DB so they appear in the settings Logs panel.
  // These handlers are per startServer() instance and must be removed on close
  // because tests create and tear down many sqlite-backed servers in one process.
  const onUncaughtException = (err: Error) => {
    try { logService.error('error', `Uncaught exception: ${err.message}`, { stack: err.stack }); } catch {}
    writeShutdownReason('uncaught_exception', { error: err.message, stack: err.stack });
    postServerLog(`**Uncaught Exception**\n\`\`\`\n${err.message}\n${err.stack?.split('\n').slice(0, 5).join('\n') || ''}\n\`\`\``);
  };
  const onUnhandledRejection = (reason: any) => {
    try { logService.error('error', `Unhandled rejection: ${reason?.message || String(reason)}`, { stack: reason?.stack }); } catch {}
    writeShutdownReason('unhandled_rejection', { error: reason?.message || String(reason), stack: reason?.stack });
    postServerLog(`**Unhandled Promise Rejection**\n\`\`\`\n${reason?.message || String(reason)}\n\`\`\``);
  };
  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);

  // Close function for graceful shutdown
  const close = async (signal?: string): Promise<void> => {
    console.log(`[Server] Shutting down... (signal: ${signal || 'unknown'})`);
    writeShutdownReason('graceful_shutdown', { signal: signal || 'unknown' });
    postServerLog(`**Server Shutting Down** (signal: ${signal || 'unknown'}) at ${new Date().toISOString()}`);
    try { logService.info('lifecycle', 'Server shutting down', { signal: signal || 'unknown' }); } catch {};
    process.off('uncaughtException', onUncaughtException);
    process.off('unhandledRejection', onUnhandledRejection);

    // Record running deploys as interrupted FIRST — before any await below lets
    // a PTY exit land, and before closeAll() hangs them up and drops their logs.
    // Otherwise a deploy's tests killed by this shutdown read as tests failed.
    // Nothing applied mid-shutdown: a deferred sync stays on disk for the next boot.
    deferredBaseSyncs.stop();
    deployService.prepareShutdown();
    autoDeployService.stop();

    // What the edition attached (cloud: heartbeats, mirrors, reporters).
    try {
      await editionRuntime.close();
    } catch (err) {
      console.warn('[Server] Edition shutdown failed:', err);
    }

    // What the HTTP app started (the live-transcript follower and mirror), last started first.
    for (const stop of [...httpAppStops].reverse()) {
      try {
        await stop();
      } catch (err) {
        console.warn('[Server] HTTP app teardown step failed:', err);
      }
    }

    // Stop re-judging sockets against the network policy
    networkSessions.stop();

    // Stop the activity monitors and the periodic sweeps (they read the DB closed below)
    activityMonitor.stop();
    jobActivityMonitor.stop();
    for (const timer of serverTimers.splice(0)) clearInterval(timer);
    workflowSubsystem?.stop();
    // No schedule fires into a server shutting down; its pending writes settle before the DB closes.
    await scheduler?.stop().catch((err) => console.warn('[Server] Scheduler shutdown failed:', err));
    autoMergeService?.stop();
    chatTriggerWatcher.stop();
    monitoringService.stop();

    // Stop auto-close-deployed-jobs reaper
    autoCloseDeployedJobsService.stop();
    deployAuditJobReaper.stop();

    // Release the base-sync recheck's git-dir watches
    baseSyncRecheck.dispose();

    // Stop watching the owner's coder sign-in
    coderCredentialSync.stop();
    // The browsers' links and their availability re-check (which reads settings from the DB closed below).
    await jobBrowsers?.stop();
    void isolationPolicy.close();
    claudeAccountPool.stop();
    runhqInference?.stop();
    // The egress proxy and anything else the agent-safety policy started.
    await agentSafety.close().catch((err) => console.warn('[Server] Agent safety shutdown failed:', err));

    // Stop CPU + memory samplers and the admission release loop
    cpuMonitor.stop();
    memoryMonitor.stop();
    jobAdmissionController.stop();


    // Shutdown all OpenClaw Gateways
    await openclawManager.shutdown();

    // Shutdown Docker servers service (note: containers persist)
    if (dockerServersService) {
      await dockerServersService.shutdown();
    }

    // Persist terminal scrollback to disk BEFORE closing sessions.
    // This must happen first — closeAll triggers onExit for each session,
    // and sequential exits would corrupt the manifest if not pre-persisted.
    terminalSessionManager.prepareShutdown();
    terminalSessionManager.closeAll();

    // Give terminal processes (especially Claude Code) time to flush their
    // session data to disk before we tear down the rest of the server.
    // Claude Code writes session JSONL files via buffered I/O — without this
    // delay, pty.kill() (SIGHUP) fires and the server exits before Claude Code
    // can flush, causing recent conversation messages to be lost on resume.
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Flush all filesystem buffers to disk. Terminal processes (Claude Code)
    // write session data that sits in the Linux page cache. Without an explicit
    // sync, a fast shutdown or force-kill loses unflushed pages.
    try { execSync('sync'); } catch {}

    // Disconnect SSH connections
    await sshService.disconnectAll();

    // Close WebSocket server
    if (wsServer) {
      await wsServer.close();
    }

    // Close HTTP server
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });

    // Close database
    closeDb();

    // Final filesystem sync — ensures DB WAL and any remaining dirty pages
    // are flushed before the process exits and the VM shuts down.
    try { execSync('sync'); } catch {}

    console.log('[Server] Shutdown complete');
  };

  return {
    httpServer,
    wsServer: wsServer!,
    db,
    config,
    close,
    jobShellEnv,
  };
}
