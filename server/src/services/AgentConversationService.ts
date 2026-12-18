import { startAgentRun } from '../agent/AgentRun.js';
import { buildTemplateEditorAgent } from './templateEditorAgent.js';
import { buildRuntimeOperatorAgent } from './runtimeOperatorAgent.js';
import { TEMPLATE_EDITOR_USER_ID } from './editorChatConversation.js';
import { defaultGraphEvolutionPolicy } from '../agent/policies/index.js';
import { runWorkflowToolDefinition, handleRunWorkflow } from '../agent/runWorkflowTool.js';
import type { AgentLoopFactoryDeps } from './agentLoopFactory.js';
import type { AgentRunHandle, AdditionalTool } from '../agent/types.js';
import type { ActiveLoopHandle } from '../workflow/engine.js';
import type { AgentEntity } from '@runhq/server-protocol';
import type { ChatChannelService } from './ChatChannelService.js';
import type { ChannelService } from './ChannelService.js';
import type { AgentEntityService } from './AgentEntityService.js';
import type { JobService } from './JobService.js';
import type { WorkflowService } from '../workflow/service.js';
import type { PendingApprovalStore } from '../workflow/destructiveOpApproval.js';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import type { WorkflowEditTarget } from '../workflow/editTarget.js';
import { formatFullTopology, isUnbuiltSeed } from '../workflow/modifyWorkflow.js';
import { buildDesignEnvironmentContext } from '../workflow/designContext.js';
import { buildSetSecretTool } from '../workflow/setSecretTool.js';
import { buildRuntimeTerminalTools } from './runtimeTerminalTools.js';
import { coderRunsUnderShell } from '../workflow/coderPtyOwnership.js';
import type { SecretVar } from './secrets/EnvSecretsStore.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { Message } from '@runhq/server-runtime';

/**
 * Default cap on how many prior messages we restore into a fresh loop.
 *
 * Rationale: `ToolAgentLoop` already runs observation-masking and
 * compression as it grows, but a cold-load that floods the model with
 * thousands of legacy lines wastes tokens before the first iteration. 50
 * mirrors the chat-channel pagination default (`ChatChannelService.getMessages`
 * `limit` default) and is the largest window the UI itself ever needs at
 * once for the visible thread.
 */
const PRIOR_HISTORY_DEFAULT_LIMIT = 50;

/**
 * Build the `<workflow_topology>` block fed to the conversational editor loop
 * so the agent sees the REAL current graph (node ids included) instead of
 * editing blind. Pure + exported for unit testing.
 */
export function buildEditorTopology(
  workflowService: {
    getForAgent?: (id: string) => { definition: WorkflowDefinition } | null | undefined;
    ensureDefaultForAgent?: (id: string) => { definition: WorkflowDefinition } | null | undefined;
  },
  agentEntityId: string,
): string {
  const def =
    workflowService.getForAgent?.(agentEntityId)?.definition ??
    workflowService.ensureDefaultForAgent?.(agentEntityId)?.definition ??
    null;
  if (!def || def.nodes.length === 0) {
    return '(current workflow: empty — only the default job-started trigger, no pipeline yet. You are designing from scratch.)';
  }
  return (
    'Current workflow graph (edit THESE real node ids — never invent ids):\n' +
    formatFullTopology(def)
  );
}

/**
 * `<workflow_topology>` block for the JOB-SCOPED design loop. Identical
 * contract to {@link buildEditorTopology} but reads the job's OWN forked
 * workflow (`job_workflows`) rather than the agent master — a QuickTask job
 * has no master agent; its planner-free seed lives only in its fork. The
 * agent edits THIS def via `modify_workflow` with a `{kind:'job'}` target,
 * which `modifyWorkflowTool` persists back via `saveJobWorkflow`.
 */
export function buildJobTopology(
  workflowService: { getJobWorkflow: (jobId: string) => { definition: WorkflowDefinition } | null | undefined },
  jobId: string,
): string {
  const def = workflowService.getJobWorkflow(jobId)?.definition ?? null;
  if (!def || def.nodes.length === 0) {
    return '(current workflow: empty — only the default job-started trigger, no pipeline yet. You are designing from scratch.)';
  }
  return (
    'Current workflow graph (edit THESE real node ids — never invent ids):\n' +
    formatFullTopology(def)
  );
}

/**
 * The ONE `AgentChatPoster` for every design-loop surface.
 *
 * Both `AgentRun`'s incremental chat mirror + `modifyWorkflowTool`'s
 * destructive-op confirmation gate route job targets through `post({jobId})`
 * and template targets through `postToChannel({channelId})`. Both paths now
 * funnel through a single channel-aware sink (`deliver`) so the transcript
 * always lands in the store THAT channel's UI actually reads:
 *
 *   - a job's backing `['agent']` channel → the agent-conversation store
 *     (`addConversationMessage` / `agent:message`) — identical to
 *     `makeWorkflowChatPoster`, the store the job chat panel + agent
 *     context-builder + compression read; and
 *   - the `['chat']` canvas-editor channel → the chat-channel store
 *     (`chatChannelService.addMessage` / `chat:message`) — byte-identical
 *     to the old `EditorChatPoster`.
 *
 * Before this, the JOB-scoped poster wrote `chat_channel_messages` while the
 * job panel renders the agent-conversation store — the design loop ran but
 * its transcript was invisible (empty agent chat). `post()` / `postToChannel`
 * return `false` when the channel can't be resolved (headless job) so the
 * destructive-op gate still aborts upfront rather than block on an
 * unreachable user — same boolean delivery contract.
 */
class ChannelAwareChatPoster implements AgentChatPoster {
  constructor(
    private readonly deps: {
      jobService: JobService;
      channelService: ChannelService;
      /** Persist + broadcast an assistant message, routed by channel UI
       *  contract. Returns the row id, or null when the channel is gone. */
      deliverAssistant: (
        channelId: string,
        message: string,
        metadata?: Record<string, unknown>,
      ) => { id: string } | null;
    },
  ) {}

  post(args: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }): boolean {
    const job = this.deps.jobService.get(args.jobId);
    if (!job?.channelId) return false;
    try {
      return this.deps.deliverAssistant(job.channelId, args.message, args.metadata) !== null;
    } catch (err) {
      console.warn('[ChannelAwareChatPoster] post failed:', err);
      return false;
    }
  }

  postToChannel(args: { channelId: string; message: string; metadata?: Record<string, unknown> }): boolean {
    try {
      return this.deps.deliverAssistant(args.channelId, args.message, args.metadata) !== null;
    } catch (err) {
      console.warn('[ChannelAwareChatPoster] postToChannel failed:', err);
      return false;
    }
  }
}

/**
 * A QuickTask job has no agent entity row (its config lives in the channel +
 * its forked workflow). `buildTemplateEditorAgent` only reads `serverId`, so
 * the loop just needs a structurally-valid `AgentEntity` carrying the job's
 * serverId. This builds that minimal entity (no DB row is created).
 */
function synthesizeDesignerEntity(serverId: string): AgentEntity {
  const now = Date.now();
  return {
    id: TEMPLATE_EDITOR_USER_ID,
    serverId,
    name: 'Designer',
    description: null,
    systemPrompt: null,
    enabledTools: [],
    runtime: 'peonbot',
    config: {},
    autoStartTasks: false,
    undeletable: false,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export interface AgentConversationServiceDeps extends AgentLoopFactoryDeps {
  chatChannelService: ChatChannelService;
  /**
   * The workflow subsystem's `ChannelService` — the SAME instance every
   * other job-kickoff path persists through. The design loop's transcript
   * (user goal + assistant replies) on a job's backing `['agent']` channel
   * MUST land in the agent-conversation store this service owns
   * (`addConversationMessage` / `agent:message`), exactly like
   * `makeWorkflowChatPoster` — that is the store the job's chat panel,
   * agent context-builder, and compression all read. Chat-featured
   * surfaces (the `['chat']` canvas-editor channel) keep using
   * `chatChannelService` unchanged. See {@link deliver}.
   */
  channelService: ChannelService;
  agentEntityService: AgentEntityService;
  workflowService: WorkflowService;
  /**
   * The SHARED typed destructive-op approval store — the SAME instance the
   * `POST /api/workflow-approvals/:token` route resolves against (job mode
   * already threads it through `startAgentRun`). Threading it here is the
   * fix that lets destructive `modify_workflow` ops on the conversational
   * template-editor surface gate on a real explicit approve/reject decision
   * instead of dead-ending as `rejected:'unsupported'`. Optional so the
   * service still constructs in contexts where the subsystem is absent
   * (the destructive path then falls back to its own capability check).
   */
  approvalStore?: PendingApprovalStore;
  /**
   * Last-resort auth-token resolver for the editor turn's Claude calls —
   * the SAME fallback the workflow subsystem uses
   * (`wireWorkflowSubsystem.resolveAuthToken`). The editor-chat HTTP request
   * does not reliably carry a Claude-usable bearer (cloud auth validates a
   * server-session JWT, not the user's API token), so without this the run
   * hits the BE proxy unauthenticated → 401 "Missing or invalid
   * Authorization header". Wire `() => toolLoopRunner.getLatestAuthToken()`.
   */
  getLatestUserAuthToken?: () => string | undefined;
  /**
   * Per-project Secret Variables store (names + values, `.env`-backed).
   * When wired together with `projectService`, job-scoped design turns get:
   *   - an `<environment_context>` block disclosing the EXISTING secret
   *     NAMES (so the agent reuses real names instead of inventing them),
   *   - the `set_secret` tool (so credentials the user pasted in chat are
   *     stored directly instead of echoed back with manual instructions),
   *   - post-apply `modify_workflow` warnings for unknown secret references.
   * Optional — absent in minimal test contexts; everything degrades to the
   * behavior from before secret-aware design.
   */
  projectSecretsService?: {
    read(projectId: string): SecretVar[];
    replace(projectId: string, vars: SecretVar[]): void;
  };
  /**
   * Project lookup for design-time grounding (name + startingFolder). The
   * job's project folder is where terminal nodes must run — without this the
   * design agent guesses generic paths like `/app/data/home/project`.
   */
  projectService?: {
    get(projectId: string): { name?: string | null; startingFolder?: string | null } | null | undefined;
  };
  /**
   * Cross-run memory store, for surfacing the agent's existing memory
   * namespaces into the design environment context (so the design agent
   * references/extends them instead of inventing parallel ones). Optional —
   * omitted in minimal fixtures; the memory section is simply left out.
   */
  agentMemory?: {
    namespaceSummary(agentId: string): Array<{ namespace: string; count: number }>;
  };
}

/**
 * Tool policy for the canvas-editor adapter: the agent may INSPECT
 * (`inspect_workflow`) and DESIGN the workflow (`modify_workflow`) and
 * CLARIFY (`ask_user`), but may NOT run it — the canvas surface has no
 * run-closer and running is an explicit user action from the UI.
 */
export const CANVAS_TOOL_POLICY = { include: ['modify_workflow', 'inspect_workflow', 'ask_user'] as string[] };

/**
 * Tool policy for the chat-to-idle adapter: design + clarify, PLUS the agent
 * may RUN the workflow (`run_workflow`) because chat has no separate "run"
 * affordance — the agent decides design-or-run from the conversation. The
 * `run_workflow` handler is bound to an injected `runCloser` by the caller.
 */
export const CHAT_TOOL_POLICY = { include: ['modify_workflow', 'inspect_workflow', 'ask_user', 'run_workflow'] as string[] };

/**
 * Tool policy for the JOB-SCOPED design loop, decided STRUCTURALLY from the
 * job's own current workflow definition.
 *
 * ASK XOR BUILD INVARIANT: `ask_user` is ALWAYS included in the policy.
 * The per-turn ask-vs-build decision lives in the templateEditorAgent prompt
 * and is structurally enforced in ServerToolExecutor (modify_workflow rejects
 * if ask_user is in-flight in the same turn). Removing the tool was the old
 * build-first approach; the new policy lets the model ask first when the
 * prompt has genuine consequential uncertainties, and build immediately when
 * the prompt is fully-specified or trivially defaultable.
 *
 * `modify_workflow`, `inspect_workflow`, `run_workflow`, and `ask_user` are
 * always available regardless of whether the seed is built or not.
 *
 * Pure / side-effect-free so it is directly unit-testable.
 */
export function designToolPolicyForJob(
  def: WorkflowDefinition | null | undefined,
): { include: string[] } {
  // ask_user is now always available; per-turn ask XOR build
  // decision lives in the templateEditorAgent prompt, not in tool removal.
  void def; // retained for signature compatibility — callers still pass jobDef
  return CHAT_TOOL_POLICY;
}

/**
 * The ask-vs-build decision now lives in the templateEditorAgent prompt
 * (per-turn ask XOR build); no separate clarification-layer compensation needed.
 *
 * This function is retained for import compatibility but always returns
 * undefined — the caller's `?? buildRefineLayer(...)` chain has also been
 * removed, so the clarificationPolicy layer is simply never injected.
 */
export function buildFirstClarificationLayer(
  toolPolicy: { include: string[] },
  jobDef?: WorkflowDefinition | null,
): string | undefined {
  // The ask-vs-build decision now lives in the templateEditorAgent prompt
  // (per-turn ask XOR build); no separate clarification-layer compensation needed.
  void toolPolicy;
  void jobDef;
  return undefined;
}

/**
 * Complement of buildFirstClarificationLayer. Fires ONLY once the graph is
 * built (ask_user is back in policy AND the def is no longer an unbuilt
 * seed). Directs the agent to critically review the pipeline it just built
 * and ask ONE focused batch of model-generated, consequential refinement
 * questions, then apply answers as in-place update_node edits. Mutually
 * exclusive with buildFirstClarificationLayer by construction.
 */
export function buildRefineLayer(
  toolPolicy: { include: string[] },
  def: WorkflowDefinition | null | undefined,
): string | undefined {
  if (!toolPolicy.include.includes('ask_user')) return undefined;
  if (!def || def.nodes.length === 0 || isUnbuiltSeed(def)) return undefined;
  return [
    'POST-BUILD REFINE (this turn): you have just built a working pipeline. It already runs with sensible defaults — never rebuild it and never dead-end.',
    '',
    'Now be critical about THIS specific graph. In ONE single `ask_user` call, ask the few genuinely-consequential choices a thoughtful operator would want to decide for what you built — derived from these specific nodes, NOT a fixed list (e.g. for a scheduled publish pipeline: schedule time + timezone, weekdays-only vs include weekends, topic focus, draft vs auto-publish, destination). Provide `options` whenever the answers are enumerable. Ask ONLY things that would change the graph; do not ask about details you already sensibly defaulted and stated.',
    '',
    'When the user answers, apply each change as an in-place `update_node` (do NOT rebuild, do NOT add parallel nodes). If the user does not answer, the default pipeline stands.',
  ].join('\n');
}

interface ConversationSession {
  agentEntityId: string;
  channelId: string;
  serverId: string;
  runHandle: AgentRunHandle | null;
}

/**
 * Per-agent conversation orchestrator. Owns a Map of sessions keyed by
 * agentEntityId. Calls startAgentRun with surface='template-editor'.
 *
 * Two entry adapters share the same loop core (`runTurn`):
 *
 *   - `sendMessage` (canvas editor): editor channel, canvasDirty/version
 *     guard, CANVAS_TOOL_POLICY, no runCloser.
 *   - `sendChatMessage` (chat-to-idle): caller-supplied channel, no guard,
 *     CHAT_TOOL_POLICY, runCloser injected and bound to `run_workflow`.
 *
 * Single-process safety: relies on per-user `server` being single-instance;
 * cross-process consistency would require a DB-backed session table.
 */
export class AgentConversationService {
  private readonly sessions = new Map<string, ConversationSession>();

  /**
   * Editor active-loop registrar passed to startAgentRun via hooks.
   * Keyed by agentEntityId so destructive-op confirmation can resolve the
   * right handle without an engine.
   */
  private readonly registrar = (() => {
    const handles = new Map<string, ActiveLoopHandle>();
    return {
      handles,
      register: (agentEntityId: string, handle: ActiveLoopHandle): void => {
        handles.set(agentEntityId, handle);
      },
      deregister: (agentEntityId: string): void => {
        handles.delete(agentEntityId);
      },
      get: (agentEntityId: string): ActiveLoopHandle | undefined =>
        handles.get(agentEntityId),
    };
  })();

  constructor(private readonly deps: AgentConversationServiceDeps) {}

  getOrCreateChannel(agentEntityId: string): { id: string } {
    return this.deps.chatChannelService.getOrCreateAgentEditChannel(agentEntityId);
  }

  /**
   * The ONE persistence + broadcast boundary for the design loop. Routes a
   * message to the store the TARGET channel's UI actually reads:
   *
   *   - `['chat']` canvas-editor channel → `chatChannelService.addMessage`
   *     + `chat:message` (byte-identical to the old Editor/JobChannelChatPoster
   *     — the editor surface renders the chat-channel store);
   *   - any other resolvable channel (a job's backing `['agent']` channel)
   *     → `channelService.addConversationMessage` + `agent:message`,
   *     mirroring `makeWorkflowChatPoster` EXACTLY — that is the store the
   *     job chat panel, agent context-builder, and compression all read.
   *
   * Before this, the design loop wrote a job channel's transcript to
   * `chat_channel_messages` while the panel renders the agent-conversation
   * store, so an assigned agent ran but its chat stayed empty.
   *
   * Returns the row id, or `null` when the channel can't be resolved (a
   * headless/stale job channelId) — callers gate on this exactly like
   * `makeWorkflowChatPoster`'s boolean delivery contract.
   */
  private deliver(args: {
    channelId: string;
    role: 'user' | 'assistant';
    content: string;
    /** The requesting human's identity (USER role only). Assistant identity
     *  is resolved from the channel, mirroring `makeWorkflowChatPoster`. */
    userId?: string;
    userName?: string;
    metadata?: Record<string, unknown>;
    /**
     * The message row already exists (the caller persisted it before
     * dispatching here — `POST /agents/:id/queue-message` writes the row
     * synchronously so it can return it in the HTTP response). Skip the
     * second write and only emit the live broadcast; without this, every
     * queue-message user turn landed TWICE in the conversation store — the
     * UI rendered it twice and `readPriorHistory` fed the duplicate turn
     * back to the model on every subsequent design-loop call.
     */
    alreadyPersistedId?: string;
  }): { id: string } | null {
    const channel = this.deps.channelService.get(args.channelId);

    if (channel?.enabledFeatures?.includes('chat')) {
      const senderId = args.role === 'user'
        ? (args.userId ?? TEMPLATE_EDITOR_USER_ID)
        : TEMPLATE_EDITOR_USER_ID;
      const senderName = args.role === 'user'
        ? (args.userName ?? 'user')
        : 'Template Editor';
      if (args.alreadyPersistedId) {
        // Row exists (caller persisted) — broadcast only. The chat-channel
        // store's live event carries the full row, so re-read it by id is
        // unnecessary: emit a minimal row-shaped payload.
        this.deps.eventBus.emit('chat:message', args.channelId, {
          id: args.alreadyPersistedId,
          channelId: args.channelId,
          userId: senderId,
          userName: senderName,
          content: args.content,
          createdAt: new Date().toISOString(),
        });
        return { id: args.alreadyPersistedId };
      }
      const row = this.deps.chatChannelService.addMessage(
        args.channelId, senderId, senderName, args.content, args.metadata,
      );
      this.deps.eventBus.emit('chat:message', args.channelId, row);
      return { id: row.id };
    }

    // Channel gone (stale/deleted) → nothing delivered, same as
    // makeWorkflowChatPoster returning false on an unresolvable channel.
    if (!channel) return null;

    // Job-backing ['agent'] channel — mirror makeWorkflowChatPoster exactly
    // so the design transcript is visible in the job chat panel and feeds
    // agent context/compression like every other job-kickoff path.
    const senderId = args.role === 'user' ? (args.userId ?? channel.id) : channel.id;
    const senderName = args.role === 'user' ? (args.userName ?? 'user') : channel.name;
    if (args.alreadyPersistedId) {
      // Row exists (caller persisted) — broadcast only, no second write.
      this.deps.eventBus.emit('agent:message', args.channelId, {
        role: args.role,
        content: args.content,
        senderId,
        senderName,
        ...(args.metadata ? { metadata: args.metadata } : {}),
      });
      return { id: args.alreadyPersistedId };
    }
    const finalMetadata = { ...(args.metadata ?? {}), senderId, senderName };
    const row = this.deps.channelService.addConversationMessage(
      args.channelId, args.role, args.content, finalMetadata,
    );
    this.deps.eventBus.emit('agent:message', args.channelId, {
      role: args.role,
      content: args.content,
      senderId,
      senderName,
      ...(args.metadata ? { metadata: args.metadata } : {}),
    });
    return { id: row.id };
  }

  /**
   * Symmetric read companion to {@link deliver}: load the channel's prior
   * conversation in the loop's `Message[]` shape so a fresh `ToolAgentLoop`
   * can be seeded with it. Routing matches `deliver` exactly so we read from
   * whichever store the channel's UI persists into:
   *
   *   - `['chat']` channels → `chatChannelService.getMessages` (the chat-channel
   *     store the editor + chat-to-idle surfaces render). Sender classification
   *     uses `userId === TEMPLATE_EDITOR_USER_ID` (the assistant id `deliver`
   *     writes), NOT display names — a real user whose name happens to be
   *     "Template Editor" is still a user.
   *   - job-backing `['agent']` channels → `channelService.getConversationMessages`
   *     (the agent-conversation store, which the job chat panel reads).
   *     `role` is stored on the row; we drop `system` rows since the loop's
   *     `Message` type only accepts `user | assistant`.
   *
   * `ChatChannelService.getMessages` returns DESC by createdAt, so we reverse
   * to chronological order. `ChannelService.getConversationMessages` is
   * already chronological by `seq`.
   *
   * Returns `[]` when the channel is unresolvable (matches `deliver`'s
   * resolution contract — a fresh seed first turn or a stale job channel id).
   * Callers pass `[]`/non-empty straight through to `startAgentRun` so the
   * downstream loop's "no history" branch fires only when the slice is empty.
   */
  private readPriorHistory(
    channelId: string,
    limit = PRIOR_HISTORY_DEFAULT_LIMIT,
    /**
     * Row id of the CURRENT turn's user message when the caller persisted it
     * before dispatching here (queue-message does). Prior history must not
     * contain the current turn — the loop receives it separately as the live
     * user message, so leaving the row in would present the turn twice.
     */
    excludeId?: string,
  ): Message[] {
    const channel = this.deps.channelService.get(channelId);
    if (!channel) return [];

    if (channel.enabledFeatures?.includes('chat')) {
      const rows = this.deps.chatChannelService.getMessages(channelId, { limit });
      // Pre-restore chronological order: chat-channel store returns newest
      // first; the loop expects oldest first.
      return rows
        .slice()
        .reverse()
        .filter(row => row.id !== excludeId)
        .map((row): Message => ({
          role: row.userId === TEMPLATE_EDITOR_USER_ID ? 'assistant' : 'user',
          content: row.content,
        }));
    }

    const conv = this.deps.channelService.getConversationMessages(channelId)
      .filter(m => m.id !== excludeId);
    const sliced = conv.length > limit ? conv.slice(conv.length - limit) : conv;
    return sliced
      .filter((m): m is typeof m & { role: 'user' | 'assistant' } =>
        m.role === 'user' || m.role === 'assistant',
      )
      .map((m): Message => ({ role: m.role, content: m.content }));
  }

  /**
   * Canvas-editor adapter. Posts to the agent's editor channel, applies the
   * dirty-aware version guard, uses CANVAS_TOOL_POLICY, no runCloser.
   * Behavior is byte-equivalent to the pre-rename `sendMessage`.
   */
  async sendMessage(args: {
    agentEntityId: string;
    message: string;
    userId: string;
    userName: string;
    canvasDirty: boolean;
    expectedWorkflowVersion?: number;
    /**
     * The requesting user's bearer token, forwarded to the Claude proxy for
     * the agent turn. Absent it, the run hits "Missing or invalid
     * Authorization header" (the BE proxy 401s an unauthenticated call).
     */
    authToken?: string;
  }): Promise<{ channelId: string; messageId: string }> {
    const editing = this.deps.agentEntityService.get(args.agentEntityId);
    if (!editing) throw new Error(`agent entity not found: ${args.agentEntityId}`);

    // Dirty-aware version guard
    if (args.canvasDirty && args.expectedWorkflowVersion !== undefined) {
      const current = this.deps.workflowService.ensureDefaultForAgent(args.agentEntityId);
      if (current.version !== args.expectedWorkflowVersion) {
        const err = new Error('workflow version mismatch — save or discard your edits first');
        (err as Error & { status?: number }).status = 409;
        throw err;
      }
    }

    const channel = this.getOrCreateChannel(args.agentEntityId);

    // Read prior history BEFORE `deliver` writes the current message. If we
    // read after, the just-posted user message would show up in the slice and
    // `loop.start` would re-add it as the turn's `task`, double-posting it to
    // the model. The current turn is supplied separately via `userMessage`.
    const priorMessages = this.readPriorHistory(channel.id);

    // Append the user's message, routed to the store this channel's UI
    // reads (editor channel is ['chat'] → chat-channel store, unchanged).
    const messageRow = this.deliver({
      channelId: channel.id,
      role: 'user',
      content: args.message,
      userId: args.userId,
      userName: args.userName,
    });
    if (!messageRow) throw new Error(`editor channel ${channel.id} could not be resolved`);

    // Resume the in-flight loop OR start a new turn
    const existing = this.sessions.get(args.agentEntityId);
    const handle = this.registrar.get(args.agentEntityId);
    if (existing?.runHandle && handle) {
      handle.append(args.message);
      return { channelId: channel.id, messageId: messageRow.id };
    }

    await this.runTurn({
      runTarget: { kind: 'template', agentEntityId: args.agentEntityId },
      channelId: channel.id,
      editing,
      userMessage: args.message,
      existingMessages: priorMessages,
      toolPolicy: CANVAS_TOOL_POLICY,
      authToken: args.authToken,
    });

    return { channelId: channel.id, messageId: messageRow.id };
  }

  /**
   * Chat-to-idle adapter. Posts the user message AND assistant replies to the
   * PASSED-IN channelId (not the editor channel), no canvasDirty/version
   * guard, uses CHAT_TOOL_POLICY, and threads `runCloser` through to bind the
   * `run_workflow` tool.
   */
  async sendChatMessage(args: {
    agentEntityId: string;
    message: string;
    channelId: string;
    userId: string;
    userName: string;
    runCloser: () => Promise<string | null>;
    /** Requesting user's bearer token — see sendMessage.authToken. */
    authToken?: string;
    /** 'runtime' = operating a running task (operator persona); default 'design'. */
    persona?: 'design' | 'runtime';
    /** Row id when the caller already persisted the user message — see deliver(). */
    prePersistedUserMessageId?: string;
  }): Promise<{ channelId: string; messageId: string }> {
    const editing = this.deps.agentEntityService.get(args.agentEntityId);
    if (!editing) throw new Error(`agent entity not found: ${args.agentEntityId}`);

    // Read prior history BEFORE `deliver` writes the current message — see
    // `sendMessage` for the duplication rationale. A pre-persisted current
    // turn is excluded by row id.
    const priorMessages = this.readPriorHistory(
      args.channelId, undefined, args.prePersistedUserMessageId,
    );

    // Append the user's goal, routed to the store the passed-in channel's
    // UI reads — a job's backing ['agent'] channel → the agent-conversation
    // store the job chat panel renders (the bug was: it went to the
    // chat-channel store, invisible in that panel).
    const messageRow = this.deliver({
      channelId: args.channelId,
      role: 'user',
      content: args.message,
      userId: args.userId,
      userName: args.userName,
      ...(args.prePersistedUserMessageId
        ? { alreadyPersistedId: args.prePersistedUserMessageId }
        : {}),
    });
    if (!messageRow) throw new Error(`channel ${args.channelId} could not be resolved`);

    // Resume the in-flight loop OR start a new turn
    const existing = this.sessions.get(args.agentEntityId);
    const handle = this.registrar.get(args.agentEntityId);
    // `persona` is intentionally NOT applied to an already-in-flight loop — the
    // message is appended to the running turn as-is. The correct persona takes
    // effect on the NEXT turn, when a fresh runTurn() is started.
    if (existing?.runHandle && handle) {
      handle.append(args.message);
      return { channelId: args.channelId, messageId: messageRow.id };
    }

    await this.runTurn({
      runTarget: { kind: 'template', agentEntityId: args.agentEntityId },
      channelId: args.channelId,
      editing,
      userMessage: args.message,
      existingMessages: priorMessages,
      toolPolicy: CHAT_TOOL_POLICY,
      runCloser: args.runCloser,
      authToken: args.authToken,
      persona: args.persona ?? 'design',
    });

    return { channelId: args.channelId, messageId: messageRow.id };
  }

  /**
   * JOB-SCOPED design adapter — the QuickTask entry point.
   *
   * A QuickTask job has no agent entity: its config lives in the channel and
   * its planner-free seed lives ONLY in its own forked workflow
   * (`job_workflows`). `routeJobKickoff` forks that row, then hands the user's
   * goal here. This runs the SAME loop core as the chat-to-idle adapter
   * (`CHAT_TOOL_POLICY` — design + clarify + run, with the `runCloser` backing
   * `run_workflow`) but with a `{kind:'job'}` target so `modify_workflow`
   * persists the designed graph into the JOB's own workflow via
   * `saveJobWorkflow` (modifyWorkflowTool already branches on `isJobTarget`).
   *
   * Posts the user message + every assistant reply to the job's backing
   * channel (`channelId`). No master agent is touched.
   */
  async sendJobDesignMessage(args: {
    jobId: string;
    /** The job's agent entity id, or null for an agent-less QuickTask job. */
    agentEntityId?: string | null;
    message: string;
    channelId: string;
    userId: string;
    userName: string;
    runCloser: () => Promise<string | null>;
    /** Requesting user's bearer token — see sendMessage.authToken. */
    authToken?: string;
    /** Row id when the caller already persisted the user message — see deliver(). */
    prePersistedUserMessageId?: string;
  }): Promise<{ channelId: string; messageId: string }> {
    const agentEntityId = args.agentEntityId ?? null;
    // The loop needs an `AgentLike` identity for prompt composition. When the
    // job has an agent entity, use it; otherwise synthesize the editor's
    // own identity (the template-editor persona) — exactly what the
    // template path's `buildTemplateEditorAgent` consumes. A QuickTask job
    // legitimately has no agent entity row.
    const editing: AgentEntity =
      (agentEntityId ? this.deps.agentEntityService.get(agentEntityId) : null) ??
      synthesizeDesignerEntity(this.deps.jobService?.get(args.jobId)?.serverId ?? '');

    // Read prior history BEFORE `deliver` writes the current message — see
    // `sendMessage` for the duplication rationale. A pre-persisted current
    // turn is excluded by row id.
    const priorMessages = this.readPriorHistory(
      args.channelId, undefined, args.prePersistedUserMessageId,
    );

    // Append the user's goal, routed to the store the job channel's UI
    // reads (a QuickTask job's ['agent'] backing channel → the
    // agent-conversation store its chat panel renders).
    const messageRow = this.deliver({
      channelId: args.channelId,
      role: 'user',
      content: args.message,
      userId: args.userId,
      userName: args.userName,
      ...(args.prePersistedUserMessageId
        ? { alreadyPersistedId: args.prePersistedUserMessageId }
        : {}),
    });
    if (!messageRow) throw new Error(`job channel ${args.channelId} could not be resolved`);

    // Resume the in-flight loop OR start a new turn (keyed by jobId).
    const existing = this.sessions.get(args.jobId);
    const handle = this.registrar.get(args.jobId);
    if (existing?.runHandle && handle) {
      handle.append(args.message);
      return { channelId: args.channelId, messageId: messageRow.id };
    }

    // designToolPolicyForJob now always returns CHAT_TOOL_POLICY
    // (ask_user always available). Per-turn ask XOR build is enforced via the
    // templateEditorAgent prompt and structurally via ServerToolExecutor.
    const jobDef = this.deps.workflowService.getJobWorkflow(args.jobId)?.definition ?? null;
    await this.runTurn({
      runTarget: { kind: 'job', jobId: args.jobId, agentEntityId },
      channelId: args.channelId,
      editing,
      userMessage: args.message,
      existingMessages: priorMessages,
      toolPolicy: designToolPolicyForJob(jobDef),
      runCloser: args.runCloser,
      authToken: args.authToken,
    });

    return { channelId: args.channelId, messageId: messageRow.id };
  }

  async clearThread(agentEntityId: string): Promise<void> {
    const session = this.sessions.get(agentEntityId);
    if (session?.runHandle) {
      session.runHandle.abort();
    }
    this.sessions.delete(agentEntityId);
    this.registrar.deregister(agentEntityId);
    const channel = this.deps.chatChannelService.getOrCreateAgentEditChannel(agentEntityId);
    this.deps.chatChannelService.deleteAllMessages(channel.id);
  }

  /**
   * Shared loop core for ALL adapters. ONE loop, parameterized by a
   * `runTarget` — there is no forked loop logic. The target decides only the
   * four boundary concerns that legitimately differ between surfaces:
   *
   *   - `sessionKey`     — what the per-conversation Map/registrar key is
   *                        (template: agentEntityId; job: jobId — a QuickTask
   *                        job has no stable agentEntityId).
   *   - `editTarget`     — the `WorkflowEditTarget` handed to startAgentRun
   *                        and thence to `modify_workflow`/`inspect_workflow`.
   *                        Template → writes the agent master; job → writes
   *                        the job's OWN forked workflow via `saveJobWorkflow`
   *                        (modifyWorkflowTool already branches on
   *                        `isJobTarget`; we only choose the discriminator).
   *   - `chatPoster`     — template posts via `EditorChatPoster.postToChannel`
   *                        to the editor channel; job posts via
   *                        `JobChannelChatPoster.post({jobId})` to the job's
   *                        backing channel (the path AgentRun + the
   *                        destructive-op gate use for job targets).
   *   - `topology`       — template reads the agent master; job reads the
   *                        job's fork.
   *
   * Everything else (the loop, the tool set, the typed destructive-op
   * approval store, the no-auto-run guard, the auth-token precedence) is
   * IDENTICAL across targets.
   */
  private async runTurn(args: {
    runTarget:
      | { kind: 'template'; agentEntityId: string }
      | { kind: 'job'; jobId: string; agentEntityId: string | null };
    channelId: string;
    editing: AgentEntity;
    userMessage: string;
    /**
     * Prior conversation snapshot, chronological, MUST NOT include the
     * current turn's user message. Forwarded to `startAgentRun` and on into
     * `loop.start(task, existingMessages)`. Empty/absent means
     * the loop starts with an empty `this.messages` — first-turn behavior.
     */
    existingMessages?: readonly Message[];
    toolPolicy: { include: string[] };
    runCloser?: () => Promise<string | null>;
    authToken?: string;
    persona?: 'design' | 'runtime';
  }): Promise<void> {
    const metaAgent = args.persona === 'runtime'
      ? buildRuntimeOperatorAgent(args.editing)
      : buildTemplateEditorAgent(args.editing);
    const { runTarget } = args;

    // Resolve the four boundary concerns ONCE, type-narrowed on the target
    // discriminator. Everything downstream consumes these resolved values —
    // there is no second `kind` branch in the loop body.
    //
    //   - sessionKey  : per-conversation Map/registrar key (template:
    //                   agentEntityId — stable per agent; job: jobId — a
    //                   QuickTask job has no stable agentEntityId).
    //   - editTarget  : the WorkflowEditTarget threaded to modify/inspect.
    //                   Job targets carry a synthetic runId (== jobId; there
    //                   is no engine run — it only keys the typed approval
    //                   store's pending entry, itself keyed by jobId) and a
    //                   `__design__` node id (out-of-band design, not a node
    //                   execution).
    //   - chatPoster  : ONE channel-aware poster for both targets. job →
    //                   post({jobId}); template → postToChannel({channelId}).
    //                   Both funnel through `deliver`, which routes by the
    //                   channel's UI contract (job ['agent'] channel →
    //                   agent-conversation store; ['chat'] editor channel →
    //                   chat-channel store, unchanged).
    //   - topology    : job reads the job's fork; template the agent master.
    const chatPoster: AgentChatPoster = new ChannelAwareChatPoster({
      jobService: this.deps.jobService!,
      channelService: this.deps.channelService,
      deliverAssistant: (channelId, message, metadata) =>
        this.deliver({ channelId, role: 'assistant', content: message, metadata }),
    });

    let sessionKey: string;
    let editTarget: WorkflowEditTarget;
    let workflowTopologyResolved: string;
    let jobIdOpt: string | undefined;
    let agentEntityIdOpt: string | undefined;
    // The job's OWN forked def, resolved ONCE for the job branch and reused
    // for both the topology block and the build-first clarification layer so
    // the layer can interpolate the seed's real job-started trigger id (no
    // redundant refetch — `buildJobTopology` consumes the same def).
    let jobDefForClarification: WorkflowDefinition | null = null;
    if (runTarget.kind === 'job') {
      sessionKey = runTarget.jobId;
      editTarget = {
        kind: 'job',
        jobId: runTarget.jobId,
        agentEntityId: runTarget.agentEntityId,
        runId: runTarget.jobId,
        nodeId: '__design__',
      };
      jobDefForClarification =
        this.deps.workflowService.getJobWorkflow(runTarget.jobId)?.definition ?? null;
      workflowTopologyResolved = jobDefForClarification
        ? 'Current workflow graph (edit THESE real node ids — never invent ids):\n' +
          formatFullTopology(jobDefForClarification)
        : buildJobTopology(this.deps.workflowService, runTarget.jobId);
      jobIdOpt = runTarget.jobId;
      agentEntityIdOpt = runTarget.agentEntityId ?? undefined;
    } else {
      sessionKey = runTarget.agentEntityId;
      editTarget = { kind: 'template', agentEntityId: runTarget.agentEntityId };
      workflowTopologyResolved = buildEditorTopology(this.deps.workflowService, runTarget.agentEntityId);
      jobIdOpt = undefined;
      agentEntityIdOpt = runTarget.agentEntityId;
    }

    // ---------- Design-time environment grounding (job targets) ----------
    // Resolve the job's project so the design agent sees the REAL project
    // folder and the EXISTING Secret Variable NAMES instead of inventing
    // them (regression: invented WP_HOST/WP_USER while
    // WP_USERNAME/WP_PASSWORD existed; hardcoded /app/data/home/project
    // while the project lived at /app/data/home/game-engine). Template
    // targets have no job → no project at design time; they degrade to the
    // ungrounded behavior. Every step is best-effort: grounding must never
    // block a design turn.
    const projectId: string | null =
      runTarget.kind === 'job'
        ? this.deps.jobService?.get(runTarget.jobId)?.projectId ?? null
        : null;
    const secretsStore = this.deps.projectSecretsService;
    const listSecretNames: (() => readonly string[]) | undefined =
      projectId && secretsStore
        ? () => {
            try {
              return secretsStore.read(projectId).map(v => v.name);
            } catch {
              return [];
            }
          }
        : undefined;
    let environmentContext = '';
    try {
      const project = projectId ? this.deps.projectService?.get(projectId) : undefined;
      const memAgentId = runTarget.agentEntityId ?? undefined;
      const memoryNamespaces = this.deps.agentMemory && memAgentId
        ? this.deps.agentMemory.namespaceSummary(memAgentId)
        : undefined;
      environmentContext = buildDesignEnvironmentContext({
        projectName: project?.name ?? undefined,
        projectFolder: project?.startingFolder ?? undefined,
        secretNames: listSecretNames ? listSecretNames() : [],
        secretsAvailable: !!listSecretNames,
        ...(memoryNamespaces ? { memoryNamespaces } : {}),
      });
    } catch (err) {
      console.warn('[AgentConversationService] design environment context skipped:', err);
    }

    // `run_workflow` is NOT in the universal tool registry — it is the
    // injected closure. Bind it via the same `additionalTools` mechanism
    // AgentRun uses for `route` / `report_capability_gap`. Only wired when
    // the policy opts in AND a runCloser is supplied.
    const additionalTools: AdditionalTool[] = [];
    // `set_secret` — lets the design agent store credentials the user pasted
    // in chat as project Secret Variables (instead of echoing them back and
    // demanding manual Project Settings steps). Job targets only: that is
    // the surface with a resolvable project.
    if (projectId && secretsStore) {
      additionalTools.push(
        buildSetSecretTool({
          read: () => secretsStore.read(projectId),
          replace: vars => secretsStore.replace(projectId, vars),
        }),
      );
    }
    if (args.toolPolicy.include.includes('run_workflow') && args.runCloser) {
      const runCloser = args.runCloser;
      additionalTools.push({
        definition: runWorkflowToolDefinition,
        handle: async (input) => {
          const r = await handleRunWorkflow(input as { reason: string }, { fireRun: runCloser });
          return r.ok
            ? { success: true, output: `workflow run started: ${r.runId}` }
            : { success: false, error: r.error };
        },
      });
    }

    // For the Runtime Operator persona on a job that has a worktree, inject
    // terminal tools so it can resume or interact with the Claude CLI session
    // running inside the worktree — rather than being limited to `run_workflow`.
    if (
      args.persona === 'runtime' &&
      this.deps.terminalSessionManager &&
      this.deps.jobService
    ) {
      // Resolve the worktree job. For a job runTarget it's direct; for the
      // template (chat-dispatch / live-coder) path runTarget carries no jobId,
      // so we resolve the channel's active task-linked worktree job — the same
      // job the dispatch reuses as the runtime target.
      let job = runTarget.kind === 'job' ? this.deps.jobService.get(runTarget.jobId) : null;
      if (!job) {
        const ACTIVE = new Set(['idle', 'working', 'running', 'needs_help']);
        const channelJobs = this.deps.jobService.listByChannel(args.channelId, { includeArchived: true });
        job =
          channelJobs.find(j => j.gitWorktreePath && !!j.todoId && ACTIVE.has(j.status)) ??
          channelJobs.find(j => j.gitWorktreePath) ??
          null;
      }
      const worktreePath = job?.gitWorktreePath;
      if (job && worktreePath) {
        const jobId = job.id;
        const agentId = job.channelId ?? job.agentId ?? jobId;
        const tm = this.deps.terminalSessionManager;
        const sessionResolver = {
          resolveOrCreate: async (jid: string, terminalId: string) => {
            const existing = tm.getSessionByLabel(jid, terminalId);
            if (existing) return { sessionId: existing.id, created: false };
            const sessionId = tm.createSession(agentId, {
              cwd: worktreePath,
              jobId: jid,
              label: terminalId,
              source: 'runtime-operator',
            });
            return { sessionId, created: true };
          },
          write: (sessionId: string, text: string): void => {
            tm.write(sessionId, text.replace(/\r?\n/g, '\r'));
          },
          injectEnv: (sessionId: string, env: Record<string, string>, unset: string[] = []): boolean =>
              tm.injectEnv(sessionId, env, unset),
        };
        additionalTools.push(
          ...(await buildRuntimeTerminalTools({
            agentId,
            jobId,
            worktreePath,
            terminalManager: tm,
            sessionResolver,
            // Walk the PTY shell's descendant tree — same check the workflow engine
            // uses — so a raw command is never written into a live coder's TUI.
            isCoderAlive: (sessionId, kind) => {
              const shellPid = tm.getSession(sessionId)?.pty?.pid;
              return shellPid ? coderRunsUnderShell(shellPid, kind) : false;
            },
          })),
        );
      }
    }

    const target = editTarget;
    const controller = new AbortController();

    const workflowTopology = workflowTopologyResolved;

    // Resolve the Claude auth token with the SAME precedence the workflow
    // subsystem uses (wireWorkflowSubsystem.resolveAuthToken): the request's
    // bearer first, then the workflows-service token, then the cached latest
    // user token captured by ToolLoopRunner from prior authenticated agent
    // requests. The editor-chat HTTP request alone does not carry a
    // Claude-usable bearer under cloud auth, so the fallback is what makes
    // the turn authenticate exactly like the working job/workflow surfaces.
    const resolvedAuthToken =
      args.authToken ??
      this.deps.config.workflowsServiceAuthToken ??
      this.deps.getLatestUserAuthToken?.();

    // `agentEntityId` opt is for assigned-task matching + composer scope. A
    // QuickTask job has no agent entity (its config lives in the channel +
    // its forked workflow), so only thread it when present. `jobId` is set
    // for job targets so AgentRun's incremental chat mirror routes through
    // `chatPoster.post({jobId})` (the path JobChannelChatPoster delivers on).
    const handle = await startAgentRun(
      {
        surface: 'template-editor',
        agent: metaAgent,
        ...(agentEntityIdOpt !== undefined ? { agentEntityId: agentEntityIdOpt } : {}),
        ...(jobIdOpt !== undefined ? { jobId: jobIdOpt } : {}),
        channelId: args.channelId,
        target,
        trigger: null,
        promptLayers: {
          graphEvolutionPolicy: defaultGraphEvolutionPolicy(),
          workflowTopology,
          ...(environmentContext ? { environmentContext } : {}),
          // The ask-vs-build decision lives in the templateEditorAgent
          // prompt (per-turn ask XOR build). buildFirstClarificationLayer now
          // always returns undefined; buildRefineLayer is no longer chained.
          ...((): { clarificationPolicy?: string } => {
            const layer = buildFirstClarificationLayer(args.toolPolicy, jobDefForClarification);
            return layer ? { clarificationPolicy: layer } : {};
          })(),
        },
        toolPolicy: args.toolPolicy,
        ...(listSecretNames ? { listSecretNames } : {}),
        // Thread the SHARED approval store so destructive modify_workflow
        // ops on this surface gate on a real approve/reject decision via
        // POST /api/workflow-approvals/:token — exactly how job-mode runs
        // get it. AgentRun forwards opts.approvalStore to the
        // modify_workflow handler's deps.approvalStore.
        ...(resolvedAuthToken ? { authToken: resolvedAuthToken } : {}),
        ...(this.deps.approvalStore ? { approvalStore: this.deps.approvalStore } : {}),
        ...(additionalTools.length > 0 ? { additionalTools } : {}),
        ...(args.existingMessages && args.existingMessages.length > 0
          ? { existingMessages: args.existingMessages }
          : {}),
        hooks: {
          chatPoster,
          activeLoopRegistrar: {
            register: (h: ActiveLoopHandle) => this.registrar.register(sessionKey, h),
            deregister: () => this.registrar.deregister(sessionKey),
          },
        },
        userMessage: args.userMessage,
        signal: controller.signal,
      },
      this.deps,
    );

    this.sessions.set(sessionKey, {
      agentEntityId: sessionKey,
      channelId: args.channelId,
      serverId: args.editing.serverId,
      runHandle: handle,
    });

    handle.result
      .then(() => {
        this.sessions.delete(sessionKey);
        this.registrar.deregister(sessionKey);
        if (runTarget.kind === 'job') {
          // Job-scoped design writes the job's OWN fork (saveJobWorkflow)
          // and modify_workflow emits its own graph-mutated event — there
          // is no agent master to broadcast `agentWorkflow.updated` for
          // (a QuickTask job has no master agent).
          //
          // Secrets are handled in the design loop itself: when a node needs
          // a token/password/URL the agent references it as `{{secret.NAME}}`
          // and asks the user — in chat, via the normal design transcript —
          // to add a Secret Variable with that NAME in Project Settings.
          // There is no post-build per-node credential affordance to surface.
          return;
        }
        // Template path: broadcast a final canvas-refresh — covers any
        // modify_workflow that landed via the loop. The agentWorkflow.updated
        // handler in workflowStore re-fetches and the canvas re-renders.
        const agentEntityId = runTarget.agentEntityId;
        const wf = this.deps.workflowService.ensureDefaultForAgent(agentEntityId);
        this.deps.eventBus.emit('agentWorkflow.updated', agentEntityId, wf.version, args.channelId);
      })
      .catch((err: Error) => {
        console.warn('[AgentConversationService] turn failed:', err);
        this.sessions.delete(sessionKey);
        this.registrar.deregister(sessionKey);
      });
  }
}
