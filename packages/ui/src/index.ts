// Platform utilities (isElectron/isWeb detection)
export * from './lib/platform';

// Runtime platform abstraction (Storage, SecureStorage, Env, Navigator, Timing)
export * as Platform from './platform';
export { configurePlatform, platform } from './platform';
export { createWebPlatform } from './platform/web';

// Ambient global types (window.server bridge) are declared in
// ./types/window.d.ts. Because the package's tsconfig `include: ["src"]`
// picks up every `.d.ts` inside src/, the `declare global` augmentation is
// active for everything compiled in this package — no runtime import needed
// (a runtime import would break the bundler, since .d.ts has no JS output).
// Consumers that need the same augmentation should use a triple-slash
// reference (see client/src/types/window.d.ts).

// Shared DTO types (mirrors of server contracts used by the bridge)
export type {
  SandboxAllowlistEntryDTO,
  SandboxStateDTO,
  SandboxScanSuggestion,
  SandboxScanResultDTO,
} from './types/sandbox';

export type { WorktreeRulesStateDTO } from './types/worktreeRules';
export type {
  UsageComponent, ComponentCents, UsageComponentTotal, UsageComponentBreakdown, UsageDimensionRow,
  BillingPayment, BalanceStatement, BillingStatements,
} from './types/usage';
export { isUserFacingServer, isByodServer } from './lib/serverKinds';
export { joinDictation, transcriptOf } from './lib/dictation/types';
export { dictatedField, type DictatedField } from './lib/dictation/field';
export { entitledDictationEngines } from './lib/dictation/entitled';
export type { DictationTranscript, DictationHandlers, DictationSession } from './lib/dictation/types';
export { startClaudeDictation, type ClaudeDictationCopy, type PcmCapture, type OpenPcmCapture } from './lib/dictation/claudeEngine';
export { startCodexDictation, type CodexDictationCopy, type CodexDictationPlatform, type CodexPeerConnection } from './lib/dictation/codexEngine';

// Stores
export {
  useConnectionStore,
  useIsOwner,
  useIsAdmin,
  useHasPermission,
  hasCloudRecord,
  ConnectSupersededError,
} from './stores/connectionStore';
export type { ConnectionState } from './stores/connectionStore';

export {
  useAuthStore, bootstrapAuth, registerLogoutTask, AUTH_SECURE_STORAGE_KEYS,
  configureSessionAuthority, hasSessionAuthority, canRenewSession, applySessionAuthorityTokens,
  configureAuthBackend, authBackend,
} from './stores/authStore';
export type { AuthBackend, BootstrapAuthOptions, SessionAuthority, SessionAuthorityRefreshResult } from './stores/authStore';
export type { MfaEnforcement } from './stores/authStore';

export {
  useUserDirectoryStore,
  useUserDirectory,
  useUserDirectoryFor,
  useUserDirectoryStatus,
} from './stores/userDirectoryStore';
export type { DirectoryUser, UserDirectoryStatus } from './stores/userDirectoryStore';

export {
  useServerStore,
  useCurrentCloudServer,
  useCloudServerList,
  useServerLimits,
  setupCloudServerListeners,
  CloudServerDeleteError,
  onServerListFetched,
} from './stores/serverStore';
export type { CloudServer, ServerLimits, ServerListSnapshot } from './stores/serverStore';

export {
  useProjectStore,
  useProject,
  useProjectList,
  useSelectedProject,
  useHighlightedProjectId,
  useHighlightTick,
} from './stores/projectStore';

export {
  rememberLastProject,
  readLastProject,
  resolveEntryProject,
} from './stores/lastProjectMemory';
export type { EntryProjectInput } from './stores/lastProjectMemory';

export {
  useJobStore,
  useJob,
  useJobLifecycleOp,
  useJobsByProject,
  useArchivedJobsByProject,
  useActiveJobs,
  registerTodoStoreAdapter,
  registerWorkflowStoreAdapter,
} from './stores/jobStore';
export type { TodoStoreAdapter, WorkflowStoreAdapter, NewJobSeed, JobLifecycleOp } from './stores/jobStore';
export {
  useJobStartsStore,
  useJobStartsByProject,
  startJobInBackground,
  retryJobStart,
  dismissJobStart,
  editJobStart,
  clearJobStarts,
} from './stores/jobStarts';
export type { JobStart, JobStartSpec } from './stores/jobStarts';
export { useInstanceStore } from './stores/instanceStore';
export type { IndexedTerminalInstance, IndexedClaudeInstance, IndexedInstance, IndexedCoderTerminal } from './stores/instanceStore';

export { useTabStore } from './stores/tabStore';
// The tool registry: the catalog (from the protocol package) plus the UI's
// own bindings — see packages/ui/src/tools.
export {
  TOOL_IDS, TOOLS, TOOL_DEFINITIONS, TOOL_CATEGORIES, TOOL_CATEGORY_IDS,
  OFFERED_TOOL_IDS, DEFAULT_TOOL, DEFAULT_STRIP_TOOLS,
  LEGACY_TOOL_ALIASES, RETIRED_TOOLS, retiredToolSection, retiredToolSettings,
  toolPlaces, isToolSection, isToolView, isToolPlace, toolPlaceIds, defaultToolSection, resolveToolDestination, resolveToolPlace,
  toolPlaceSection, toolPlaceView, toolPlaceLabel, isOfferedTool, isToolId, resolveToolId, toolById, searchTools,
  toolActivityCount, toolWaitingTitle, dashboardCardsFor, dashboardCardById, resolveDashboardCardId, dashboardCardId,
  orderDashboardCards, enabledTools, TOOL_DASHBOARD_CARD_ENTRIES,
} from './tools';
export type {
  ToolId, ToolSpec, ToolCatalogEntry, ToolActivity, ToolActivityCount, ToolWaiting, ToolCategoryMeta, ToolCategoryId, ToolPlacement,
  ToolRequirement, ToolStatus, ToolDashboardCardSpec, ToolDashboardCardSize, ToolDashboardCardEntry,
  ToolDashboardCardId, ToolDashboardSurface, RetiredTool, ToolPlaces, ToolPlaceDestination,
  CoreToolId, EditionToolId, CoreDashboardCardId, EditionDashboardCardId,
} from './tools';
export {
  DEFAULT_SELECTION, LIBRARY_SELECTION, defaultPaneLayout, selectionKey, selectionTool, selectionsEqual,
  layoutFromWire, layoutToWire, retiredPlaceFromWire,
} from './types/paneSelection';
export type { PaneSelection, ToolSelection, ProjectPaneLayout, PaneLayoutWire } from './types/paneSelection';

// The shell's navigation rules (the web's channel pane, the app's drawer).
export * from './shell';

export {
  useAgentStore,
  useAgent,
  useAgentsMap,
  useSelectedAgent,
  useAgentsByGroup,
  useAgentStreaming,
  useAgentThinking,
  useConversationLoading,
  protectAgentReorder,
  findOptimisticUserMessageEchoIndex,
  mergeAndOrderAgentMessages,
} from './stores/agentStore';
export type {
  AgentChatMessage,
  ExecutingTool,
  ExecutionStep,
} from './stores/agentStore';

export {
  useChannelStore,
  useChannels,
  useSelectedChannelId,
  usePreviousChannelId,
  useSelectedChannel,
  useChannel,
  useAgentConversation,
  useChatMessages,
  useChannelExecutingTools,
  useIsChannelStreaming,
  useHasMoreHistory,
  useIsLoadingHistory,
  useTypingAgents,
  useChannelAgents,
  useChannelsByProject,
  useChatChannelsByProject,
  useChatChannelsForProjects,
  useServerChatRooms,
  selectChatChannelsForProject,
  channelMatchesTab,
  backsWorkspaceTab,
  useUncategorizedChannels,
  useAllChatChannels,
  useChannelsByType,
  isNavigableChannel,
  agentFromChannel,
} from './stores/channelStore';

export { resolveProjectTabs, resolveProjectPrPreviewStartCommands, findProjectFilesChannelId, useProjectFilesChannelId } from './lib/projectTabs';
export { isOpenTodo } from './lib/todoCounts';
export {
  countProjectToolCounts, useProjectToolCounts,
  isJobWaitingToMerge, selectJobsWaitingToMerge, useJobsWaitingToMerge, NO_MERGE_VERDICTS,
  type ProjectToolCounts, type ToolCount, type ToolCountSources, type CountedJob, type CountedTodo,
} from './lib/toolCounts';
export { isTodoAwaitingHuman, isTodoAwaitingDeploy } from './utils/todoView';
export { JOB_TABS, isJobTab, taskJobTab, compareNotStarted, notStartedTasks, archivedTabRows } from './utils/jobTabs';
export type { JobTab, ArchivedRow } from './utils/jobTabs';
export {
  TICKET_VIEWS, isTicketView, ticketView,
  TICKET_AGENTS, isLiveJob, ticketAgent,
  TICKET_STAGES, ticketStage,
  TICKET_SOURCES, ticketSource, ticketCreatorKey, creatorMemberId, creatorAppUserId, creatorRank, matchesCreator,
  EMPTY_TICKET_FILTER, isTicketFilterEmpty, matchesTicketFilter,
  TICKET_GROUP_BYS, isTicketGroupBy, groupTickets,
} from './utils/tickets';
export type {
  TicketView, TicketAgent, LiveJobLookup, TicketStage, TicketStageInfo, TicketSource,
  TicketCreatorKey, TicketFilter, TicketGroupBy, TicketGroup, TicketGroupContext,
} from './utils/tickets';
export { useTodoCommentCountStore, useTodoCommentCount, resetTodoCommentCounts } from './stores/todoCommentCountStore';

export { useUnreadStore, useUnreadCount, useChatUnreadCounts } from './stores/unreadStore';
export { useChatActivityStore, useActiveChatCount } from './stores/chatActivityStore';
export { useChatSessions } from './stores/chatSessions';
export { splitChatContent, chatUploadDisplayName, chatUploadMarker } from './utils/chatContent';
export type { ChatContentPart } from './utils/chatContent';
export type { ChatSessions, ChatSessionGroup } from './stores/chatSessions';
export { appendTraceEvent, traceEventsFor, loadTrace, useTurnTrace, __resetTurnTracesForTest } from './stores/turnTraceStore';
export {
  useChatDockStore, isChatChannelInView, useChatChannelInView, useChatDockChannelId, DEFAULT_CHAT_DOCK_VIEW,
} from './stores/chatDockStore';
export type { ChatDockView } from './stores/chatDockStore';

export { useNotificationsStore } from './stores/notificationsStore';
export type { InboxScope } from './stores/notificationsStore';
export {
  NOTIFICATION_FILTERS, notificationKind, matchesNotificationFilter, availableNotificationFilters, eventTypesOfFilter,
} from './lib/notificationFilters';
export type { NotificationFilter, NotificationKind } from './lib/notificationFilters';

export { useNotificationMutesStore } from './stores/notificationMutesStore';
export type { MuteScope } from './stores/notificationMutesStore';
export { useServerNotificationModesStore, SERVER_NOTIFICATION_MODES } from './stores/serverNotificationModesStore';
export type { ServerNotificationMode } from './stores/serverNotificationModesStore';

export {
  usePresenceStore,
  useConnectedUsers,
  useConnectedUserCount,
} from './stores/presenceStore';

export {
  useOperatorChannelStore,
  subscribeToActiveGoalEvents,
} from './stores/operatorChannelStore';
export type { ActiveGoal } from './stores/operatorChannelStore';

export { useServerStatusStore, selectServerVersionLabel, useServerCapability, useProjectBaseDir } from './stores/serverStatusStore';
export type { SystemUsage, ServerInfoProbe } from './stores/serverStatusStore';

export { useServerSettingsStore } from './stores/serverSettingsStore';

export {
  useAutoHealStore,
  installAutoHealSubscription,
} from './stores/autoHealStore';
export type { AutoHealUiState } from './stores/autoHealStore';

export {
  useRoleStore,
  useServerRoles,
  useUserRoles,
  useEveryoneRole,
  useChannelOverrides,
  useCategoryOverrides,
  useAgentOverrides,
  useProjectOverrides,
} from './stores/roleStore';

export {
  useOrganizationStore,
  useOrganization,
  useOrgMembers,
  useSharedTasks,
  usePendingInvites,
} from './stores/organizationStore';
export type {
  OrgRole,
  OrganizationInfo,
  OrgMember,
  PendingInvite,
  SharedTaskInfo,
} from './stores/organizationStore';

export {
  useEntitlementsStore,
  useMyEntitlements,
  useServerEntitlements,
  loadMyEntitlements,
  loadServerEntitlements,
  refreshEntitlements,
  ENTITLEMENTS_STALE_MS,
  resetEntitlementsForTests,
} from './stores/entitlementsStore';
export type { EntitlementsAnswer, WorkspaceEntitlementsAnswer, PlanEntitlements, PlanId } from './types/entitlements';
export {
  purchasesInApp,
  capabilitiesOf,
  missingCapability,
  upgradeOffer,
  upgradeOfferForRefusal,
  teamIsFull,
  isPlanRefusalCode,
  PLAN_REFUSAL_CODES,
  workspaceCapabilitiesOf,
  serverAiBlocker,
  maySignInCoders,
  AI_SIGN_IN_REQUIRED_CODE,
  OWNER_SIGN_IN_ONLY_CODE,
} from './platform/purchases';
export type { Capability, PlanCapability, WorkspaceCapability, UpgradeOffer, PlanRefusalCode, ServerAiBlocker } from './platform/purchases';

export { useActivityStore, useTodoUnseenCount } from './stores/activityStore';

export {
  useTodoStore,
  useTodo,
  useTodoStatus,
  selectTodoStatus,
  useTodosByProject,
  useTodosByChannel,
  useActiveTodoIdsKey,
  useTodosByChannels,
  useTodoIndexByChannels,
  useActiveTodoIdsKeyMulti,
  registerStatusRegressionConfirmer,
} from './stores/todoStore';
export type { StatusRegressionRequest, StatusRegressionConfirmer } from './stores/todoStore';

export {
  useAgentEntityStore,
  useAgentEntity,
  useAgentEntityList,
} from './stores/agentEntityStore';

export {
  useAppStore,
  PROJECT_SETTINGS_SECTIONS,
  DEPLOY_SETTINGS_TABS,
  isDeploySettingsTab,
  projectSettingsTabs,
  isSettingsTabOf,
  isProjectSettingsSection,
  parseProjectSettingsTarget,
  PROJECT_SETTINGS_TOOL_SECTIONS,
  projectSettingsSectionTool,
  toolSettingsSection,
} from './stores/appStore';
export type {
  AppPage,
  ServerSettingsTab,
  SettingsTab,
  ProjectSettingsSection,
  DeploySettingsTab,
  ProjectSettingsTab,
  SettingsTabOf,
  ProjectSettingsTarget,
} from './stores/appStore';

export {
  useCategoryStore,
  useCategory,
  useCategoriesMap,
  useCollapsedCategories,
  useCategoryList,
} from './stores/categoryStore';

// Utils
export { normalizePreviewUrlInput, parsePreviewPort } from './utils/previewUrl';
export { detectOS } from './utils/detectOS';
export type { DetectedOS } from './utils/detectOS';
export { formatCents } from './utils/formatCurrency';
export { pickJobLandingTab } from './utils/jobLandingTab';
export {
  DEFAULT_TERMINAL_SEARCH_OPTIONS,
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  NO_TERMINAL_SEARCH_RESULTS,
  isFindShortcut,
  isCaseSensitivityForced,
  effectiveSearchOptions,
  isValidSearchQuery,
  describeMatches,
  terminalMatchStatus,
} from './terminal/terminalSearch';
export type {
  TerminalSearchOptions,
  TerminalSearchResults,
  TerminalMatchStatus,
  FindShortcutEvent,
} from './terminal/terminalSearch';
export { PtySizeSync, measuredTerminalSize } from './terminal/ptySize';
export type { TerminalSize, TerminalAttachSizing, FollowPtySize } from './terminal/ptySize';
export { AVATAR_FAMILIES, avatarFamily, avatarInitial } from './utils/avatar';
export { jobRowGlyphSource } from './git/jobRowGlyph';
export type { AvatarFamily } from './utils/avatar';
export type { LandingInstance } from './utils/jobLandingTab';
export { reconcileInstances, SwitchLedger } from './utils/instanceList';
export type { SwitchToken, SwitchEnd } from './utils/instanceList';
export { isVirtualTabId, virtualTabId, VIRTUAL_TAB_KINDS } from './utils/virtualTabs';
export type { VirtualTabKind } from './utils/virtualTabs';
export { filterJobs } from './utils/jobSearchFilter';
export {
  newJobTaskTitle,
  findTodoChannel,
  ticketPlacement,
  resolveNewJobWorktree,
  buildNewJobPayload,
  encodeCoderPick,
  decodeCoderPick,
  parseCoderPick,
  coderModelChoices,
  resolveCoderPick,
} from './utils/newJob';
export type { NewJobPayload } from './utils/newJob';
export { useNewJobCoderOptions, rememberedCoderPick } from './jobs/useNewJobCoderOptions';
export { inferAgentTask } from './utils/taskAssignment';
export type { AgentTaskType } from './utils/taskAssignment';
export {
  endSessionConfirm,
  deleteJobConfirm,
  deleteJobsConfirm,
  setJobsArchived,
  jobCountText,
  deleteTaskConfirm,
  closeAfterStatusConfirm,
  runConfirmed,
  useJobNoticeStore,
  dismissJobNotice,
  worktreeKeptNotice,
  jobConfirmText,
  useWorktreeCleanupVerdict,
  cleanupTickedByDefault,
  worktreeCleanupChoice,
  worktreeCleanupDetail,
  CLEANUP_VERDICT_TIMEOUT_MS,
} from './jobs/jobConfirm';
export type {
  JobConfirm,
  ConfirmNotice,
  JobConfirmTranslate,
  JobConfirmKey,
  WorktreeKeptWhy,
  WorktreeCleanupState,
  WorktreeCleanupChoice,
} from './jobs/jobConfirm';
export { groupJobsByOwner, countJobOwnerGroups } from './utils/groupJobsByOwner';
export type { JobOwnerGroup, JobOwnerGroupKind, GroupJobsOptions } from './utils/groupJobsByOwner';
export {
  sortTodos, applyStatusFilter, isOpenTodoStatus,
  parseSortPref, parseFilterPref, parseCreatorPref,
  getSortPrefKey, getFilterPrefKey, getCreatorPrefKey,
  countCommentEntries, formatCommentCount,
  TODO_STATUSES, TODO_STATUS_LABELS, VALID_FILTERS, VALID_SORTS,
} from './utils/todoView';
export type { SortMode, StatusFilter, TodoStatus } from './utils/todoView';
export * from './agents/agentConfig';

// API
export { initServerApi, tokenRefreshDueAt, chatUploadPath, configureCookieSession, usesCookieSession, cookieSessionHeaders } from './api/serverApi';
export type { CookieSessionCredentials } from './api/serverApi';
export { serverBridge } from './api/bridge';

// --- Deploy surface (shared by the web Deploy tab and the mobile Deploy pane) ---
export {
  PENDING_DEPLOY_ID,
  hasTestPhase,
  haltedDuringTests,
  stoppedWithFailures,
  defaultTabFor,
  buildFixFailureDescription,
  buildImproveTestOutputDescription,
  assessTestOutput,
  describeTestOutputProblems,
  TEST_OUTPUT_BASE_LINES,
  TEST_OUTPUT_LINES_PER_FAILURE,
  isDeployCommandFailure,
  buildDeployFailureDescription,
  deployRelativeTime,
  deployStartedBy,
  scheduledDeployCountdown,
  scheduledDeployDueLabel,
  formatDeployDuration,
  deployDurationMs,
  testPhaseDurationMs,
  deployPhaseDurationMs,
  showsPhaseBreakdown,
  hasAuditPhase,
  endedInAudits,
  deployFailureLabel,
  auditPhaseDurationMs,
  upsertDeployRecord,
  deployTicketCount,
} from './deploy/deployFormat';
export type { DeployDetailTab, TestOutputAssessment } from './deploy/deployFormat';
export { useDeployPanel, useTickingClock } from './deploy/useDeployPanel';
export {
  auditBlockLabel,
  auditSkillLabel,
  auditDurationMs,
  auditCooldownLabel,
  auditCooldownNote,
  formatCooldownSpan,
  auditJobStatus,
  auditReportedAfterDeploy,
  AUDIT_OUTCOME_LABEL,
  AUDIT_OUTCOME_TONE,
  AUDIT_SCOPE_LABEL,
  SEVERITY_TONE,
  type DeployAuditTone,
} from './deploy/deployAuditLabels';
export type { DeployPanel, DeployPlan, UseDeployPanelOptions } from './deploy/useDeployPanel';
export { useDeployTicketFiling } from './deploy/useDeployTicketFiling';
export { useRunningDeploys, useRunningDeploysStore, runningDeploysStatus, type ToolRunState } from './deploy/runningDeploys';
export {
  newDeployEnvId,
  deployEnvDefaultColor,
  blankDeployEnvironment,
  deployEnvironmentsFromSuggestion,
  deployEnvNameMissing,
  deployEnvUrlInvalid,
  deployEnvInvalid,
  reorderDeployEnvironments,
  moveDeployEnvironment,
  deployEnvironmentsChanged,
  newDeployAuditId,
  blankDeployAudit,
  deployAuditNameMissing,
  deployAuditEmpty,
  deployAuditSkillUrlInvalid,
  deployAuditInvalid,
  deployAuditsNotStored,
  DEPLOY_AUDITS_NOT_STORED_MESSAGE,
  STRUCTURE_TESTS_TASK_TITLE,
  structureTestsTaskDescription,
} from './deploy/deploySettings';
export { analyzeDeploySetup } from './deploy/deploySetupApi';
export type {
  DeployTicketFiling,
  DeployTicketKind,
  UseDeployTicketFilingOptions,
} from './deploy/useDeployTicketFiling';

// --- Git surface (shared by the web Git tab and the mobile Git pane) ---------
// Machine-pinned transports against the workspace server's repo/GitHub routes,
// plus the two hooks that wrap them. The web client re-exports these from
// `client/src/api/{repoApi,githubApi}` and `client/src/hooks/useProject{Repo,Github}`.
export {
  RepoRequestError,
  requestJson,
  mutateJson,
  fetchBranchStatuses,
  bulkStatusUnsupported,
  resetRepoApiCapabilities,
} from './git/repoApi';
export type { BranchStatusesResult } from './git/repoApi';
export type { RepoConn, RepoConnection } from './git/conn';
export { workspaceConnection, isSignedConnection } from './api/workspaceConnection';
export type { WorkspaceConnection, WorkspaceConnectionSource } from './api/workspaceConnection';
export {
  GithubApiError,
  githubCall,
  githubServerKey,
  fetchInstallUrl,
  fetchInstallations,
  fetchUserInstallations,
  associateInstallation,
  fetchRepos,
  fetchConnectUrl,
  fetchGithubConnection,
  fetchMyInstallations,
  fetchMyRepos,
  createMyRepo,
  disconnectGithub,
  fetchProjectLink,
  fetchProjectGithubHealth,
  linkProjectRepo,
  unlinkProjectRepo,
  setProjectAutoAudit,
  setProjectAutoFix,
  setProjectAutoResolveConflicts,
  setProjectAutoMerge,
  setProjectAutoSyncBase,
  fetchRemoteBranches,
  fetchProject,
  setProjectBaseBranchOverride,
} from './git/githubApi';
export type { Conn, GithubInstallation, GithubRepo, GithubConnectionStatus, LinkRepoBody } from './git/githubApi';
// Claude Code chat — the event→render-model reducer shared by the web viewport
// and the React Native pane, so one conversation renders identically on both.
export {
  reduceClaudeEvent,
  reduceClaudeEvents,
  mergeBlocks,
  eventTime,
  initialClaudeState,
  STREAMING_ID,
  isClaudeInterruptMarker,
  isSignInRequiredResult,
  localCommandRecord,
  imageBlockFrom,
  queuedTurnUuid,
  waitingBackgroundTasks,
} from './claudeCode/reducer';
export type {
  ClaudeAttachmentKind,
  ClaudeBlock,
  ClaudeImageBlock,
  ClaudeToolCall,
  ClaudeTurn,
  ClaudeBackgroundTask,
  ClaudeRenderState,
  ClaudeRetryState,
  ClaudeStreamEvent,
  ClaudeGoal,
  ClaudeGoalState,
  ClaudeApproval,
  ClaudeSessionCapabilities,
} from './claudeCode/reducer';
export { approvalSubject, approvalDiff, describeAlwaysAllow } from './claudeCode/approvals';
export type {
  ApprovalSubject,
  ApprovalDiff,
  ApprovalDiffLine,
  ClaudeApprovalDecision,
  ClaudeRewindRestore,
  ClaudeRewindResult,
  ClaudeRewindCodeOutcome,
} from './claudeCode/approvals';
export { sideQuestionOf, SIDE_QUESTION_COMMAND } from './claudeCode/sideQuestion';
export { attachClaudeReplay } from './claudeCode/conversationReplay';
export { agentTraceTurns, withoutClosingText, isReportableAction } from './claudeCode/agentTurnTrace';
export { useClaudeAgentTranscript, foldAgentTranscriptRead, emptyAgentTranscriptView, AGENT_TRANSCRIPT_POLL_MS, AGENT_TRANSCRIPT_SETTLE_READS } from './claudeCode/agentTranscript';
export type { ClaudeAgentTranscriptRead, ClaudeAgentTranscriptView } from './claudeCode/agentTranscript';
export { jobTranscriptSource, jobTranscriptInstanceId } from './claudeCode/jobTranscriptSource';
export type { JobTranscriptResult, JobTranscriptCalls } from './claudeCode/jobTranscriptSource';
export type {
  ClaudeEarlierHistory,
  ClaudeReplayAttachment,
  ClaudeReplayConnectResult,
  ClaudeReplayHandlers,
  ClaudeReplayHistoryResult,
  ClaudeReplayOutlineResult,
  ClaudeReplaySource,
  ConversationOutlineEntry,
} from './claudeCode/conversationReplay';
export { claudeTodoList } from './claudeCode/todos';
export type { ClaudeTodo, ClaudeTodoList, ClaudeTodoStatus } from './claudeCode/todos';
export { renderAnsi, ansiPlainText, ansi256, PLAIN_ANSI_STYLE } from './claudeCode/ansi';
export type { AnsiColor, AnsiStyle, AnsiSpan, AnsiLine, RenderAnsiOptions } from './claudeCode/ansi';
export { claudeToolSummary, claudeToolLine, claudeToolStatus, humanizeToolName, formatClaudeSessionAge, formatClaudeElapsed, claudeResumeCommand, shortSessionId, groupReplies, messageTime, messageCopyText, formatMessageTime, formatMessageTimeFull } from './claudeCode/present';
export type { ClaudeToolLine } from './claudeCode/present';
export {
  CLAUDE_QUESTION_TOOL,
  claudeQuestionsFromTool,
  claudeAnswersFromResult,
  claudeQuestionCard,
  claudeQuestionSummary,
  claudeQuestionHeading,
} from './claudeCode/questions';
export type {
  ClaudeQuestion,
  ClaudeQuestionOption,
  ClaudeQuestionCard,
  ClaudeQuestionStatus,
} from './claudeCode/questions';
export {
  CLAUDE_PERMISSION_MODES,
  CLAUDE_EFFORT_LEVELS,
  emptyClaudeSettings,
  permissionModeOption,
  isDangerousPermissionMode,
  modelDisplayName,
  isCurrentModel,
  effortLabel,
} from './claudeCode/sessionSettings';
export { signInReason, signInHeadline, signInExplanation, signInActionLabel, accountKind, accountLabel, loginMethodFor, loginMethodInfo, isSignInCommand, isSignOutCommand, signOutPrompt, signedOutHeadline, matchChatCommands, CLAUDE_LOGIN_METHODS, CLAUDE_CHAT_COMMANDS, CODEX_CHAT_COMMANDS } from './claudeCode/login';
export type { ClaudeAuthStatus, ClaudeLoginPhase, ClaudeSignInReason, ClaudeLoginMethod, ClaudeLoginMethodInfo, ClaudeAccountKind, ClaudeSignOutPrompt, ClaudeChatCommand } from './claudeCode/login';
export { CODEX_LOGIN_METHODS, codexLoginMethodInfo, codexLoginMethodFor, codexAccountLabel, codexSignInHeadline, codexSignInActionLabel, codexSignInExplanation, codexSignOutPrompt, isPlausibleApiKey } from './claudeCode/codexLogin';
export type { CodexAuthStatus, CodexAuthMode, CodexLoginMethod, CodexLoginMethodInfo, CodexLoginPhase, CodexSignInReason } from './claudeCode/codexLogin';
export { useAccountLogin, useClaudeLogin, useCodexLogin, claudeLoginAdapter, codexLoginAdapter, ACCOUNT_LOGIN_POLL_MS } from './claudeCode/useAccountLogin';
export type { AccountLogin, AccountPanelIntent, CoderLoginScope, CoderLoginAdapter } from './claudeCode/useAccountLogin';
export type { ClaudeLoginResult, CodexLoginResult, CoderLoginResult, ClaudeLoginCalls, CodexLoginCalls } from './api/serverApi';
export type {
  ClaudePermissionMode,
  ClaudeEffortLevel,
  ClaudeModelOption,
  ClaudeSessionSettings,
  PermissionModeOption,
} from './claudeCode/sessionSettings';
export {
  chatOfferFor,
  chatOfferBlocker,
  terminalPillFor,
  chatComposerFor,
  mirrorFooterFor,
  conversationHome,
  CODER_PANE_SETTLE_DEADLINE_MS,
  defaultConversationFor,
  autoOpenDecision,
} from './claudeCode/terminalPane';
export type {
  AutoOpenDecision,
  ChatOffer,
  ClaudeAttachment,
  CoderKind,
  CoderTerminal,
  ChatComposerMode,
  MirrorFooter,
  CoderPaneViewStatus,
  ConversationHome,
  TerminalClaudeActivity,
  TerminalClaudeSummary,
  TerminalCodexSummary,
  TerminalPaneState,
  TerminalPill,
} from './claudeCode/terminalPane';
export { useCoderPaneSwitch } from './claudeCode/useCoderPaneSwitch';
export type { CoderPaneSwitch, CoderPaneSwitchInput } from './claudeCode/useCoderPaneSwitch';
export { useCoderTerminalChat, claudeAttachmentsByTerminal, describeCoderSwitchFailure } from './claudeCode/useCoderTerminalChat';
export type { CoderTerminalChat, CoderTerminalChatHost, CoderChatInstanceLike, CoderReattachSettings } from './claudeCode/useCoderTerminalChat';
export { createClaudeEventGate } from './claudeCode/eventGate';
export type { ClaudeEventGate } from './claudeCode/eventGate';
export type { ClaudeSessionSummary } from './claudeCode/present';
export { isSuggestionSwipe, SUGGESTION_SWIPE_MIN_DX, type SwipePoint } from './claudeCode/suggestionSwipe';
export { promptHistoryOf, recallOlder, recallNewer, caretOnFirstLine, caretOnLastLine, promptHistoryAtDraft, recallQueued } from './claudeCode/promptHistory';
export type { PromptHistoryCursor, PromptHistoryRecall, QueuedRecall } from './claudeCode/promptHistory';
export { composerTriggerAt, applyCompletion, commandInsertion, fileInsertion, rankCommands, commandGroup, commandTag, completesNothing, localComposerCommands } from './claudeCode/composerCompletion';
export type { ComposerTrigger, ComposerTriggerKind, ComposerTriggerOptions, ComposerCommand, ComposerCommandGroup, RankedCommand } from './claudeCode/composerCompletion';
export { searchPromptHistory, isHistorySearchKey } from './claudeCode/promptHistorySearch';
export type { PromptHistoryMatch } from './claudeCode/promptHistorySearch';
export { fuzzyScore, fuzzyFilter } from './utils/fuzzyFilter';
export type { FuzzyResult } from './utils/fuzzyFilter';
export { messageIndexOf, messageRailOf, activeMessageIndex } from './claudeCode/messageIndex';
export type { ClaudeMessageMark, ClaudeRailMark } from './claudeCode/messageIndex';
export { accountWithRoom, runhqPoolOffer, usageLimitAdvice } from './claudeCode/usageLimit';
export type { UsageLimitAction, UsageLimitAdvice, PoolView } from './claudeCode/usageLimit';
export { planLabel, timeUntil, timeSince, meterTone, allAtLimit, isAddUnderway, AUTO_SWITCH_THRESHOLD_CHOICES } from './claudeCode/claudeAccountsView';
export type { MeterTone } from './claudeCode/claudeAccountsView';
export { useClaudeAccounts } from './claudeCode/useClaudeAccounts';
export * from './serverAi';
export { useGithubCredentials } from './git/useGithubCredentials';
export type { GithubCredentialsHook, GithubCredentialsBusy } from './git/useGithubCredentials';
export { useAgentApprovals, pendingApprovals, AGENT_APPROVALS_CLOCK_MS } from './agentSafety/useAgentApprovals';
export type { AgentApprovalsHook, AgentApprovalsFilter } from './agentSafety/useAgentApprovals';
export { useJobBrowser } from './remoteBrowser/useJobBrowser';
export type { ClaudeAccountsHook, ClaudeAccountsStatus, ClaudeAccountsBusy } from './claudeCode/useClaudeAccounts';
export { useJobReplyStore, JOB_REPLY_PARAM } from './stores/jobReplyStore';
export { asCoderPaneView } from './claudeCode/coderPaneView';
export type { CoderPaneView } from './claudeCode/coderPaneView';
export { useCoderPaneControl, useCoderPaneControlStore, coderPaneMenuRow } from './claudeCode/coderPaneControl';
export type { CoderPaneControl, CoderPaneMenuRow } from './claudeCode/coderPaneControl';

export { useProjectRepo } from './git/useProjectRepo';
export { applyWorktreeMetrics } from './git/worktreeMetrics';
export { useProjectGithub, requestProjectBaseSync } from './git/useProjectGithub';
export type { AuditFixResult, ResolveConflictsResult } from './git/useProjectGithub';
export {
  prMergeKey,
  usePrMergeStore,
  usePrMerge,
  runPrMerge,
  useMergeBusyLabel,
} from './git/prMergeStore';
export type { PrMergeRef, PrMergeState, PrMergeView, PrMergeOutcome } from './git/prMergeStore';
export {
  fetchPrPreviewState,
  startPrPreview,
  stopPrPreview,
  fetchPrPreviewWatch,
  watchPrPreview,
  unwatchPrPreview,
} from './git/prPreviewApi';
export type { StopPrPreviewResult, PrPreviewWatchState } from './git/prPreviewApi';
export { usePrPreviewSlot, reduceSlot } from './git/usePrPreviewSlot';
export type { SlotState, PrPreviewSlot } from './git/usePrPreviewSlot';
export { jobPreviewAvailable } from './git/jobPreview';
export type { JobPreviewTarget } from './git/jobPreview';
export { toProxyUrl, previewSignInRequired, toSignedInProxyUrl, withPreviewUrl } from './api/proxyUrl';
export { MERGE_METHODS, DRAFT_PR_MERGE_DISABLED_REASON, DRAFT_PR_MERGE_DISABLED_REASON_TASK_DONE, draftPrMergeDisabledReason, canMarkDraftPrReady, mergeErrorIsConflict } from './git/mergeMethods';
export type { MergeMethod } from './git/mergeMethods';
export { BASE_SYNC_FAILED_OUTCOMES, isBaseSyncFailure, baseSyncNote, baseSyncFailureTitle } from './git/baseSync';
// Job merge status — a branch's PR, git signals and review verdicts, shared by
// the job list's rows, the waiting-to-merge count and the job header.
export { appForeground, configureAppForeground, domAppForeground } from './platform/foreground';
export type { AppForeground } from './platform/foreground';
export { useBranchStatusStore, branchKey, pickHeaderPr, applyLandingRule } from './git/branchStatusStore';
export type { BranchStatusEntry } from './git/branchStatusStore';
export { jobMergeTarget, mergeJobs } from './git/mergeJobs';
export type { JobMergeTarget } from './git/mergeJobs';
export { usePrAuditStore, useProjectPrAudits } from './git/prAuditStore';
export type { ProjectPrAudits } from './git/prAuditStore';
export {
  prHeaderStatus,
  ALREADY_MERGED_LABEL,
  toneAssertsMerged,
  toneSettlesMerge,
  branchHasNothingToMerge,
  jobRowPrTone,
  jobRowPrStatus,
  shouldShowHeaderPrVerdict,
  shouldOfferOpenPr,
  shouldShowMergeHint,
} from './git/jobPrStatus';
export type { PrHeaderTone, PrHeaderStatus, JobRowPrStatus } from './git/jobPrStatus';
export { useLiveBranchPr } from './git/useLiveBranchPr';
export type { LiveBranchPr } from './git/useLiveBranchPr';
export { useJobListGitStatus } from './git/useJobListGitStatus';
export { useSettledMergeJobs } from './git/useSettledMergeJobs';
export { useMergeAwareProjectToolCounts, useMergeAwareJobsWaitingToMerge } from './git/mergeToolCounts';
// The job header's merge cluster, shared by the web and the app.
export { autoMergeStatusView } from './git/autoMergeStatusView';
export type { AutoMergeAction, AutoMergeTone, AutoMergeStatusView, AutoMergeStatusViewInput } from './git/autoMergeStatusView';
export { useAutoMergeStatusStore, autoMergeStatusKey } from './git/autoMergeStatusStore';
export { useBaseBranchSyncStore, standingAlertFor, standingAlertIn, pendingAlertFor, deferredSyncIn } from './git/baseBranchSyncStore';
export type { BaseBranchSyncAlert, BaseSyncScope, ModalPlacement } from './git/baseBranchSyncStore';
export { usePrAudit } from './git/usePrAudit';
export type { LivePrAudit } from './git/usePrAudit';
export { useMarkPrReady } from './git/useMarkPrReady';
export { runningAuditForJob } from './git/runningAudit';
export { mayInstructJob, useBrowserJobMember, isJobPerson, useMayManageJob, useMayInteractWithJob } from './git/jobAccess';
export type { BrowserJobMember } from './git/jobAccess';
export { formatRelativeTime, formatCompactDuration } from './utils/relativeTime';
export {
  serverSupportsGithubJobDispatch,
  shouldOfferConflictResolutionJob,
  BASE_SYNC_MESSAGES,
  applyConflictResolutionResult,
  runConflictResolution,
} from './git/coderDispatch';
export type { ConflictResolutionHandlers, DispatchMessages } from './git/coderDispatch';
export type { ServerApi, OpenPrResult, PendingOwnershipTransfer, OwnershipTransferInfo, OwnershipTransferErrorCode, TierChangeDisk, ConnectResult, DesktopBrowserList } from './api/serverApi';
export type { EditionWire } from './types/editionBridge';

// i18n catalogs (shared across web + mobile; host wires the platform-specific
// language detector and calls i18next.init with these resources)
export { i18nResources, i18nNamespaces, availableLocales, fallbackLocale } from './i18n/resources';
export type { AvailableLocale, I18nNamespace } from './i18n/resources';



export {
  listPasskeys,
  registerPasskey,
  renamePasskey,
  deletePasskey,
  reauthWithPasskey,
  authenticateWithPasskey,
  cancelPasskeyPrompt,
} from './api/passkeys';
export type {
  PasskeySummary,
  PasskeyReauthAssertion,
  PasskeyDeleteReauth,
  PasskeyReauthAction,
} from './api/passkeys';

// Design tokens — single source of truth for brand colors (and, eventually,
// spacing/typography/etc.) across web, desktop, and React Native. Mobile uses
// the typed constants directly; web/desktop use `tokensAsCss()` to emit a
// `:root { ... }` block that mirrors `client/src/index.css`.
export * as Tokens from './tokens';

// OAuth PKCE helpers
export {
  generatePkce,
  generateState,
  exchangeCodeForTokens,
  refreshTokens,
  runPkceBearerHandoff,
  beginRedirectPkce,
  consumePendingPkce,
  type TokenPair,
  OAuthRefreshError,
  type OAuthRefreshFailureKind,
} from './lib/oauthPkce';
export { getOAuthClientId } from './lib/oauthClient';

export { authedFetch, AuthRefreshUnavailableError } from './lib/authedFetch';

// IP allowlist: refusals, the blocked screen's store + retry, the admin API,
// and the admin emergency-bypass ceremony.
export {
  parseIpNotAllowed,
  readIpNotAllowed,
  NetworkBlockedError,
  isNetworkBlockedError,
  IP_NOT_ALLOWED,
  IP_NOT_ALLOWED_CLOSE_CODE,
  type IpNotAllowedBody,
  type IpBlockedWorkspace,
  type IpBypassOffer,
  type IpBypassMethod,
} from './lib/networkBlock';
export { useNetworkBlockStore, type NetworkBlock } from './stores/networkBlockStore';
export { retryNetworkAccess } from './lib/networkAccess';
export {
  getIpAllowlist,
  setIpAllowlistEnabled,
  addIpAllowlistEntry,
  removeIpAllowlistEntry,
  revokeIpBypassGrant,
  fetchMyIp,
  AllowlistError,
  type AllowlistSettings,
  type AllowlistEntry,
  type AllowlistErrorCode,
  type BypassGrant,
  type NetworkPolicyEvent,
  type NetworkPolicyAction,
} from './api/networkPolicy';

// Components will be added here as they're extracted
// For now, desktop and web import directly via aliases
export * from './embed/hostProtocol';

// Dashboards (project Overview, Server Dashboard): figures, feed, SDK verdict,
// card selection, and the cloud aggregate they read.
export * from './dashboard';
export {
  fetchServerDashboard,
  indexServerDashboard,
  ServerDashboardApiError,
  type DashboardMoney,
  type SupportAgentFailureCause,
  type SupportAgentStatus,
  type ServerDashboard,
  type ServerDashboardBusiness,
  type ServerDashboardBusinessTotals,
  type ServerDashboardIndex,
  type ServerDashboardMrr,
  type ServerDashboardProject,
  type ServerDashboardRequests,
  type ServerDashboardSdk,
  type ServerDashboardSupportAgent,
  type ServerDashboardUsers,
} from './api/serverDashboardApi';

// Workspace snapshot (`/api/init`) → stores; shared by the web's ServerPage and the phone app.
export {
  applyWorkspaceSnapshot,
  assertWorkspaceSnapshot,
  captureWorkspaceBaseline,
  snapshotUnreadEntries,
} from './workspace/workspaceSnapshot';
export type { WorkspaceSnapshot, WorkspaceBaseline } from './workspace/workspaceSnapshot';
export { agentsFromInit } from './workspace/initAgents';
export type { InitAgentsPayload } from './workspace/initAgents';
export { baselineIds, reconcileRefresh } from './workspace/refreshSnapshot';
export type { SnapshotBaseline, Identified } from './workspace/refreshSnapshot';
export { useJobBackingChannel } from './workspace/useJobBackingChannel';
export type { JobBackingChannel } from './workspace/useJobBackingChannel';
