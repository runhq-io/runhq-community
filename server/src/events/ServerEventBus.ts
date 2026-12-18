/**
 * ServerEventBus - Typed EventEmitter for all server broadcast events.
 *
 * Replaces three parallel callback chains:
 *   Chain A: HTTP route handlers -> broadcast helpers (10 callbacks)
 *   Chain B: WebSocket message handlers -> broadcast helpers (4 callbacks)
 *   Chain C: ToolLoopRunner -> ToolLoopCallbacks (12 callbacks)
 *
 * All subsystems emit events onto this single bus; server.ts subscribes
 * and translates them into WebSocket broadcasts.
 */

import { EventEmitter } from 'events';
import type {
  Agent, Category, AgentGroup, Channel, ChatChannel, ChatChannelMessage, ServerRole,
  Project, AgentEntity, Todo, Job, ActivityLogEntry, WorkflowEvent, PrAudit, PrLinkedPayload,
  PrMergeChangePayload,
  AutoMergeStatus,
  BranchStatusInvalidatedPayload,
  BaseBranchSyncedPayload,
  WorktreeMetricsUpdatedPayload,
  PrPreviewStatePayload, DeployRecord,
  StorageChangedPayload,
  ServerSettings,
} from '@runhq/server-protocol';
import type { ActiveGoalRow } from '../db/schema.js';
import type { FollowupStoppedPayload } from '../services/github/githubJobFollowup.js';
import type { OperatorSummary } from '../operator/OperatorMemoryService.js';

export interface InstancePayload {
  instanceId: string;
  modalityType: string;
  label: string;
  state: Record<string, unknown>;
}

export interface ProjectSandboxStatePayload {
  projectId: string;
  enabled: boolean;
  trusted: boolean;
  allowlist: Array<{ hostPath: string; sandboxPath: string; mode: 'ro' | 'rw'; tier: 2 | 3 }>;
}

export interface ProjectWorktreeRulesPayload {
  projectId: string;
  enabled: boolean;
  deniedGlobs: string[];
  trackedMatches: string[];
}

interface ServerEvents {
  // Entity CRUD events (Chain A: HTTP + Chain B: WS)
  'agent:change': [agent: Agent, action: 'created' | 'updated' | 'deleted'];
  'category:change': [category: Category, action: 'created' | 'updated' | 'deleted'];
  'group:change': [group: AgentGroup, action: 'created' | 'updated' | 'deleted'];
  'channel:change': [channel: Channel, action: 'created' | 'updated' | 'deleted'];
  'chat-channel:change': [channel: ChatChannel, action: 'created' | 'updated' | 'deleted'];
  'role:change': [role: ServerRole, action: 'created' | 'updated' | 'deleted'];
  'role:assignment': [userId: string, roleId: string, action: 'assigned' | 'unassigned'];
  /** Roles granted to invited emails changed. Carries nothing: the grants hold invitees' emails, which only manage_roles holders may read — they refetch. */
  'role:pending-change': [];
  'instance:created': [agentId: string, instance: InstancePayload];
  'instance:closed': [agentId: string, instanceId: string];
  /** A live instance's state changed (a terminal's activity, say) — the client patches its copy in place. */
  'instance:stateChanged': [agentId: string, instanceId: string, state: Record<string, unknown>];

  // Agent execution events (Chain C: ToolLoop)
  'agent:tool-start': [agentId: string, tool: { name: string; input: Record<string, unknown> }];
  'agent:tool-end': [agentId: string, tool: { name: string }, result: any];
  'agent:server-tool': [agentId: string, toolName: string, input: Record<string, unknown>, result: unknown];
  'agent:thinking': [agentId: string, text: string, costCents?: number, inputTokens?: number, outputTokens?: number];
  'agent:response': [agentId: string, text: string, costCents?: number, inputTokens?: number, outputTokens?: number];
  'agent:chunk': [agentId: string, chunk: string];
  'agent:message': [
    agentId: string,
    message: {
      /**
       * Persisted message id. Optional for backward compatibility — legacy
       * emitters (HTTP routes, ToolLoopRunner) omit it and the WS bridge
       * synthesizes one. Emitters that persist first (the operator
       * subsystem) pass the real id so the client can key messages stably
       * and apply later {@link 'agent:message_updated'} patches in place.
       */
      id?: string;
      role: 'user' | 'assistant' | 'system';
      content: string;
      senderId?: string;
      senderName?: string;
      /** Per-conversation monotonic sequence number, when known. */
      seq?: number;
      /** ISO-8601 creation timestamp, when known. */
      createdAt?: string;
      /**
       * Optional metadata blob round-tripped to clients (e.g. workflow-event
       * details for the chat-as-log surface). Keep it small — anything bulky
       * belongs in workflow_run_events fetched on demand.
       */
      metadata?: Record<string, unknown>;
    },
    excludeSenderId?: string,
  ];
  /**
   * An already-posted conversation message was patched in place (its content
   * and/or metadata changed). Emitted by the operator subsystem's
   * broadcasting ChannelService when a tool-activity line transitions from
   * `running` to its result. Carries the full updated message so the client
   * can locate it by `id` and re-render without a refetch.
   */
  'agent:message_updated': [
    agentId: string,
    message: {
      id: string;
      role: 'user' | 'assistant' | 'system';
      content: string;
      senderId?: string;
      senderName?: string;
      seq?: number;
      createdAt?: string;
      metadata?: Record<string, unknown>;
    },
  ];
  'agent:state-change': [agentId: string, state: string, data?: any];
  'agent:done': [agentId: string];
  'agent:error': [agentId: string, error: string];

  // Chat messages (emitted from HTTP routes that can't access WS directly)
  'chat:message': [channelId: string, message: ChatChannelMessage];
  /**
   * A human (non-agent) message was sent in a channel's live chat via the WS
   * `chat:send` handler. The live-chat bridge listens for this to drive the
   * coder PTY (chat-message trigger) and mirror the message out to the widget
   * live session, for channels whose job has a `chat-message` trigger. Carries
   * raw fields (not a persisted row) because the bridge needs the author + text,
   * not the chat message row id.
   */
  'chat:human-message': [payload: { channelId: string; text: string; userId: string; userName: string; messageId: string }];
  'agentWorkflow.updated': [agentEntityId: string, version: number, channelId: string];
  'jobWorkflow.updated': [jobId: string, updatedAt: number, channelId: string];

  // Redesign: Entity CRUD events
  'project:change': [project: Project, action: 'created' | 'updated' | 'deleted'];
  'project:sandbox-changed': [state: ProjectSandboxStatePayload];
  'project:worktree-rules-changed': [state: ProjectWorktreeRulesPayload];
  'agent-entity:change': [entity: AgentEntity, action: 'created' | 'updated' | 'deleted'];
  /** Server settings were saved; carries the settings as they now stand. */
  'server-settings:change': [settings: ServerSettings];
  'todo:change': [todo: Todo, action: 'created' | 'updated' | 'deleted' | 'upvoted', meta?: { fromSync?: boolean; oldStatus?: string }];
  'job:change': [job: Job, action: 'created' | 'updated' | 'closed' | 'deleted'];
  // PR AI-audit lifecycle (running → completed/error) — broadcast so the
  // Pull Requests tab can update audit badges live.
  'pr-audit:change': [audit: PrAudit];
  'pr:linked': [payload: PrLinkedPayload];
  // A merge started or finished for a pull request — broadcast so every viewer's
  // Merge button shows the same truth (and who is doing it), not just the tab
  // that clicked. `inFlight: null` = it ended, either outcome.
  'pr-merge:change': [payload: PrMergeChangePayload];
  // "Merge when ready" reached a different conclusion about a branch (waiting
  // on the audit, refused by GitHub, merged…) — broadcast so the job header
  // says what the server is actually doing.
  'auto-merge:status': [status: AutoMergeStatus];
  // An automatic GitHub follow-up (auto-fix, auto-resolve, auto-merge) gave up
  // on a job's branch and handed it back to a person — server-internal, so
  // auto-merge can tell them about work it was going to merge.
  'followup:stopped': [payload: FollowupStoppedPayload];
  // A ref the server itself moved (PR merge/close/link, base-sync, worktree
  // create/delete) may have changed these branches' merge signals. Broadcast as
  // an INVALIDATION so clients revalidate what they track in the background,
  // rather than the server recomputing git status nobody asked for.
  // `branches: null` = the whole project (the base moved, so every branch shifts).
  'branch-status:invalidated': [payload: BranchStatusInvalidatedPayload];
  // The workspace fast-forwarded (or failed to) a project's LOCAL base branch
  // because the base moved on GitHub outside the UI's Merge button — a push to
  // the base, a PR merged on github.com. Broadcast so a viewer learns their
  // checkout couldn't follow without having clicked anything.
  'base-branch:synced': [payload: BaseBranchSyncedPayload];
  // A background measurement for one worktree finished (its disk size or its
  // divergence from the base branch). Carries that worktree's complete current
  // metrics so the Git tab's worktree list fills in its pending cells live —
  // the list itself is served without waiting on these.
  'worktree-metrics:updated': [payload: WorktreeMetricsUpdatedPayload];
  // A storage survey finished (Server settings › Storage). Coarse by design:
  // a survey is large and names every project's worktrees, so receivers
  // refetch `GET /api/storage` rather than take the payload off the wire.
  'storage:changed': [payload: StorageChangedPayload];
  // The Claude account pool moved: an account's usage was read, the live
  // account switched, a sign-in progressed. Content-free by design — account
  // names and usage are for manage_agent holders, so receivers refetch
  // `GET /api/coders/claude/accounts` (permission-gated) instead.
  'claude-accounts:changed': [payload: { at: number }];
  // Deploy run lifecycle (running → success/failure, then task-update patch) —
  // broadcast so the Deploy tab history updates live for all viewers.
  'deploy:update': [payload: { projectId: string; record: DeployRecord }];
  // PR preview lifecycle (preparing → starting → ready/failed, stopped) —
  // broadcast so the Preview buttons in the PRs tab / JobView update live.
  'pr-preview:status': [payload: PrPreviewStatePayload];
  'activity:created': [entry: ActivityLogEntry];
  'activity:deleted': [entryId: string, todoId: string];

  // Redesign: Job execution events (mirrors agent:* but scoped to job)
  'job:tool-start': [jobId: string, tool: { name: string; input: Record<string, unknown> }];
  'job:tool-end': [jobId: string, tool: { name: string }, result: any];
  'job:thinking': [jobId: string, text: string];
  'job:response': [jobId: string, text: string];
  'job:chunk': [jobId: string, chunk: string];
  'job:message': [jobId: string, message: { role: 'user' | 'assistant'; content: string; senderId: string; senderName: string }, excludeSenderId?: string];
  'job:state-change': [jobId: string, state: string, data?: any];
  'job:done': [jobId: string];
  'job:error': [jobId: string, error: string];

  // Workflow engine events — emitted by WorkflowEngine, broadcast over WS
  'workflow:event': [jobId: string, event: WorkflowEvent];

  /**
   * Channel Active Goal changed (M8 D20). `goal` is the freshly-written row on
   * `set_active_goal`, or `null` when `clear_active_goal` removed it. Emitted
   * by the operator tools and broadcast over WS so clients can update the
   * channel header without polling.
   */
  'agent:active_goal': [payload: { channelId: string; goal: ActiveGoalRow | null }];

  /**
   * Channel history was compacted into a pinned operator summary (M8 D14).
   * Emitted by `OperatorMemoryService.maybeCompact` after the new
   * `operator_summaries` row + chat-message card are committed and the
   * previous summary (if any) has been marked `superseded_by`.
   *
   * Subscribers (server.ts WS bridge) translate this into a broadcast so the
   * client's Memory tab and operator-summary card surface refresh without
   * polling. The full row is included rather than just the id so receivers
   * can render the new summary without a follow-up fetch.
   */
  'agent:summary': [payload: { channelId: string; summary: OperatorSummary }];
}

export type { ServerEvents };

export class ServerEventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50); // Multiple subscribers per event
  }

  override emit<K extends keyof ServerEvents>(event: K, ...args: ServerEvents[K]): boolean {
    return super.emit(event, ...args);
  }

  override on<K extends keyof ServerEvents>(event: K, listener: (...args: ServerEvents[K]) => void): this {
    return super.on(event, listener as any);
  }
}
