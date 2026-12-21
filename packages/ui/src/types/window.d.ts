/**
 * Type declarations for window.server API exposed by preload script
 */

import type { ClaudeLoginCalls, CodexLoginCalls, CodexLoginResult, ConnectResult } from '../api/serverApi';
import type { CodexLoginMethod } from '../claudeCode/codexLogin';
import type { JobTranscriptArchiveResult, JobTranscriptResult } from '../claudeCode/jobTranscriptSource';
import type { ClaudeArchiveCursor } from '@runhq/server-protocol';
import type { ClaudeReplayArchiveResult, ClaudeReplayOutlineResult } from '../claudeCode/conversationReplay';
import type { ComposerCommand } from '../claudeCode/composerCompletion';
import type { ClaudeApprovalDecision, ClaudeRewindRestore, ClaudeRewindResult } from '../claudeCode/approvals';

import type {
  Agent,
  TaskPlacement,
  AssistantContext,
  Category,
  AgentGroup,
  CreateAgentInput,
  UpdateAgentInput,
  CreateCategoryInput,
  UpdateCategoryInput,
  CreateAgentGroupInput,
  UpdateAgentGroupInput,
  SubscriptionChannel,
  ConnectedUser,
  ServerRole,
  ChannelRoleOverride,
  CategoryRoleOverride,
  AgentRoleOverride,
  ProjectRoleOverride,
  CreateRoleInput,
  UpdateRoleInput,
  Project,
  AgentEntity,
  Todo,
  TodoIndexEntry,
  TodoComment,
  ActivityLogEntry,
  MemberStats,
  MemberActivityResponse,
  Job,
  JobConversation,
  JobMessage,
  BranchWorkState,
  WorktreeCleanupResult,
  WorktreeCleanupVerdict,
  ClientDiagnosticReport,
  JobCoderSwitchResult,
  NewJobCoderChoice,
  NewJobCoderOptions,
} from '@runhq/server-protocol';
import type { DictationChoice, DictationEngines, DictationCloudEngine } from '@runhq/server-protocol';
import type { OpenPrResult, PendingOwnershipTransfer, OwnershipTransferInfo, OwnershipTransferErrorCode, TierChangeDisk } from '../api/serverApi';
import type { SandboxStateDTO, SandboxAllowlistEntryDTO, SandboxScanResultDTO } from './sandbox';
import type { WorktreeRulesStateDTO } from './worktreeRules';
import type { EditionWire } from './editionBridge';

declare global {
  interface Window {
    server: {
      // Connection Management
      connection: {
        /** Base URL of the connected workspace server (null when disconnected). */
        serverUrl: string | null;
        /** Current auth token for the connected server (none in Community: its session is a cookie). */
        getToken: () => string | null;
        /** Whether requests can be signed: a token, or Community's cookie session. */
        hasSession: () => boolean;
        /**
         * Build a request URL for the connected server, appending the
         * `fly_instance_id` routing param so the Fly proxy pins the request to
         * the workspace's machine (prevents round-robin across stray machines).
         */
        buildUrl: (path: string) => string;
        /**
         * Auth headers for a machine-routed request: the Bearer token (Community: the CSRF header) plus the
         * `fly-force-instance-id` pin (and an optional Content-Type).
         */
        getHeaders: (contentType?: string) => Record<string, string>;
        connect: (
          serverUrl: string,
          token?: string,
          machineId?: string,
          wsUrlOverride?: string,
          /** The workspace's cloud id: with it a members-only computer workspace's edge token is minted first. */
          serverId?: string,
        ) => Promise<ConnectResult>;
        disconnect: () => Promise<{ success: boolean }>;
        getStatus: () => Promise<{
          connected: boolean;
          serverUrl: string | null;
          serverId: string | null;
          /** WS-authenticated user id assigned by the server (may differ from cloud user id). */
          userId: string | null;
          authenticated: boolean;
        }>;
        getMachineId: () => string | null;
        subscribe: (channels: SubscriptionChannel[]) => Promise<void>;
        unsubscribe: (channels: SubscriptionChannel[]) => Promise<void>;
        onConnected: (callback: () => void) => () => void;
        onDisconnected: (callback: () => void) => () => void;
        onError: (callback: (error: string) => void) => () => void;
        onAuthResult: (callback: (result: { success: boolean; isOwner?: boolean; error?: string }) => void) => () => void;
        onReconnecting: (callback: (info: { attempt: number }) => void) => () => void;
        onTokenRefreshed: (callback: (newToken: string) => void) => () => void;
        setTokenExpiry: (expiresInSeconds: number) => void;
        refreshToken: () => Promise<boolean>;
      };

      // Dictation on the coders' own speech engines (Claude's, Codex's)
      dictation: {
        engines: () => Promise<DictationEngines>;
        choose: (engine: DictationChoice) => Promise<{ success: boolean; error?: string }>;
        cloudSocketUrl: (engine: DictationCloudEngine, language: string) => string | null;
        codexCall: (sdp: string, language: string) => Promise<{ success: boolean; sdp?: string; error?: string }>;
        claudeSocketUrl: (language: string) => string | null;
      };

      // The client address as the workspace machine sees it (null: cannot say)
      network: {
        whoami: () => Promise<{ ip: string | null } | null>;
      };

      // Disk Usage
      getDiskUsage: () => Promise<{ totalBytes: number; usedBytes: number; freeBytes: number; usedPercent: number } | null>;

      // Client-side diagnostics → the workspace log (`GET /api/logs?category=browser`)
      diagnostics: {
        report: (diagnostic: ClientDiagnosticReport) => Promise<void>;
        /** Where a report goes right now, for a thread that cannot call `report` itself; null while disconnected. */
        transport: () => { url: string; headers: Record<string, string> } | null;
      };

      // System Usage (CPU + Memory + Disk)
      getSystemUsage: () => Promise<{
        cpu: { percent: number; cores: number; processes?: number };
        memory: { totalBytes: number; usedBytes: number; usedPercent: number };
        disk: { totalBytes: number; usedBytes: number; usedPercent: number } | null;
      } | null>;

      // Process Manager
      getProcesses: () => Promise<Array<{
        pid: number; name: string; command: string;
        cpu: number; memory: number; rss: number;
        user: string; status: string;
      }> | null>;
      killProcess: (pid: number, signal?: string) => Promise<{ success: boolean; message?: string; error?: string }>;

      // Batch init - fetch all entities in one call
      init: () => Promise<{
        agents: Agent[];
        categories: Category[];
        groups: AgentGroup[];
        /** Legacy chat channels; absent on the lean shape (`unifiedChannels` covers them). */
        channels?: any[];
        unifiedChannels?: any[];
        roles: { roles: ServerRole[]; userRoles: { userId: string; roleId: string }[] };
        myPermissions?: Record<string, boolean>;
        tanks?: Project[];
        agentEntities?: AgentEntity[];
        /** Lean shape: list-shaped rows of the active + recently settled todos. */
        todos?: Todo[];
        /** Lean shape: one entry per visible todo, for counts. */
        todoIndex?: TodoIndexEntry[];
        jobs?: Job[];
      }>;

      // Agents (Unified Model) - permissive types for ported components
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      agents: {
        list: (filters?: { serverId?: string; status?: string; groupId?: string }) => Promise<Agent[]>;
        get: (agentId: string) => Promise<Agent | null>;
        create: (data: CreateAgentInput) => Promise<Agent | null>;
        update: (agentId: string, data: UpdateAgentInput) => Promise<Agent | null>;
        delete: (agentId: string) => Promise<boolean>;
        // Lifecycle operations - allow optional image parameter for ported components
        start: (agentId: string, prompt?: string, image?: string) => Promise<Agent | null>;
        stop: (agentId: string) => Promise<Agent | null>;
        pause: (agentId: string) => Promise<Agent | null>;
        resume: (agentId: string, message?: string, image?: string) => Promise<Agent | null>;
        // Queue a message while agent is running
        queueMessage: (agentId: string, message: string, image?: string) => Promise<{ success: boolean; error?: string }>;
        // Real-time events (core)
        onCreated: (callback: (agent: Agent) => void) => () => void;
        onUpdated: (callback: (agent: Agent) => void) => () => void;
        onDeleted: (callback: (agentId: string) => void) => () => void;
        onMessage: (callback: (data: { agentId: string; message: any }) => void) => () => void;
        // In-place update of an already-posted message (e.g. an operator
        // tool-activity line transitioning running → result). Located by id.
        onMessageUpdated: (callback: (data: { agentId: string; message: any }) => void) => () => void;
        // Streaming events (for loading indicators)
        onStreamStart: (callback: (agentId: string) => void) => () => void;
        onStreamEnd: (callback: (agentId: string) => void) => () => void;
        // Allow additional methods from ported components
        [key: string]: (...args: any[]) => any;
      };

      // Categories (unified sidebar organization)
      categories: {
        list: (serverId?: string) => Promise<Category[]>;
        get: (categoryId: string) => Promise<Category | null>;
        create: (data: CreateCategoryInput) => Promise<Category | null>;
        update: (categoryId: string, data: UpdateCategoryInput) => Promise<Category | null>;
        delete: (categoryId: string) => Promise<boolean>;
        // Real-time events
        onCreated: (callback: (category: Category) => void) => () => void;
        onUpdated: (callback: (category: Category) => void) => () => void;
        onDeleted: (callback: (categoryId: string) => void) => () => void;
      };

      // Agent Groups (deprecated, use categories)
      groups: {
        list: (serverId?: string) => Promise<AgentGroup[]>;
        get: (groupId: string) => Promise<AgentGroup | null>;
        create: (data: CreateAgentGroupInput) => Promise<AgentGroup | null>;
        update: (groupId: string, data: UpdateAgentGroupInput) => Promise<AgentGroup | null>;
        delete: (groupId: string) => Promise<boolean>;
        // Real-time events
        onCreated: (callback: (group: AgentGroup) => void) => () => void;
        onUpdated: (callback: (group: AgentGroup) => void) => () => void;
        onDeleted: (callback: (groupId: string) => void) => () => void;
      };

      // Presence
      presence: {
        onUpdate: (callback: (users: ConnectedUser[]) => void) => () => void;
        setName: (userName: string) => void;
        setFocus: (channelId: string | null, jobId?: string | null) => void;
      };

      // Chat Channels
      /** An agent answering a chat (chat dock). See `AssistantClientMessage` / `AssistantServerMessage` in the protocol. */
      assistant: {
        send: (text: string, context?: import('@runhq/server-protocol').AssistantContext) => void;
        sendToolResult: (turnId: string, toolUseId: string, ok: boolean, result: unknown) => void;
        getMessages: (limit?: number) => Promise<import('@runhq/server-protocol').AssistantMessage[]>;
        clearMessages: () => Promise<boolean>;
        /** What an agent chat can run on (`GET /api/assistant/agents`): the server's own agents, one flagged the default. */
        listAgents: () => Promise<import('@runhq/server-protocol').AssistantAgentOption[]>;
        onMessage: (callback: (data: { message: import('@runhq/server-protocol').AssistantMessage }) => void) => () => void;
        onStatus: (callback: (data: { turnId: string; status: import('@runhq/server-protocol').AssistantTurnStatus; label?: string }) => void) => () => void;
        onToolCall: (callback: (data: { turnId: string; toolUseId: string; name: string; input: Record<string, unknown> }) => void) => () => void;
        /** A finished (or running) turn's trace so far, in order — the CLI's own stream-json lines. Throws when there is none. */
        getTrace: (turnId: string) => Promise<{ turnId: string; agentId: string; channelId: string; events: import('@runhq/server-protocol').AssistantTraceEvent[] }>;
        /** One event of a turn in flight, broadcast to the room. */
        onTrace: (callback: (data: { channelId: string; turnId: string; agentId: string; seq: number; event: import('@runhq/server-protocol').AssistantTraceEvent }) => void) => () => void;
        onTraceEnd: (callback: (data: { channelId: string; turnId: string }) => void) => () => void;
        /** Every ACTIVE agent chat the viewer can see (a turn running, automations armed), keyed by id; idle ones are absent. */
        getActivity: () => Promise<Record<string, import('@runhq/server-protocol').ChatActivity>>;
        /** One chat's activity changed (a turn took or released it, an automation was armed or spent). */
        onActivity: (callback: (data: { channelId: string; activity: import('@runhq/server-protocol').ChatActivity }) => void) => () => void;
      };

      chat: {
        listChannels: () => Promise<any[]>;
        startAgentChat: (projectId: string | null, message: string, assistantAgentId?: string | null) => Promise<any>;
        moveAgentChat: (channelId: string, projectId: string | null) => Promise<any>;
        setAgentChatAgent: (channelId: string, assistantAgentId: string | null) => Promise<any>;
        createChannel: (data: { name: string; description?: string; categoryId?: string; isPrivate?: boolean; enabledFeatures?: string[] }) => Promise<any>;
        updateChannel: (channelId: string, data: { name?: string; description?: string | null; categoryId?: string | null; sortOrder?: number; previewUrl?: string | null; enabledFeatures?: string[] | null; agentConfig?: Record<string, unknown> | null }) => Promise<any>;
        deleteChannel: (channelId: string) => Promise<void>;
        cloneChannel: (channelId: string, overrides?: { name?: string }) => Promise<any>;
        getMessages: (channelId: string, opts?: { before?: string; limit?: number }) => Promise<any[]>;
        uploadChatImage: (channelId: string, imageData: string) => Promise<string | null>;
        uploadChatFile: (channelId: string, fileData: string, name: string) => Promise<string | null>;
        /** The bytes of a room upload by its `channelId/filename` ref, fetched with the session's auth. Throws on failure. */
        fetchUpload: (ref: string) => Promise<Blob>;
        sendMessage: (channelId: string, content: string, context?: AssistantContext | null) => void;
        editMessage: (messageId: string, content: string) => void;
        deleteMessage: (messageId: string) => void;
        getHistory: (channelId: string, before?: string, limit?: number) => void;
        onMessage: (callback: (data: any) => void) => () => void;
        onHistory: (callback: (data: any) => void) => () => void;
        onMessageUpdated: (callback: (data: any) => void) => () => void;
        onMessageDeleted: (callback: (data: any) => void) => () => void;
        onChannelCreated: (callback: (data: any) => void) => () => void;
        onChannelUpdated: (callback: (data: any) => void) => () => void;
        onChannelDeleted: (callback: (data: any) => void) => () => void;
      };

      // Unified Channels (replaces separate agents + chat channels)
      channels: {
        list: () => Promise<any[]>;
        get: (channelId: string) => Promise<any | null>;
        create: (data: any) => Promise<any>;
        update: (channelId: string, data: any) => Promise<any>;
        delete: (channelId: string) => Promise<boolean>;
        startAgent: (channelId: string, prompt?: string, image?: string) => Promise<any>;
        stopAgent: (channelId: string) => Promise<any>;
        pauseAgent: (channelId: string) => Promise<any>;
        resumeAgent: (channelId: string, message?: string, image?: string) => Promise<any>;
        getAgentMessages: (channelId: string) => Promise<any[]>;
        getChatMessages: (channelId: string, opts?: { before?: string; limit?: number }) => Promise<any[]>;
        // Channel agent management
        getChannelAgents: (channelId: string) => Promise<any[]>;
        addAgentToChannel: (channelId: string, agentChannelId: string) => void;
        removeAgentFromChannel: (channelId: string, agentChannelId: string) => void;
        onCreated: (callback: (data: any) => void) => () => void;
        onUpdated: (callback: (data: any) => void) => () => void;
        onDeleted: (callback: (data: any) => void) => () => void;
        onAgentTyping: (callback: (data: any) => void) => () => void;
        onAgentAdded: (callback: (data: any) => void) => () => void;
        onAgentRemoved: (callback: (data: any) => void) => () => void;
      };

      // Roles & Permissions
      roles: {
        list: () => Promise<{ roles: ServerRole[]; userRoles: { userId: string; roleId: string }[] }>;
        create: (input: CreateRoleInput) => Promise<ServerRole>;
        update: (roleId: string, input: UpdateRoleInput) => Promise<ServerRole>;
        delete: (roleId: string) => Promise<boolean>;
        reorder: (roleIds: string[]) => Promise<boolean>;
        assignUser: (roleId: string, userId: string) => Promise<boolean>;
        unassignUser: (roleId: string, userId: string) => Promise<boolean>;
        listPendingGrants: () => Promise<{ email: string; roleId: string }[]>;
        grantPending: (roleId: string, email: string) => Promise<boolean>;
        revokePending: (roleId: string, email: string) => Promise<boolean>;
        clearPending: (email: string) => Promise<boolean>;
        getChannelOverrides: (channelId: string) => Promise<ChannelRoleOverride[]>;
        setChannelOverride: (channelId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
        removeChannelOverride: (channelId: string, roleId: string) => Promise<boolean>;
        toggleChannelPrivate: (channelId: string, isPrivate: boolean) => Promise<boolean>;
        getCategoryOverrides: (categoryId: string) => Promise<CategoryRoleOverride[]>;
        setCategoryOverride: (categoryId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
        removeCategoryOverride: (categoryId: string, roleId: string) => Promise<boolean>;
        getAgentOverrides: (agentId: string) => Promise<AgentRoleOverride[]>;
        setAgentOverride: (agentId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
        removeAgentOverride: (agentId: string, roleId: string) => Promise<boolean>;
        getProjectOverrides: (projectId: string) => Promise<ProjectRoleOverride[]>;
        setProjectOverride: (projectId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>) => Promise<boolean>;
        removeProjectOverride: (projectId: string, roleId: string) => Promise<boolean>;
        requestList: () => void;
        // Real-time events
        onRoleCreated: (callback: (data: { role: ServerRole }) => void) => () => void;
        onRoleUpdated: (callback: (data: { role: ServerRole }) => void) => () => void;
        onRoleDeleted: (callback: (data: { roleId: string }) => void) => () => void;
        onUserAssigned: (callback: (data: { userId: string; roleId: string }) => void) => () => void;
        onUserUnassigned: (callback: (data: { userId: string; roleId: string }) => void) => () => void;
        onRoleList: (callback: (data: { roles: ServerRole[]; userRoles: { userId: string; roleId: string }[] }) => void) => () => void;
        /** Roles granted to invited emails changed (no payload — refetch with listPendingGrants). */
        onPendingChanged: (callback: () => void) => () => void;
        leaveServer: () => Promise<{ success: boolean; error?: string }>;
      };

      // Projects
      projects: {
        list: (serverId?: string) => Promise<Project[]>;
        get: (projectId: string) => Promise<Project | null>;
        create: (data: any) => Promise<Project | null>;
        update: (projectId: string, data: any) => Promise<Project | null>;
        /** `confirmName` must equal the project's name; the server 400s otherwise. Throws on failure. */
        delete: (projectId: string, confirmName: string) => Promise<boolean>;
        reorder: (projectIds: string[]) => Promise<boolean>;
        linkRepo: (projectId: string, repoUrl: string, branch?: string) => Promise<Project | null>;
        unlinkRepo: (projectId: string) => Promise<Project | null>;
        pullRepo: (projectId: string) => Promise<boolean>;
        getRepoStatus: (projectId: string) => Promise<{ cloned: boolean; path: string | null; branch: string | null }>;
        onCreated: (callback: (data: any) => void) => () => void;
        onUpdated: (callback: (data: any) => void) => () => void;
        onDeleted: (callback: (data: any) => void) => () => void;
      };

      // Per-project Filesystem Sandbox
      sandbox: {
        getState: (projectId: string) => Promise<SandboxStateDTO | null>;
        setFlags: (projectId: string, flags: { enabled?: boolean; trusted?: boolean }) => Promise<SandboxStateDTO>;
        addAllowlistEntry: (
          projectId: string,
          entry: { hostPath: string; sandboxPath: string; mode: 'ro' | 'rw'; tier: 2 | 3 },
        ) => Promise<SandboxAllowlistEntryDTO>;
        removeAllowlistEntry: (projectId: string, entryId: number) => Promise<void>;
        scan: (projectId: string) => Promise<SandboxScanResultDTO>;
        onChanged: (callback: (data: SandboxStateDTO) => void) => () => void;
      };

      // Per-project Worktree Access Rules
      worktreeRules: {
        getState: (projectId: string) => Promise<WorktreeRulesStateDTO | null>;
        setEnabled: (projectId: string, enabled: boolean) => Promise<WorktreeRulesStateDTO>;
        setDeniedGlobs: (projectId: string, deniedGlobs: string[]) => Promise<WorktreeRulesStateDTO>;
        onChanged: (callback: (data: WorktreeRulesStateDTO) => void) => () => void;
      };

      // Agent Entities (redesign)
      agentEntities: {
        list: (serverId?: string) => Promise<AgentEntity[]>;
        get: (entityId: string) => Promise<AgentEntity | null>;
        create: (data: any) => Promise<AgentEntity | null>;
        update: (entityId: string, data: any) => Promise<AgentEntity | null>;
        delete: (entityId: string) => Promise<boolean>;
        clone: (entityId: string) => Promise<AgentEntity | null>;
        updateMemory: (entityId: string, memory: Record<string, unknown>) => Promise<AgentEntity | null>;
        onCreated: (callback: (data: any) => void) => () => void;
        onUpdated: (callback: (data: any) => void) => () => void;
        onDeleted: (callback: (data: any) => void) => () => void;
        /** Fired when the template-editor meta-agent saves a new workflow version. */
        onAgentWorkflowUpdated: (
          callback: (data: { agentEntityId: string; version: number; channelId: string }) => void,
        ) => () => void;
      };

      // Todos (redesign)
      todos: {
        list: (filters?: { projectId?: string; channelId?: string; serverId?: string; includeArchived?: boolean; lean?: boolean }) => Promise<Todo[]>;
        listPage: (params: { projectId?: string; channelId?: string; serverId?: string; includeArchived?: boolean; settled?: boolean; archived?: boolean; q?: string; limit: number; offset: number }) => Promise<{ todos: Todo[]; total: number }>;
        get: (todoId: string) => Promise<Todo | null>;
        create: (data: TaskPlacement & { title: string; description?: string; attachments?: Array<{ filename: string; mimeType: string }> }) => Promise<Todo | null>;
        update: (todoId: string, data: any) => Promise<Todo | null>;
        delete: (todoId: string) => Promise<boolean>;
        toggleUpvote: (todoId: string) => Promise<Todo | null>;
        assign: (todoId: string, agentId: string, jobId?: string) => Promise<Todo | null>;
        suggestAssignment: (todoId: string) => Promise<{ agentId: string | null; command: string; useWorktree?: boolean } | null>;
        generateTitle: (description: string) => Promise<string | null>;
        listComments: (todoId: string) => Promise<TodoComment[]>;
        listActivityBatch: (todoIds: string[]) => Promise<Record<string, ActivityLogEntry[]>>;
        /** @deprecated Use listActivityBatch — same data, accurately named. */
        listCommentsBatch: (todoIds: string[]) => Promise<Record<string, ActivityLogEntry[]>>;
        addComment: (todoId: string, content: string, attachments?: Array<{ filename: string; mimeType: string; originalName?: string }>) => Promise<TodoComment | null>;
        /** Comment on a task and resume its job with the same words. See serverApi.todos.continueJob. */
        continueJob: (todoId: string, content: string, attachments?: Array<{ filename: string; mimeType: string; originalName?: string }>) => Promise<{ comment: ActivityLogEntry; job: { jobId: string; dispatched: boolean; error?: string } } | { error: string }>;
        deleteComment: (todoId: string, commentId: string) => Promise<boolean>;
        uploadFile: (file: File, originalName?: string, onProgress?: (pct: number) => void) => Promise<{ filename: string; mimeType: string; originalName?: string; storageProvider?: 'workspace-local' | 'r2' | 's3'; storageKey?: string; url?: string | null } | null>;
        uploadImage: (imageData: string) => Promise<{ filename: string; mimeType: string; storageProvider?: 'workspace-local' | 'r2' | 's3'; storageKey?: string; url?: string | null } | null>;
        getFileUrl: (attachment: { filename: string; url?: string | null }) => string;
        getImageUrl: (attachment: { filename: string; url?: string | null }) => string;
        fetchFileBlob: (attachment: { filename: string; url?: string | null }) => Promise<string | null>;
        fetchAttachmentBlob: (todoId: string, canonicalAttachmentId: string) => Promise<Blob>;
        fetchImageBlob: (attachment: { filename: string; url?: string | null }) => Promise<string | null>;
        getUploadsPath: () => Promise<string | null>;
        onCreated: (callback: (data: any) => void) => () => void;
        onUpdated: (callback: (data: any) => void) => () => void;
        onDeleted: (callback: (data: any) => void) => () => void;
      };

      // Activity Log
      activityLog: {
        list: (filters?: { projectId?: string; userId?: string; type?: string; limit?: number; offset?: number; excludeAgents?: boolean }) => Promise<{ entries: ActivityLogEntry[]; total: number }>;
        memberStats: (startDate?: number, endDate?: number, projectId?: string) => Promise<MemberStats[]>;
        memberActivity: (startDate: number, endDate: number, granularity: 'day' | 'week' | 'month', projectId?: string) => Promise<MemberActivityResponse>;
        memberCommits: (startDate: number, endDate: number, granularity: 'day' | 'week' | 'month', projectId?: string) => Promise<import('@runhq/server-protocol').MemberCommitActivityResponse>;
        onCreated: (callback: (data: any) => void) => () => void;
        onDeleted: (callback: (data: any) => void) => () => void;
      };

      // Jobs (redesign — was "sessions")
      jobs: {
        list: (filters?: { projectId?: string; agentId?: string; active?: boolean; serverId?: string; includeArchived?: boolean }) => Promise<Job[]>;  // projectId maps to server tankId param
        /**
         * `list`, but a failed request THROWS instead of reporting an empty
         * list. Callers that treat "no jobs" as evidence to act destructively
         * on need to be able to tell an empty project from an unanswered
         * question; `list` deliberately flattens both to `[]`.
         */
        listOrThrow: (filters?: { projectId?: string; agentId?: string; active?: boolean; serverId?: string }) => Promise<Job[]>;
        get: (jobId: string) => Promise<Job | null>;
        create: (data: { agentId?: string; projectId: string; todoId?: string; name?: string; createBranch?: boolean; allocatePreview?: boolean; coder?: NewJobCoderChoice }) => Promise<Job | null>;
        rename: (jobId: string, name: string) => Promise<Job | null>;
        /** Re-name the job from what it has been doing lately; the renamed job, or why it could not be named. */
        generateName: (jobId: string) => Promise<{ job: Job } | { error: string }>;
        /**
         * End a job's session. `cleanupWorktree` REQUESTS that the worktree go
         * too; the server re-derives whether that's safe and may decline, so
         * `worktree` reports what it actually did, never what was asked.
         */
        close: (jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }) => Promise<{ job: Job; worktree: WorktreeCleanupResult | null } | null>;
        /**
         * Would ending this session be able to clean its worktree up? The
         * server's own guard — the dialog never derives "merged" itself. Null
         * when unanswerable; never to be read as permission.
         */
        worktreeCleanupVerdict: (jobId: string) => Promise<WorktreeCleanupVerdict | null>;
        delete: (jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }) => Promise<{ worktree: WorktreeCleanupResult | null } | 'busy' | null>;
        reorder: (jobIds: string[]) => Promise<void>;
        setOwner: (jobId: string, ownerUserId: string | null) => Promise<Job | null>;
        /** Pin (exempt from automatic removal) or unpin a job. */
        setPinned: (jobId: string, pinned: boolean) => Promise<Job | null>;
        /**
         * Archive a job by hand, or bring an archived one back. Unlike the
         * automatic sweeps this obeys neither the pin nor the at-rest guard —
         * it is the user's own instruction about their own job.
         */
        setArchived: (jobId: string, archived: boolean) => Promise<Job | null>;
        /**
         * The job's past conversation, read from its coder's transcript (no live session needed): `coder` null when
         * its coder holds none on disk. `refused` when the viewer may not open this job.
         */
        transcript: (jobId: string) => Promise<JobTranscriptResult>;
        /** The conversation before what `transcript` returned, a page at a time. */
        transcriptArchive: (jobId: string, cursor: { anchor: string } | { through: string } | { before: number }) => Promise<JobTranscriptArchiveResult>;
        /** The person's messages from before `cursor`, for the jump rail. */
        transcriptOutline: (jobId: string, cursor: ClaudeArchiveCursor) => Promise<ClaudeReplayOutlineResult>;
        searchChat: (projectId: string, q: string) => Promise<string[]>;  // job IDs whose chat content matches q
        getConversations: (jobId: string) => Promise<JobConversation[]>;
        getMessages: (jobId: string, conversationId?: string) => Promise<JobMessage[]>;
        createWorktree: (jobId: string, slug?: string) => Promise<{ job: Job; worktree: any } | null>;
        deleteWorktree: (jobId: string) => Promise<Job | null>;
        getDiff: (jobId: string) => Promise<{ diff: string; status: any } | null>;
        allocatePreview: (jobId: string) => Promise<{ job: Job; port: number; url: string } | null>;
        releasePreview: (jobId: string) => Promise<Job | null>;
        /**
         * Omit `confirm` to preflight (the server answers with a `code` saying
         * which dialog to show). Pass it once the user accepted that dialog:
         * passing it at all means "push, then open the PR"; including
         * `commitMessage` additionally authorizes committing the working tree.
         */
        openPr: (jobId: string, confirm?: { commitMessage?: string }) => Promise<OpenPrResult | null>;
        /** Say something to a job's coder; resumes one that is not running. See serverApi.jobs.sendMessage. */
        sendMessage: (jobId: string, text: string) => Promise<{ dispatched: boolean; jobId: string; channelId: string } | { error: string } | null>;
        /** What New job offers for the coder, and the caller's last pick. See serverApi.jobs.coderOptions. */
        coderOptions: () => Promise<NewJobCoderOptions | null>;
        /** Switch the job's coder (Claude Code ⇄ Codex) in place. See serverApi.jobs.switchCoder. */
        switchCoder: (jobId: string, kind: 'claude' | 'codex') => Promise<({ job: Job } & JobCoderSwitchResult) | { error: string; code?: string } | null>;
        getBranchWorkState: (jobId: string) => Promise<BranchWorkState | null>;
        onCreated: (callback: (data: any) => void) => () => void;
        onUpdated: (callback: (data: any) => void) => () => void;
        onClosed: (callback: (data: any) => void) => () => void;
        onDeleted: (callback: (data: any) => void) => () => void;
        onWorkflowEvent: (callback: (event: any) => void) => () => void;
        onWorkflowStateEvent: (callback: (msg: { channelId: string; runId: string; seq: number; event: any }) => void) => () => void;
        onWorkflowStateReplayDone: (callback: (msg: { channelId: string }) => void) => () => void;
        onWorkflowStateLagged: (callback: (msg: { channelId: string; runId: string }) => void) => () => void;
        subscribeWorkflowState: (channelId: string, lastSeenSeq: Array<{ runId: string; seq: number }>) => void;
        unsubscribeWorkflowState: (channelId: string) => void;
      };

      // GitHub — PR audit lifecycle pushes (REST lives in the client's githubApi)
      github: {
        onPrAuditUpdated: (callback: (data: { audit: import('@runhq/server-protocol').PrAudit }) => void) => () => void;
        onPrLinked: (callback: (data: import('@runhq/server-protocol').PrLinkedPayload) => void) => () => void;
        onPrMergeChange: (callback: (data: import('@runhq/server-protocol').PrMergeChangePayload) => void) => () => void;
        onAutoMergeStatus: (callback: (data: { status: import('@runhq/server-protocol').AutoMergeStatus }) => void) => () => void;
        onBranchStatusInvalidated: (callback: (data: import('@runhq/server-protocol').BranchStatusInvalidatedPayload) => void) => () => void;
        onBaseBranchSynced: (callback: (data: import('@runhq/server-protocol').BaseBranchSyncedPayload) => void) => () => void;
        onWorktreeMetricsUpdated: (callback: (data: import('@runhq/server-protocol').WorktreeMetricsUpdatedPayload) => void) => () => void;
        onPrPreviewStatus: (callback: (data: import('@runhq/server-protocol').PrPreviewStatePayload) => void) => () => void;
      };

      // Cloud API
      cloud: {
        login: () => Promise<{ success: boolean; error?: string }>;
        logout: () => Promise<{ success: boolean }>;
        getAuthState: () => Promise<{
          isLoggedIn: boolean;
          user: { id: string; email: string; name: string; picture?: string } | null;
          token: string | null;
        }>;
        getTemplates: () => Promise<Array<{
          id: string;
          serverId: string;
          name: string;
          description: string | null;
          iconUrl: string | null;
          sortOrder: number | null;
        }>>;
        getServers: () => Promise<{
          servers: Array<{
            id: string;
            name: string;
            /** Row lifecycle status ('online' | 'offline' | 'provisioning' | …). */
            status?: string;
            provider?: string | null;
            description?: string;
            serverUrl?: string;
            serverStatus?: string;
            serverToken?: string;
            role?: string;
            machineId?: string;
            machineState?: string | null;
            autoSuspendEnabled?: boolean;
            deploymentType?: string;
            memberCount?: number;
            iconUrl?: string | null;
            sortOrder?: number | null;
            ownerId?: string;
            /** The member's computer it runs on; null for every other workspace. Absent from an older API. */
            computerId?: string | null;
            computer?: EditionWire<'serverComputer'> | null;
            /** A retired "This computer" workspace's RunHQ desktop install (the caller's own rows only). */
            byodDeviceId?: string | null;
          }>;
          limits: {
            maxServers: number;
            currentCount: number;
            planId: string;
            /** Creating a workspace would be refused `plan_required` (absent from an older API). */
            planRequired?: boolean;
          } | null;
          /** Set when the list could not be loaded — `servers` is then NOT "none". */
          error?: string;
        }>;
        discoverCloudServer: (serverId: string) => Promise<{
          serverId: string;
          url: string;
          status: string;
        } | null>;
        discoverServer: (serverId: string, token: string) => Promise<{
          serverId: string;
          url: string;
          status: string;
        } | null>;
        createServer: (
          name: string,
          deploymentType?: 'local' | 'remote' | 'byod',
          region?: string,
          tier?: string,
          templateId?: string,
          provider?: string,
          /** `computerId`: one of the member's computers places it (byod only). */
          options?: { computerId?: string },
        ) => Promise<{
          success: boolean;
          server?: {
            id: string;
            name: string;
            serverToken?: string;
            serverUrl?: string;
            deploymentType?: string;
            machineId?: string;
            role?: string;
            autoSuspendEnabled?: boolean;
          };
          /** BYOD only: the one-time command that enrolls the user's machine. */
          enrollment?: EditionWire<'byodEnrollment'>;
          error?: string;
          /**
           * Why it was refused: `byod_unavailable` | `byod_setup_failed`, or a
           * plan refusal — `plan_required` | `server_limit` | `plan_tier` —
           * which choosing a plan answers.
           */
          code?: string;
        }>;
        renameServer: (serverId: string, name: string) => Promise<{ success: boolean; error?: string }>;
        getServerInfo: (serverId: string) => Promise<{
          success: boolean;
          server?: {
            id: string;
            name: string;
            deploymentType?: string;
            status?: string | null;
            serverUrl?: string | null;
            provider?: string | null;
            machineId?: string | null;
            region?: string | null;
            tier?: 'shared-cpu-1x' | 'shared-cpu-2x' | 'performance-cpu-2x' | 'performance-cpu-4x';
            autoSuspendEnabled?: boolean;
            autoSuspendIdleMinutes?: number;
            machineStartedAt?: string | null;
            rootPassword?: string | null;
            /** The provider refused to start this machine for lack of host capacity. */
            capacityBlocked?: boolean;
            capacityBlockReason?: string | null;
            /**
             * State of this server's host migration. `inProgress` comes from the
             * op lock (the migration outlives the request that started it);
             * `failedAt`/`error` are the durable record of the last attempt that
             * rolled back — without which a failed migration is indistinguishable
             * from one that never ran, since the rollback restores the row
             * exactly. Absent on API deployments older than 2026-08-11.
             */
            hostMigration?: {
              inProgress: boolean;
              startedAt: string | null;
              failedAt: string | null;
              error: string | null;
            };
            /** Newest published server image. Absent on older API deployments. */
            latestServerVersion?: string | null;
            /** The member's computer it runs on; null for every other workspace. Absent from an older API. */
            computerId?: string | null;
            computer?: EditionWire<'serverComputer'> | null;
          };
          error?: string;
        }>;
        getMachineUsage: (serverId: string) => Promise<{
          machineStartedAt: string | null;
          uptimeMinutes: number | null;
          hourlyRateCents: number;
          tier: string;
          error?: string;
        }>;
        setAutoSuspend: (serverId: string, autoSuspendEnabled: boolean, autoSuspendIdleMinutes?: number) => Promise<{
          success: boolean;
          server?: { id: string; autoSuspendEnabled: boolean; autoSuspendIdleMinutes: number };
          error?: string;
        }>;
        restartMachine: (serverId: string) => Promise<{
          success: boolean;
          status?: string;
          url?: string;
          error?: string;
          code?: string;
          /**
           * With `code: 'server_busy'`: the LockKind holding the server's op lock
           * (in the RunHQ cloud API), or null when there is no holder
           * — i.e. the workspace is QUARANTINED. Structured on purpose: the `error`
           * prose is a scrubbed, localizable sentence, not something to parse.
           */
          busyOp?: string | null;
        }>;
        updateMachineImage: (serverId: string) => Promise<{
          success: boolean;
          status?: string;
          url?: string;
          error?: string;
          code?: string;
          busyOp?: string | null;
        }>;
        rebuildMachine: (serverId: string) => Promise<{
          success: boolean;
          status?: string;
          error?: string;
          code?: string;
          busyOp?: string | null;
        }>;
        migrateHost: (serverId: string) => Promise<{
          success: boolean;
          status?: string;
          error?: string;
          code?: string;
          busyOp?: string | null;
        }>;
        getMigrateHostPreview: (serverId: string) => Promise<{
          success: boolean;
          eligible?: boolean;
          ineligibleReason?: string;
          region?: string;
          volumeGb?: number;
          estimatedSeconds?: number;
          willRotateToken?: boolean;
          error?: string;
        }>;
        resetRootPassword: (serverId: string) => Promise<{
          success: boolean;
          rootPassword?: string;
          error?: string;
        }>;
        changeRegion: (serverId: string, region: string) => Promise<{ success: boolean; region?: string; status?: string; error?: string; code?: string; busyOp?: string | null }>;
        validateTierChange: (serverId: string, tier: string) => Promise<{ success: boolean; error?: string; disk?: TierChangeDisk }>;
        changeTier: (serverId: string, tier: string) => Promise<{ success: boolean; tier?: string; status?: string; error?: string; code?: string; busyOp?: string | null }>;
        /**
         * Ownership transfer is two-party: this only REQUESTS it (a pending
         * transfer + an email to the recipient). Nothing moves until the
         * recipient accepts from the emailed link; on accept the BE rotates the
         * machine's credentials, makes them owner, and removes the caller.
         */
        transferOwnership: (serverId: string, email: string) => Promise<{ success: boolean; transfer?: PendingOwnershipTransfer; emailSent?: boolean; error?: string; code?: OwnershipTransferErrorCode }>;
        getPendingOwnershipTransfer: (serverId: string) => Promise<{ success: boolean; transfer?: PendingOwnershipTransfer | null; error?: string; code?: OwnershipTransferErrorCode }>;
        cancelOwnershipTransfer: (serverId: string) => Promise<{ success: boolean; error?: string; code?: OwnershipTransferErrorCode }>;
        /** Recipient side (`/transfer/accept?token=…`). Only the recipient account can read/accept/decline. */
        getOwnershipTransferInfo: (transferToken: string) => Promise<{ success: boolean; info?: OwnershipTransferInfo; error?: string; code?: OwnershipTransferErrorCode }>;
        acceptOwnershipTransfer: (transferToken: string) => Promise<{ success: boolean; serverId?: string; error?: string; code?: OwnershipTransferErrorCode; busyOp?: string | null }>;
        declineOwnershipTransfer: (transferToken: string) => Promise<{ success: boolean; error?: string; code?: OwnershipTransferErrorCode }>;
        deleteServer: (serverId: string, workspaceName: string) => Promise<{ success: boolean; error?: string; timedOut?: boolean; code?: string; busyOp?: string | null }>;
        /**
         * `409 { code: 'server_busy' }` like the rest of the lifecycle routes — a
         * quarantined or busy server is a CONFLICT, not a malformed request.
         */
        extendVolume: (serverId: string, sizeGb: number) => Promise<{ success: boolean; newSizeGb?: number; error?: string; code?: string; busyOp?: string | null }>;
        regenerateServerToken: (serverId: string) => Promise<{ success: boolean; serverToken?: string; error?: string }>;
        getServerSessionToken: (serverId: string) => Promise<{ success: boolean; serverSessionToken?: string; expiresIn?: number; error?: string }>;
        /** A refusal carries `code` (`plan_has_no_team`: the owner's plan has no room for another person). */
        inviteServerMember: (serverId: string, email: string, role: string) => Promise<{ success: boolean; error?: string; code?: string }>;
        /** Email invites not yet accepted (expired ones included — `expiresAt` tells). */
        getSentInvites: (serverId: string) => Promise<{ success: boolean; invites: Array<{ email: string; role: string; expiresAt: string; createdAt: string }>; error?: string }>;
        cancelInvite: (serverId: string, email: string) => Promise<{ success: boolean; error?: string }>;
        getServerMembers: (serverId: string) => Promise<{ success: boolean; members?: Array<{ user: { id: string; email: string; name?: string; avatarUrl?: string; mfaEnabled?: boolean }; role: string }>; error?: string }>;
        removeServerMember: (serverId: string, userId: string) => Promise<{ success: boolean; error?: string }>;
        resetServerMemberTwoFactor: (serverId: string, userId: string) => Promise<{ success: boolean; error?: string }>;
        banServerMember: (serverId: string, userId: string, reason?: string, deleteMessageHours?: number) => Promise<{ success: boolean; error?: string }>;
        unbanServerMember: (serverId: string, userId: string) => Promise<{ success: boolean; error?: string }>;
        getServerBans: (serverId: string) => Promise<{ success: boolean; bans?: Array<{ id: string; userId: string; userName: string | null; userEmail: string | null; reason: string | null; bannedById: string | null; createdAt: string }>; error?: string }>;
        // Invite Links (Discord-style shareable links)
        createInviteLink: (serverId: string, options: { expiresIn?: number; maxUses?: number }) => Promise<{
          success: boolean;
          inviteLink?: { id: string; code: string; expiresAt: string; maxUses: number | null; uses: number; createdBy: string };
          error?: string;
          /** A plan refusal's code, when the workspace forwards it. */
          code?: string;
        }>;
        getInviteLinks: (serverId: string) => Promise<{
          success: boolean;
          inviteLinks?: Array<{ id: string; code: string; expiresAt: string; maxUses: number | null; uses: number; createdBy: string; createdAt: string }>;
          error?: string;
        }>;
        revokeInviteLink: (serverId: string, linkId: string) => Promise<{ success: boolean; error?: string }>;
        getInviteLinkInfo: (code: string) => Promise<{
          success: boolean;
          invite?: { code: string; serverName: string; creatorName: string; expiresAt: string; valid: boolean };
          error?: string;
        }>;
        acceptInviteLink: (code: string) => Promise<{ success: boolean; serverId?: string; error?: string }>;
        listPublicPorts: (serverId: string) => Promise<{ success: boolean; portMappings?: Array<{ id: string; serverId: string; subdomain: string; port: number; label?: string; createdAt: string; updatedAt: string }>; domain?: string | null; error?: string }>;
        createPublicPort: (serverId: string, input: { subdomain: string; port: number; label?: string }) => Promise<{ success: boolean; portMapping?: { id: string; serverId: string; subdomain: string; port: number; label?: string; createdAt: string; updatedAt: string }; error?: string }>;
        deletePublicPort: (serverId: string, portId: string) => Promise<{ success: boolean; error?: string }>;
        checkSubdomain: (subdomain: string) => Promise<{ available: boolean; error?: string }>;
        onLogin: (callback: (data: { user: { id: string; email: string; name: string; picture?: string } }) => void) => () => void;
        onLogout: (callback: () => void) => () => void;
      } & Partial<EditionCloudBridge>;

      // Session Management
      session: {
        load: () => Promise<{
          lastServerId?: string;
          lastServerName?: string;
          lastServerUrl?: string;
          lastMachineId?: string;
          isLocalServer?: boolean;
          connectedAt?: number;
        } | null>;
        save: (session: {
          lastServerId?: string;
          lastServerName?: string;
          lastServerUrl?: string;
          lastMachineId?: string;
          isLocalServer?: boolean;
        }) => Promise<{ success: boolean }>;
        clear: () => Promise<{ success: boolean }>;
        get: () => Promise<{
          lastServerId?: string;
          lastServerName?: string;
          lastServerUrl?: string;
          lastMachineId?: string;
          isLocalServer?: boolean;
          connectedAt?: number;
        } | null>;
      };

      // Server Management (New Multi-Server API)
      server: {
        // Registry operations
        list: () => Promise<Array<{
          serverId: string;
          serverName: string;
          createdAt: number;
          updatedAt: number;
          isLocal: boolean;
          remoteUrl?: string;
          port?: number;
        }>>;
        getEntry: (serverId: string) => Promise<{
          serverId: string;
          serverName: string;
          createdAt: number;
          updatedAt: number;
          isLocal: boolean;
          remoteUrl?: string;
          port?: number;
        } | null>;
        getConfig: (serverId: string) => Promise<{
          serverId: string;
          serverName: string;
          serverId: string;
          port?: number;
          serverToken?: string;
          createdAt: number;
          updatedAt: number;
        } | null>;
        create: (serverId: string, serverName: string, options?: {
          isLocal?: boolean;
          remoteUrl?: string;
          serverToken?: string;
        }) => Promise<{ success: boolean; server?: any; error?: string }>;
        update: (serverId: string, updates: {
          serverName?: string;
          port?: number;
          remoteUrl?: string;
        }) => Promise<{ success: boolean; server?: any; error?: string }>;
        delete: (serverId: string) => Promise<{ success: boolean; error?: string }>;
        // Lifecycle
        start: (serverId: string, options?: { serverToken?: string }) => Promise<{
          success: boolean;
          url?: string;
          port?: number;
          error?: string;
        }>;
        stop: (serverId: string) => Promise<{ success: boolean; error?: string }>;
        stopAll: () => Promise<{ success: boolean }>;
        // Status
        getStatus: (serverId: string) => Promise<{
          serverId: string;
          running: boolean;
          port: number | null;
          url: string | null;
          startedAt: number | null;
          lastActivityAt: number | null;
          status: 'starting' | 'running' | 'stopping' | 'stopped' | 'error' | 'not_running';
        }>;
        listRunning: () => Promise<Array<{
          serverId: string;
          running: boolean;
          port: number | null;
          url: string | null;
          startedAt: number | null;
          lastActivityAt: number | null;
          status: string;
        }>>;
        isRunning: (serverId: string) => Promise<boolean>;
        updateActivity: (serverId: string) => Promise<{ success: boolean }>;
        // Session
        getLastServer: () => Promise<{ serverId: string; connectedAt?: number } | null>;
        setLastServer: (serverId: string) => Promise<{ success: boolean }>;
        // Paths
        getPaths: (serverId: string) => Promise<{
          dataDir: string;
          dbPath: string;
          agentsDir: string;
        }>;
        // Events
        onStarting: (callback: (data: { serverId: string; port: number }) => void) => () => void;
        onStarted: (callback: (data: { serverId: string; port: number; url: string }) => void) => () => void;
        onStopping: (callback: (data: { serverId: string }) => void) => () => void;
        onStopped: (callback: (data: { serverId: string; code?: number }) => void) => () => void;
        onError: (callback: (data: { serverId: string; error: string }) => void) => () => void;
        onAutoStopping: (callback: (data: { serverId: string; idleMinutes: number }) => void) => () => void;
      };

      // Local Server Management (supports multiple local servers)
      localServer: {
        getConfig: (serverId?: string) => Promise<{
          serverId: string;
          serverName?: string;
          serverId: string;
          isLocal: boolean;
          serverToken?: string;
          remoteServerUrl?: string;
          createdAt: number;
          updatedAt: number;
        } | null>;
        getAllLocalConfigs: () => Promise<Array<{
          serverId: string;
          serverName?: string;
          serverId: string;
          isLocal: boolean;
          serverToken?: string;
          remoteServerUrl?: string;
          createdAt: number;
          updatedAt: number;
        }>>;
        saveConfig: (config: {
          serverId: string;
          serverName?: string;
          serverId: string;
          isLocal: boolean;
          serverToken?: string;
          remoteServerUrl?: string;
          createdAt: number;
          updatedAt: number;
        }) => Promise<{ success: boolean; error?: string }>;
        clearConfig: (serverId?: string) => Promise<{ success: boolean; error?: string }>;
        isConfigured: (serverId?: string) => Promise<boolean>;
        start: (options?: { serverId?: string; serverToken?: string }) => Promise<{ success: boolean; error?: string; url?: string }>;
        stop: () => Promise<{ success: boolean; error?: string }>;
        getStatus: () => Promise<{
          running: boolean;
          port: number | null;
          serverId: string | null;
          serverId: string | null;
          url: string | null;
          startedAt: number | null;
        }>;
        isRunning: () => Promise<boolean>;
        getAllStatus: () => Promise<Array<{
          running: boolean;
          port: number;
          serverId: string;
          serverId: string;
          url: string;
          startedAt: number;
        }>>;
        onStarted: (callback: (data: { url: string; serverId: string; serverId: string }) => void) => () => void;
        onStopped: (callback: () => void) => () => void;
      };

      // Cloud Servers (server registry)
      cloudServers: {
        list: () => Promise<Array<{ id: string; name: string; createdAt?: number; updatedAt?: number }>>;
        get: (serverId: string) => Promise<{ id: string; name: string; createdAt?: number; updatedAt?: number } | null>;
        create: (data: { name: string }) => Promise<{ id: string; name: string; createdAt?: number; updatedAt?: number } | null>;
        update: (serverId: string, data: { name?: string }) => Promise<{ id: string; name: string; createdAt?: number; updatedAt?: number } | null>;
        delete: (serverId: string) => Promise<boolean>;
        // Real-time events
        onDeleted: (callback: (serverId: string) => void) => () => void;
      };

      // SSH
      ssh: {
        getStatus: (agentId: string) => Promise<{
          connected: boolean;
          host: string | null;
          username: string | null;
          port: number | null;
          commandHistory?: Array<{
            id: string;
            command: string;
            startTimestamp: number;
            endTimestamp?: number;
            output: string;
            exitCode?: number;
            isRunning: boolean;
          }>;
        }>;
        disconnect: (agentId: string) => Promise<{ success: boolean; error?: string }>;
        onConnected: (callback: (data: { agentId: string; host: string; username: string; port: number }) => void) => () => void;
        onCommandStart: (callback: (data: { agentId: string; command: string; timestamp: number }) => void) => () => void;
        onCommandOutput: (callback: (data: { agentId: string; data: string }) => void) => () => void;
        onCommandEnd: (callback: (data: { agentId: string; timestamp: number; exitCode: number }) => void) => () => void;
        onDisconnected: (callback: (data: { agentId: string }) => void) => () => void;
        onError: (callback: (data: { agentId: string; error: string }) => void) => () => void;
      };

      // Terminal
      terminal: {
        // Attach to a terminal session: `outputBuffer` is the current screen
        // serialized for `cols`×`rows` (write it into a reset xterm), sized
        // for this viewer's `dims` when given.
        connect: (terminalId: string, dims?: { cols: number; rows: number }) => Promise<{
          success: boolean;
          outputBuffer?: string;
          state?: { cwd: string; isRunning: boolean; currentCommand: string | null };
          cols?: number;
          rows?: number;
          /** Every PTY size change reaches this viewer as `onResized`, in the output stream (absent: an older server). */
          announcesResize?: boolean;
          error?: string;
        }>;
        sendInput: (terminalId: string, data: string) => Promise<{ success: boolean }>;
        signalUserInput: (terminalId: string) => void;
        write: (terminalId: string, data: string) => Promise<{ success: boolean }>;
        resize: (terminalId: string, cols: number, rows: number) => Promise<{ success: boolean }>;
        disconnect: (terminalId: string) => void;
        clear: (terminalId: string) => Promise<{ success: boolean }>;
        getHistory: (terminalId: string) => Promise<string>;
        // Upload an image (from clipboard paste) to the terminal's agent server
        uploadImage: (terminalId: string, imageData: string, mimeType: string) => Promise<{
          success: boolean;
          path?: string;
          error?: string;
        }>;
        runCommand: (channelId: string, command: string, cwd?: string) => Promise<{ success: boolean; sessionId?: string; error?: string }>;
        onData: (callback: (data: { agentId: string; data: string }) => void) => () => void;
        onOutput: (callback: (data: { instanceId: string; data: string }) => void) => () => void;
        onStateChanged: (callback: (data: {
          agentId: string;
          instanceId: string;
          cwd: string;
          isRunning: boolean;
          currentCommand: string | null;
          claude: { pid: number; claudeSessionId: string; name: string | null; activity: 'idle' | 'working' | 'unknown'; cwd: string | null } | null;
          claudeUnidentified: boolean;
          codex: { pid: number; threadId: string; cwd: string | null } | null;
          codexUnidentified: boolean;
        }) => void) => () => void;
        onResize: (callback: (data: { agentId: string; cols: number; rows: number }) => void) => () => void;
        onResized?: (callback: (data: { instanceId: string; cols: number; rows: number }) => void) => () => void;
      };

      /** The workspace's coder accounts at server scope — see serverApi's `coderAccounts`. */
      coderAccounts: {
        claude: ClaudeLoginCalls;
        codex: CodexLoginCalls;
      };
      // Claude Code (stream-json) sessions — the chat view of a terminal pane.
      claudeCode: {
        /** `paged`: the newest page only; `earlier` is where {@link history} reads on from. */
        connect: (instanceId: string, options?: { paged?: boolean }) => Promise<{
          success: boolean;
          events?: any[];
          earlier?: number | null;
          authRequired?: boolean;
          exited?: boolean;
          /** The durable `claude` conversation this process is attached to. */
          claudeSessionId?: string;
          cwd?: string;
          resumed?: boolean;
          /** A live process (can send) or a read-only mirror of a terminal's conversation. */
          kind?: 'process' | 'mirror';
          terminalId?: string | null;
          settings?: any;
          error?: string;
        }>;
        /** The page of the replay before sequence `before`, and where the one before it starts (null: none). */
        history: (instanceId: string, before: number) => Promise<{ success: boolean; events?: any[]; earlier?: number | null; error?: string }>;
        /** The conversation before the replay, a page at a time, from the coder's transcript (see `attachClaudeReplay`). */
        archive: (instanceId: string, cursor: ClaudeArchiveCursor) => Promise<ClaudeReplayArchiveResult>;
        /** The person's messages from before `cursor`, for the jump rail — a few KB, never the conversation itself. */
        outline: (instanceId: string, cursor: ClaudeArchiveCursor) => Promise<ClaudeReplayOutlineResult>;
        /**
         * `messageId` (a UUID per message) makes it safe to repeat; a lost
         * answer is retried under it. `unconfirmed`: no answer ever came — it
         * may be in the conversation (under `messageId`) or not.
         */
        send: (instanceId: string, content: string | any[], options?: { messageId?: string }) => Promise<{ success: boolean; error?: string; unconfirmed?: boolean }>;
        /** The person is typing into this conversation's composer — the chat's `terminal.signalUserInput`. */
        signalUserInput: (instanceId: string) => void;
        setPermissionMode: (instanceId: string, mode: string) => Promise<{ success: boolean; settings?: any; error?: string }>;
        setModel: (instanceId: string, model: string) => Promise<{ success: boolean; settings?: any; error?: string }>;
        setEffort: (instanceId: string, effort: string) => Promise<{ success: boolean; settings?: any; error?: string }>;
        interrupt: (instanceId: string) => Promise<{ success: boolean; error?: string }>;
        /** The coder's slash commands with descriptions, for the composer's `/` menu (empty for Codex). */
        commands?: (instanceId: string) => Promise<{ success: boolean; commands?: ComposerCommand[]; error?: string }>;
        /** Paths for the composer's `@` menu from the coder's own file index; folders end in `/`. */
        fileSuggestions?: (instanceId: string, query: string) => Promise<{ success: boolean; paths?: string[]; error?: string }>;
        /** Take back a queued message (sent mid-turn, not yet taken up); `withdrawn` false = it was already taken up. */
        withdraw: (instanceId: string, uuid: string) => Promise<{ success: boolean; withdrawn?: boolean; error?: string }>;
        /** Codex: re-check the login and run what was held behind the sign-in gate. */
        recheckSignIn: (instanceId: string) => Promise<{ success: boolean; error?: string }>;
        /** Send again what the session holds because its turn was refused for a usage limit. */
        retryHeld: (instanceId: string) => Promise<{ success: boolean; error?: string }>;
        /** The end of a background shell's or Monitor's output (last 8 KiB, ANSI included). */
        taskOutput: (instanceId: string, taskId: string) => Promise<{ success: boolean; output?: string; totalBytes?: number; truncated?: boolean; error?: string }>;
        /** A subagent's own conversation from its transcript: the newest page, or what it did after offset `after`. */
        agentTranscript: (instanceId: string, agentId: string, after?: number) => Promise<import('../api/serverApi').ClaudeAgentTranscriptResult>;
        /** Stop one background task (shell, Monitor or subagent). */
        stopTask: (instanceId: string, taskId: string) => Promise<{ success: boolean; error?: string }>;
        /** Answer a tool call held for approval; `feedback` denies it with what to do instead. */
        approve: (instanceId: string, toolUseId: string, decision: ClaudeApprovalDecision, feedback?: string) => Promise<{ success: boolean; error?: string }>;
        /** Back to before a person's message: its code, the conversation, or both (`dryRun`: only say what the code half changes). */
        rewind: (instanceId: string, options: { userMessageId: string; restore: ClaudeRewindRestore; dryRun?: boolean }) => Promise<ClaudeRewindResult>;
        /** A new conversation from this one (whole, or up to before a message): its id, or `empty` when nothing comes before. */
        fork: (instanceId: string, userMessageId?: string) => Promise<{ success: boolean; claudeSessionId?: string; empty?: boolean; error?: string }>;
        /** A side question beside this conversation: its instance. */
        sideOpen: (instanceId: string) => Promise<{ success: boolean; instanceId?: string; error?: string }>;
        sideClose: (sideInstanceId: string) => Promise<{ success: boolean; error?: string }>;
        disconnect: (instanceId: string) => void;
        onEvent: (callback: (data: { instanceId: string; agentId: string; event: any }) => void) => () => void;
        /** Conversations available in this channel's working directory, newest first. */
        listSessions: (agentId: string) => Promise<{
          success: boolean;
          cwd?: string;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          sessions: any[];
          unavailable?: boolean;
          jobSessionName?: string | null;
          error?: string;
        }>;
        loginStatus: (agentId: string) => Promise<{ success: boolean; status?: any; login?: any; code?: string; error?: string }>;
        loginStart: (agentId: string, method?: 'claudeai' | 'console') => Promise<{ success: boolean; login?: any; code?: string; error?: string }>;
        loginCode: (agentId: string, code: string) => Promise<{ success: boolean; login?: any; code?: string; error?: string }>;
        loginCancel: (agentId: string) => Promise<{ success: boolean; login?: any; error?: string }>;
        logout: (agentId: string) => Promise<{ success: boolean; status?: any; login?: any; code?: string; error?: string }>;
        /** Signing the workspace in to / out of Codex — see serverApi's `codexLogin`. */
        codexLogin: {
          status: (agentId: string) => Promise<CodexLoginResult>;
          start: (agentId: string, method?: CodexLoginMethod, apiKey?: string) => Promise<CodexLoginResult>;
          cancel: (agentId: string) => Promise<CodexLoginResult>;
          logout: (agentId: string) => Promise<CodexLoginResult>;
        };
        /** terminal → chat: stop the terminal's claude (if running) and attach a process to its conversation. */
        takeOver: (agentId: string, body: { terminalId: string; claudeSessionId?: string; coder?: 'claude' | 'codex' }) => Promise<{
          success: boolean;
          instanceId?: string;
          claudeSessionId?: string;
          cwd?: string;
          resumed?: boolean;
          stoppedTerminalClaude?: boolean;
          code?: string;
          conflictInstanceId?: string;
          error?: string;
        }>;
        /** chat → terminal: close the process and resume its conversation in the terminal it came from. */
        release: (agentId: string, instanceId: string) => Promise<{
          success: boolean;
          claudeSessionId?: string;
          terminalId?: string | null;
          resumeCommand?: string;
          code?: string;
          error?: string;
        }>;
      };

      // Instance (container/VM management) - permissive types for ported components
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      instance: Record<string, (...args: any[]) => any>;

      // Files - permissive types for ported components
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      files: Record<string, (...args: any[]) => any>;

      // App
      app: {
        getVersion: () => Promise<string>;
        getPlatform: () => Promise<string>;
        getConfig: () => Promise<{
          mode: string;
          defaultServerUrl: string;
          cloudApiUrl: string;
        }>;
        openExternal: (url: string) => Promise<void>;
      };
    } & Partial<EditionBridge>;
  }
}

export {};
