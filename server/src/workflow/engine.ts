import type { WorkflowDefinition, WorkflowEvent, WorkflowNode, WorkflowEdgeRouting } from '@runhq/server-protocol';
import type { WorkflowService } from './service.js';
import type { WorkflowRunService, PersistedRun } from './runService.js';
import type { WorkflowRunEventsStore } from './runEventsStore.js';
import type { ModifyVisits, NodeExecutorRegistry, PendingApproval } from './executors/base.js';
import type { ExecutionContext } from './executors/base.js';
import { compileCondition, flattenCtxForConditions } from './edgeConditions.js';
import type { AgentMemoryStore } from './agentMemoryStore.js';
import type { RepairRunner } from './repair/repairRunner.js';
import { WorkflowEventBus } from './eventBus.js';
import { CAPS, RunCapacityError } from './resourceCaps.js';
import { maskSecrets } from './security/maskSecrets.js';
import { getRunState, type RunState } from './runState.js';
import { Redactor } from './redactor.js';
import { NOTHING_PRIVATE, assertMayActOnJob, assertMayStopJob, type JobActGuard } from '../services/privacy/JobPrivacy.js';

/** Reader seam so the secret-resolution logic is unit-testable. */
export interface RunSecretsReader {
  readByFolder(folder: string): { name: string; value: string }[];
}

/**
 * Resolve the flat secret map for a run from its project folder. A missing
 * folder or an unreadable/broken `.env` resolves to {} — secrets must never
 * abort a run; the agent simply sees no `{{secret.*}}` available.
 */
export function resolveSecretsForRun(
  projectPath: string | undefined,
  reader: RunSecretsReader,
  opts?: { untrusted?: boolean },
): Record<string, string> {
  // FAIL CLOSED: an untrusted (widget-origin) run gets NO project secrets, so a
  // Terminal node can't `export` them into the confined-but-env-readable PTY and
  // an HTTP node can't POST `{{secret.NAME}}` out. bwrap masks the `.env` file on
  // disk, not env vars — this is what closes the env channel for untrusted runs.
  if (opts?.untrusted) return {};
  if (!projectPath) return {};
  try {
    return Object.fromEntries(reader.readByFolder(projectPath).map(v => [v.name, v.value]));
  } catch {
    return {};
  }
}

export interface EnqueueArgs {
  jobId: string;
  /** Null when the job has no persistent agent (QuickTask flow). */
  agentId: string | null;
  triggerNodeId: string;
  triggerInput: unknown;
  authToken?: string;
  /**
   * Who makes the job run (services/privacy/JobPrivacy.ts JobActGuard): the member whose message, start or button it is;
   * null for RunHQ itself (a cron, a webhook, a customer's message, a follow-up), which runs no private job.
   */
  actingUserId: string | null;
}

export type WsBroadcaster = (jobId: string, event: WorkflowEvent) => void;

/**
 * Workflow-run job context exposed to executors as `ctx.$job`.
 *
 * Mirrors the legacy template variables (TASK_ID/TASK_TITLE/ALL_TASK_DETAILS/…)
 * resolved by `utils/commandTemplate.ts` for the agent's "On Job Start, Run
 * Command" field. Surfacing them here lets workflow Terminal/HTTP/etc. nodes
 * use `{{$job.taskId}}`, `{{$job.allTaskDetails}}` and similar via the
 * standard `templating.ts` resolver — keeping a single source of truth for
 * job/task metadata across the legacy and workflow paths.
 */
export interface JobContext {
  jobId: string;
  agentName: string;
  /**
   * True when the job is driven by an UNTRUSTED (widget-origin) ticket. The
   * engine uses this to FAIL CLOSED on project Secret Variables: an untrusted
   * run gets NO secrets in its executor context, so a Terminal node can't
   * `export` them into the (bwrap-confined but env-readable) PTY and an HTTP
   * node can't `{{secret.NAME}}` them to an external endpoint. The filesystem
   * sandbox masks `.env` on disk but not env vars — this closes that channel.
   */
  untrusted?: boolean;
  /** Immutable job-creation snapshot selecting chat-owned vs PTY coder launch. */
  coderLaunchMode?: 'chat' | 'terminal';
  taskId?: string;
  /** Pre-assigned Claude Code session id for the job's coder (`--session-id`); see jobSession.ts. */
  claudeSessionId?: string;
  /** Canonical (BE) task id — used to derive the Worktree node's default branch slug. */
  canonicalTaskId?: string;
  taskTitle?: string;
  taskDescription?: string;
  allTaskDetails?: string;
  /** How the coder talks to the people on this job's ticket — LIVE_CHAT_INSTRUCTIONS for its audience. */
  liveChatInstructions: string;
  projectPath?: string;
  /** Set at run time by the Worktree node once it provisions the branch/worktree. */
  gitBranch?: string;
  gitWorktreePath?: string;
  /**
   * Why `gitWorktreePath` is not on disk and could not be put back — set only
   * then. A coder launched there would die on spawn with nothing on screen; the
   * launch fails with this instead (see coderWorkingDir's callers).
   */
  gitWorktreeUnavailable?: string;
  /**
   * Chat-channel ID for the job — the runtime identifier the chat UI
   * subscribes to for terminal tabs and `instance:created` events.
   * Distinct from the AgentEntity ID used for workflow lookups. Executors
   * should prefer this when scoping side effects so they're visible in the
   * chat surface; falls back to AgentEntity ID for headless runs.
   */
  channelId?: string;
}

/**
 * Resolves the `$job` ctx for a workflow run.
 *
 * Returning undefined means the job has no associated task (e.g. a workflow
 * triggered by a webhook before any todo is assigned); the run still proceeds
 * but `ctx.$job` is omitted, so `{{$job.*}}` placeholders resolve to empty
 * strings via the templating engine.
 */
export interface JobContextResolver {
  resolve(jobId: string): Promise<JobContext | undefined>;
}

// ---------------------------------------------------------------------------
// Active-loop registry
//
// While an agentic node is running its state-agent loop, that loop registers
// an append handle here so chat messages typed by the user can be injected
// into the loop's running conversation as user turns. The agent sees them on
// its next thought iteration without requiring a "wait for input" tool.
//
// Keys are jobIds. The map is deliberately in-memory only — loops are
// transient (they run for the lifetime of one workflow step), and there is no
// meaningful state to persist across server restarts.
// ---------------------------------------------------------------------------

export interface ActiveLoopHandle {
  /** Append a plain-text user message to the loop's in-flight conversation. */
  append(message: string): void;
  /**
   * Resolve when the next user message arrives in the loop. Rejects only
   * when the run is aborted (user stops the agent, or the engine kills it).
   * Optional — loops that don't need user-input gating leave this undefined.
   *
   * There is intentionally no timeout. A question to the user is a blocking
   * gate — silently giving up after N minutes would let the agent decide on
   * its own without input, which is the exact bug this contract prevents.
   *
   * The loop owns the resolver. `appendToActiveLoop` resolves any pending
   * await before appending the message to the loop's conversation — so the
   * agent sees the reply both as the tool's return value AND as a user-turn
   * message on its next thought.
   */
  awaitNextUserMessage?(jobId: string): Promise<string>;
  /**
   * One-shot peek of the most recently injected reflection message
   * (one prefixed with `[BAD_ROUTE]`, `[STALL]`, or `[REFLECTION:*]`) without
   * consuming it. Returns null if none. The engine surfaces this into
   * `ctx.$injectedUserMessage` so executors can react to structured
   * reflection signals explicitly rather than relying on the agent to
   * notice an unprefixed user turn.
   */
  peekQueuedReflection?(): string | null;
}

export class WorkflowEngine {
  private queues = new Map<string, Promise<unknown>>();   // per-job FIFO
  private activeLoops = new Map<string, ActiveLoopHandle>(); // jobId → loop handle
  /**
   * jobId → abort fn for that job's currently-executing run. Runs are
   * serialised per job (see `queues`), so at most one entry per job exists at a
   * time. Registered at the top of executeSteps, cleared in its finally.
   *
   * This is the external stop path the user's Stop button relies on: workspace
   * and task chat turns run as workflow-engine runs, whose per-run
   * AbortController is otherwise local to executeSteps (only the wall-timer
   * fires it). Without this, POST /agents/:id/stop could stop the ToolLoopRunner
   * and cosmetically idle the status, but the workflow run kept stepping and
   * re-emitted 'running' — the "Stop doesn't stop" bug. See cancelJob().
   */
  private activeRunAborts = new Map<string, () => void>(); // jobId → abort fn
  /**
   * Per-run `modify_workflow` counters, keyed by runId. A workflow run can
   * traverse multiple agent nodes; each node spins up a fresh
   * `ServerToolExecutor`. The per-run caps (calls, added nodes, confirmation
   * prompts) must survive those boundaries, so the canonical counter state
   * lives here and is initialised at run start, cleared on run finish.
   */
  private modifyVisits = new Map<string, ModifyVisits>();

  /**
   * Per-run pending-approval tokens for destructive `modify_workflow` ops.
   * Keyed by the opaque token string; each entry carries `runId` so we can
   * bulk-delete all tokens for a finished run in the `finally` block.
   *
   * Storing these on the engine (not on individual executor instances) means
   * the two-call dance survives executor-instance boundaries — if for any
   * reason two executor objects participate in the same run, the token issued
   * by one is still consumable by the other.
   */
  private pendingApprovals = new Map<string, PendingApproval & { runIdForCleanup: string }>();

  /**
   * Per-run counter of "stale takenEdgeId" recovery attempts, keyed by runId.
   * The engine surfaces the FIRST stale takenEdgeId per run to the active
   * agent loop as a `[BAD_ROUTE]` user-turn injection and re-executes the same
   * node so the agent can emit a valid route. A SECOND stale takenEdgeId in
   * the same run is treated as a hard failure (no infinite retry). Cleared
   * alongside other per-run state when the run finishes.
   */
  private badRouteRetries = new Map<string, number>(); // runId → retry count

  /** Per-run total self-repair attempts, keyed by runId. */
  private repairAttempts = new Map<string, number>();
  /** Per-run per-node self-repair attempts, keyed by runId → (nodeId → count). */
  private repairNodeAttempts = new Map<string, Map<string, number>>();

  /** Look up a pending-approval token. Returns undefined when not found. */
  getPendingApproval(token: string): PendingApproval | undefined {
    const entry = this.pendingApprovals.get(token);
    if (!entry) return undefined;
    const { runIdForCleanup: _unused, ...rest } = entry;
    return rest;
  }

  /** Store a pending-approval token. */
  setPendingApproval(token: string, entry: PendingApproval): void {
    this.pendingApprovals.set(token, { ...entry, runIdForCleanup: entry.runId });
  }

  /** Remove a pending-approval token (one-shot consumption). */
  deletePendingApproval(token: string): void {
    this.pendingApprovals.delete(token);
  }

  /**
   * Who may act on which job (services/privacy/JobPrivacy.ts): every way into a job's run — starting one (enqueue), a
   * message into its loop (appendToActiveLoop), cancelling it (cancelJob) — asks it, so every caller inherits it.
   */
  private actGuard: JobActGuard = NOTHING_PRIVATE;

  setActGuard(guard: JobActGuard): void {
    this.actGuard = guard;
  }

  /** Register an active loop handle for the given job. */
  registerActiveLoop(jobId: string, handle: ActiveLoopHandle): void {
    this.activeLoops.set(jobId, handle);
  }

  /** Deregister the active loop handle for the given job (call on loop exit). */
  deregisterActiveLoop(jobId: string): void {
    this.activeLoops.delete(jobId);
  }

  /**
   * Cancel the in-flight workflow run for a job, if one is executing. Aborts the
   * run's AbortController — the loop's in-flight model call unwinds as an
   * intentional abort (no `state:error`), the executing node returns, and the
   * between-steps guard in executeSteps finalises the run as `cancelled`.
   * Returns true when a run was signalled, false when the job has no active run.
   *
   * Wired to the user's Stop button (POST /agents/:id/stop) so stopping a
   * workflow-backed chat/task actually halts the run instead of only
   * cosmetically flipping status to idle while the run keeps stepping.
   */
  cancelJob(jobId: string, actingUserId: string | null): boolean {
    // Stopping is the safe direction: anyone who may read the job (a teammate on another member's browser job too).
    assertMayStopJob(this.actGuard, actingUserId, jobId);
    const abort = this.activeRunAborts.get(jobId);
    if (!abort) return false;
    abort();
    return true;
  }

  /** Read the per-run modify-workflow counters. Returns undefined when uninitialised. */
  getModifyVisits(runId: string): ModifyVisits | undefined {
    return this.modifyVisits.get(runId);
  }

  /** Increment a per-run modify-workflow counter. No-op when the runId has no initialised entry. */
  bumpModifyVisits(
    runId: string,
    field: keyof ModifyVisits,
    delta: number,
  ): void {
    const v = this.modifyVisits.get(runId);
    if (!v) return;
    v[field] += delta;
  }

  /**
   * Append a user message to the active loop for the given job.
   * Returns true if there was an active loop, false if the job has no running loop
   * (message is silently dropped — the caller persists it to chat history regardless).
   *
   * `actingUserId` is whose message it is (null: RunHQ itself, e.g. the activity monitor's stall reflection): one that
   * may not act on the job is refused (JobPrivacyError), whether a loop runs or not.
   */
  appendToActiveLoop(jobId: string, message: string, actingUserId: string | null): boolean {
    assertMayActOnJob(this.actGuard, actingUserId, jobId, 'message');
    const handle = this.activeLoops.get(jobId);
    if (!handle) return false;
    handle.append(message);
    return true;
  }

  /**
   * Publish a workflow event through the engine's bus from outside the class
   * (typically: tool handlers in ServerToolExecutor that need to emit events
   * like `workflow.graph.mutated`). The bus already handles `jobId` enrichment
   * for events that carry it; events without `jobId` are dropped defensively so
   * a faulty caller can't publish unroutable events to the WS bridge.
   */
  emitWorkflowEvent(event: WorkflowEvent): void {
    const jobId = (event as { jobId?: string }).jobId;
    if (!jobId) return;
    this.emit(event, jobId);
  }

  /**
   * Look up the active-loop handle for a given job, if a loop has registered.
   * Used by executors that need to call back into the loop (e.g. to await the
   * next user message for chat confirmation in the `modify_workflow` handler).
   */
  getActiveLoop(jobId: string): ActiveLoopHandle | undefined {
    return this.activeLoops.get(jobId);
  }

  /**
   * Return the live job-fork workflow definition for the given job.
   * Satisfies `WorkflowEngineRef.getJobDefinition` — AgentNodeExecutor calls
   * this to inspect `flags.allowAgentModification` before deciding whether
   * to pass the `graph` category in `enabledTools`.
   */
  getJobDefinition(jobId: string): { flags?: { allowAgentModification?: boolean } } | undefined {
    return this.workflowSvc.getJobWorkflow(jobId)?.definition ?? undefined;
  }

  /**
   * Engine-verified projection of a workflow run for working-memory consumers
   * (the agent's `<workflow_topology>` block, future UI surfaces).
   *
   * Returns `undefined` when the engine was constructed without a
   * `runEventsStore` (older bootstraps / minimal test fixtures). Callers must
   * treat `undefined` as "no run state available" and fall back to status-less
   * rendering — never to fabricated state.
   */
  getRunState(jobId: string, runId: string): RunState | undefined {
    if (!this.runEventsStore) return undefined;
    return getRunState(
      { runSvc: this.runSvc, eventsStore: this.runEventsStore, workflowSvc: this.workflowSvc },
      jobId,
      runId,
    );
  }

  constructor(
    private workflowSvc: WorkflowService,
    private runSvc: WorkflowRunService,
    private registry: NodeExecutorRegistry,
    private eventBus: WorkflowEventBus,
    broadcast: WsBroadcaster,
    private jobContextResolver?: JobContextResolver,
    private runEventsStore?: WorkflowRunEventsStore,
    private projectSecrets?: RunSecretsReader,
    private agentMemory?: AgentMemoryStore,
    private repairRunner?: RepairRunner,
  ) {
    // Bridge: the legacy WS broadcaster becomes a bus subscriber for back-compat.
    // Engine code outside this constructor never calls `broadcast` directly any
    // more — it calls `this.emit()` which publishes to the bus, and this
    // subscriber fans the event out to the per-job WS room. Routing key is the
    // `jobId` carried on every published event (added by `emit()`); events
    // without one (defensive) are dropped at the bridge so a faulty publisher
    // can't crash the WS layer.
    this.eventBus.subscribe(event => {
      const jobId = (event as { jobId?: string }).jobId;
      if (jobId) broadcast(jobId, event);
    });
  }

  /**
   * Publish a WorkflowEvent through the bus. The engine attaches `jobId` to
   * every event so subscribers (the WS bridge, the run-events store) can
   * route/persist by job without re-deriving it from `runId`. Events that
   * already carry `jobId` in the protocol (e.g. `workflow.run.started`) are
   * preserved as-is — the runtime override is identical to the literal.
   */
  private emit(event: WorkflowEvent, jobId: string): void {
    const enriched = { ...event, jobId } as WorkflowEvent;
    this.eventBus.publish(enriched);
  }

  /**
   * Enqueue a run for the given job. The run record is created synchronously
   * (status='queued'); the returned promise resolves with the runId without
   * waiting on any prior FIFO entry's step walk. Step execution proceeds
   * asynchronously and is serialized per-job — observe progress via WS events
   * (`workflow.run.*`/`workflow.step.*`) or by polling `runService.get(runId)`.
   *
   * HTTP handlers (chat, webhook, cron-fire, test-run) MUST use this method —
   * awaiting full completion can block a request for up to RUN_WALL_TIME_MS.
   *
   * Synchronous failure surface: cap-exceeded, forkForJob, and createRun all
   * happen before this method returns, so a failure surfaces immediately to
   * the HTTP caller rather than being absorbed into the queued continuation.
   *
   * Multiple enqueues against the same jobId run sequentially (FIFO): each
   * enqueue creates its run record immediately, but its step walk runs only
   * after the previous run's step walk completes.
   */
  async enqueue(args: EnqueueArgs): Promise<string> {
    assertMayActOnJob(this.actGuard, args.actingUserId, args.jobId, 'message');
    if (this.runSvc.countActive() >= CAPS.MAX_ACTIVE_RUNS_PER_SERVER) {
      throw new RunCapacityError();
    }

    const jw = this.workflowSvc.forkForJob(args.jobId, args.agentId);
    const run = this.runSvc.createRun({
      jobId: args.jobId,
      agentId: args.agentId,
      definitionSnapshot: jw.definition,
      triggerNodeId: args.triggerNodeId,
      triggerInput: args.triggerInput,
    });

    const tail = this.queues.get(args.jobId) ?? Promise.resolve();
    const continuation = tail.catch(() => {}).then(() => this.executeSteps(args, run));
    this.queues.set(
      args.jobId,
      continuation.then(
        () => {},
        () => {},
      ),
    );

    return run.id;
  }

  /**
   * Wait for a run to reach a terminal state (completed/failed/cancelled).
   * Provided for tests and rare diagnostic callers; production code observes
   * runs via WS events.
   */
  async waitForCompletion(runId: string, timeoutMs = 30_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const run = this.runSvc.get(runId);
      if (!run) throw new Error(`waitForCompletion: run ${runId} not found`);
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
        return;
      }
      await new Promise(r => setTimeout(r, 5));
    }
    throw new Error(`waitForCompletion: run ${runId} did not finish within ${timeoutMs}ms`);
  }

  /**
   * Walk the steps of a run that's already been created in 'queued' state.
   * Transitions the run to 'running', emits the started event, executes
   * nodes sequentially, and finalises the run.
   *
   * Any error escaping the per-step try/catch (registry miss, broadcast
   * failure, including the 'workflow.run.started' broadcast itself) is
   * caught by the outer try/catch so the run is finalised as 'failed'
   * rather than left dangling in 'running' and counting against
   * MAX_ACTIVE_RUNS_PER_SERVER.
   */
  private async executeSteps(args: EnqueueArgs, run: PersistedRun): Promise<void> {
    const ac = new AbortController();
    const wallTimer = setTimeout(() => ac.abort(), CAPS.RUN_WALL_TIME_MS);
    // Expose this run's abort to external callers (the user's Stop button →
    // engine.cancelJob). Cleared in the finally below. Runs are serialised per
    // job, so this never clobbers a concurrent run for the same job.
    this.activeRunAborts.set(args.jobId, () => ac.abort());

    // Per-run Redactor: executors that surface project Secret Variables register
    // their raw values here; emitRedacted below scrubs them from every
    // secret-bearing event before it reaches the event bus / WS clients.
    const redactor = new Redactor();

    // Emit a WorkflowEvent through the bus after applying credential redaction.
    // Used for events that can carry credential values (step output, tool payloads,
    // thoughts, stderr). Events that carry no user data (run.started, node.pending,
    // edge.traversed, etc.) use the raw this.emit() path to avoid unnecessary cloning.
    const emitRedacted = (event: WorkflowEvent): void => {
      this.emit(redactor.redactDeep(event) as WorkflowEvent, args.jobId);
    };
    // `$now` is the UTC ISO timestamp the run was scheduled with — captured
    // ONCE per run so every step in the run sees the same value (no drift
    // between the file path's `{{$date}}` and the chat node's content). `$date`
    // is the YYYY-MM-DD prefix of `$now`, the most common shape an agent
    // reaches for when designing daily-cron pipelines (e.g.
    // `draft-{{$date}}.md`). Pre-2026-05-20 these weren't defined, so the
    // design agent's reasonable defaults dead-ended with
    // `templating: unresolved reference {{$date}}` and the file node failed
    // every scheduled run. Mirror in `client/src/components/workflow/
    // inspectors/availableVariables.ts` so the canvas validator agrees.
    const nowIso = new Date().toISOString();
    const ctx: Record<string, unknown> = {
      $trigger: args.triggerInput,
      $visits: {} as Record<string, number>,
      $now: nowIso,
      $date: nowIso.slice(0, 10),
    };

    // Hoisted so the outer defensive catch block (`run.finished` on a thrown
    // executor-registry lookup, broadcast failure, etc.) can attach it.
    // Resolved from `ctx.$job` after the job-context resolver runs; defaults
    // to '' for headless runs with no backing channel.
    let runChannelId = '';

    try {
      this.runSvc.markRunning(run.id);
      // Initialise per-run counters for modify_workflow. Cleared in the
      // `finally` block below regardless of run outcome.
      this.modifyVisits.set(run.id, { addNodeCount: 0, callCount: 0, confirmationPromptCount: 0, consecutiveFailedModify: 0 });

      // Resolve $job BEFORE the run.started broadcast so the event carries
      // the canonical channelId — downstream subscribers (chat broadcaster,
      // canvas WS) scope by channel and need it on the very first event.
      // Resolver failure is non-fatal: log and proceed with channelId='' so
      // a transient lookup error doesn't kill the whole run; subscribers
      // that filter by channel will simply not see this run, which matches
      // the headless-cron/webhook fallback semantics.
      if (this.jobContextResolver) {
        try {
          const jobCtx = await this.jobContextResolver.resolve(args.jobId);
          if (jobCtx) ctx.$job = jobCtx;
        } catch (err) {
          console.warn(`[workflow] jobContextResolver failed for job ${args.jobId}:`, err);
        }
      }
      runChannelId =
        (ctx.$job as { channelId?: string } | undefined)?.channelId ?? '';

      // Resolve project Secret Variables once per run. Values are registered
      // with the redactor (scrubbed from all events) and handed to executors via
      // the transient ExecutionContext.secrets map only. They are deliberately
      // NOT written into `ctx` — `ctx` is persisted to SQLite (run-step input,
      // checkpoints), and secrets must never be cached in run state. Executors
      // expose `{{secret.NAME}}` by merging `secret: exec.secrets` into their
      // own local template context at resolve time.
      const projectPath = (ctx.$job as { projectPath?: string } | undefined)?.projectPath;
      // FAIL CLOSED for untrusted (widget-origin) runs: never load the project's
      // Secret Variables into an untrusted run's executor context. Otherwise a
      // Terminal node (default `data.secrets` = expose-all) would `export` every
      // secret into the confined PTY — readable via `printenv` since bwrap masks
      // the filesystem, not env — and an HTTP node could POST `{{secret.NAME}}`
      // to an attacker endpoint. Explicit scoped grants to untrusted agents are
      // intentionally NOT supported (would be a future opt-in).
      const untrusted = (ctx.$job as { untrusted?: boolean } | undefined)?.untrusted === true;
      const secrets = this.projectSecrets
        ? resolveSecretsForRun(projectPath, this.projectSecrets, { untrusted })
        : {};
      for (const [name, value] of Object.entries(secrets)) {
        redactor.register(value, `[REDACTED:${name}]`);
      }

      // Pre-flight validation of the persisted job-workflow definition.
      //
      // Save-path callers (`saveJobWorkflow`, `WorkflowPatchService`,
      // `modify_workflow`'s dry-run) all run `workflowSvc.validate` and so
      // cannot persist a structurally-broken graph. But rows written before
      // a validator rule was introduced — or external writes that bypass the
      // save path entirely — can still reach this point. Validating once at
      // run start short-circuits the cursor walk before any executor produces
      // real side effects (terminal commands, HTTP requests). Without this, an already-persisted inescapable cycle would
      // execute up to CAPS.MAX_VISITS_PER_NODE times per node before the run
      // failed via the visit cap — exactly the side-effect blast the
      // SCC-escape rule exists to prevent.
      //
      // Finalize as 'failed' instead of throwing so the run record (already
      // created in 'queued', transitioned to 'running' above) lands in a
      // canonical terminal state and emits a `workflow.run.finished` event
      // for subscribers. `run.started` is intentionally NOT emitted: the run
      // never produced step output, so subscribers should see only the
      // finished event with the validation error attached.
      const startDef = this.workflowSvc.getJobWorkflow(args.jobId)?.definition;
      try {
        if (!startDef) {
          // Job workflow row vanished between enqueue and step start —
          // exceedingly rare (would require a concurrent delete), but a
          // missing fork should not silently no-op.
          throw new Error(`job workflow not found for job ${args.jobId}`);
        }
        this.workflowSvc.validate(startDef);
      } catch (err) {
        const msg = `workflow validation failed at run start: ${(err as Error).message}`;
        this.runSvc.finishRun(run.id, 'failed', { nodeId: 'engine', message: msg });
        this.emit({
          type: 'workflow.run.finished',
          runId: run.id, channelId: runChannelId, status: 'failed',
          error: { nodeId: 'engine', message: msg },
          totalMs: Date.now() - run.startedAt,
          occurredAt: Date.now(),
        }, args.jobId);
        return;
      }

      this.emit({
        type: 'workflow.run.started',
        runId: run.id,
        jobId: args.jobId,
        channelId: runChannelId,
        triggerNodeId: args.triggerNodeId,
        occurredAt: run.startedAt,
      }, args.jobId);

      let cursorId: string | null = args.triggerNodeId;
      while (cursorId) {
        if (ac.signal.aborted) {
          this.runSvc.finishRun(run.id, 'cancelled');
          this.emit({
            type: 'workflow.run.finished',
            runId: run.id, channelId: runChannelId, status: 'cancelled',
            totalMs: Date.now() - run.startedAt,
            occurredAt: Date.now(),
          }, args.jobId);
          return;
        }

        // Re-read live definition each step for live-edit semantics.
        const def = this.workflowSvc.getJobWorkflow(args.jobId)!.definition;
        const node = def.nodes.find(n => n.id === cursorId);
        if (!node) break; // user deleted current cursor → finish cleanly

        // Visit tracking: increment per-node counter and abort if the cap is
        // exceeded. This bounds cycles — a node with a self-edge (or any loop)
        // can only be visited MAX_VISITS_PER_NODE times before the run fails
        // with a clear diagnostic rather than running until RUN_WALL_TIME_MS.
        const visits = ctx.$visits as Record<string, number>;
        visits[node.id] = (visits[node.id] ?? 0) + 1;
        if (visits[node.id] > CAPS.MAX_VISITS_PER_NODE) {
          this.runSvc.finishRun(run.id, 'failed', {
            nodeId: node.id,
            message: `node ${node.id} visited too many times (${visits[node.id]} > ${CAPS.MAX_VISITS_PER_NODE}); possible infinite loop`,
          });
          this.emit({
            type: 'workflow.run.finished',
            runId: run.id, channelId: runChannelId, status: 'failed',
            error: {
              nodeId: node.id,
              message: `node ${node.id} visited too many times (${visits[node.id]} > ${CAPS.MAX_VISITS_PER_NODE}); possible infinite loop`,
            },
            totalMs: Date.now() - run.startedAt,
            occurredAt: Date.now(),
          }, args.jobId);
          return;
        }

        // Emit `node.pending` immediately before the executor starts. By this
        // point the node is fully queued for execution — resource caps were
        // checked at enqueue time, the run is in 'running' state, and the
        // step record has not yet been opened. This is the canonical "queued,
        // not yet running" signal control-room UIs use to show the upcoming
        // step before its executor begins producing output.
        this.emit({
          type: 'workflow.node.pending',
          runId: run.id, nodeId: node.id, nodeType: node.type,
          occurredAt: Date.now(),
        }, args.jobId);

        const stepRecord = this.runSvc.startStep(run.id, {
          nodeId: node.id, nodeType: node.type,
          input: ctx,
        });

        // Emit step.input *before* step.started so subscribers (and the
        // run-events store) see the executor's input context as the first
        // signal that this step is about to run. Mirrors what runSvc.startStep
        // just persisted to workflow_run_steps.input — the same `ctx` shape —
        // so run_inspect_node can rely on the event stream alone for full
        // step-level debug visibility (M5+). Field name `inputRedacted`
        // documents the contract: the emitter is responsible for masking
        // secret-shaped keys before publication, never the consumer.
        //
        // Two masking layers:
        //   1. maskSecrets: key-pattern scrub (token/secret/password/apiKey)
        //   2. redactor.redactDeep: value-exact scrub of registered credential
        //      fields. The two layers compose: maskSecrets runs first (in-place
        //      substitution of key-matched fields), then redactor.redactDeep
        //      catches any value leaks that remain (e.g. a bearer token embedded
        //      in a URL string that wouldn't match by key name alone).
        emitRedacted({
          type: 'workflow.step.input',
          runId: run.id, nodeId: node.id,
          inputRedacted: maskSecrets(ctx),
          occurredAt: Date.now(),
        });

        this.emit({
          type: 'workflow.step.started',
          runId: run.id, nodeId: node.id, nodeType: node.type,
          occurredAt: Date.now(),
        }, args.jobId);

        // Read channelId off the resolved $job so executors can scope
        // side effects (terminal tabs, file sandbox) to the
        // chat surface. Undefined when the run has no associated job
        // record / channel — executors fall back to agentId in that case.
        const channelId = (ctx.$job as { channelId?: string } | undefined)?.channelId;

        const execCtx: ExecutionContext = {
          runId: run.id, jobId: args.jobId, agentId: args.agentId,
          channelId,
          authToken: args.authToken,
          ctx, signal: ac.signal,
          engine: this,
          // Per-run Redactor: executors that surface project Secret Variables
          // register their raw values here; the emit* callbacks below route
          // through emitRedacted so those values are scrubbed before reaching the bus.
          redactor,
          secrets,
          memory: this.agentMemory,
          // Credential-bearing event types: routed through emitRedacted.
          emit: chunk => emitRedacted({
            type: 'workflow.step.output',
            runId: run.id, nodeId: node.id, chunk,
            occurredAt: Date.now(),
          }),
          emitToolEvent: ev => emitRedacted({
            type: 'workflow.step.tool',
            runId: run.id, nodeId: node.id,
            phase: ev.phase, toolName: ev.toolName,
            toolUseId: ev.toolUseId, payload: ev.payload,
            occurredAt: Date.now(),
          }),
          // emitEvent is the generic escape hatch used by executors that need to
          // surface variant-specific events (e.g. workflow.executor.stderr,
          // workflow.agent.thought). Route through emitRedacted so any
          // credential value that leaked into a thought/stderr is scrubbed.
          emitEvent: ev => emitRedacted(ev),
          getOutgoingEdges: (nodeId: string) => def.edges.filter(e => e.source === nodeId),
        };

        try {
          const out = await this.registry.get(node.type).execute(node, execCtx);
          // Agent may have mutated the live job-fork def via modify_workflow during
          // execution. Re-read so pickNext + edge.traversed reflect the post-apply
          // graph (e.g. a new edge added by the agent IS a valid traversal target).
          const postDef = this.workflowSvc.getJobWorkflow(args.jobId)!.definition;
          // Redact the output before storing it in ctx so that downstream
          // template interpolation ({{nodeId.field}}) never surfaces raw
          // credential values into subsequent nodes' inputs or events.
          const redactedOut = redactor.redactDeep(out);
          ctx[node.id] = redactedOut;
          this.runSvc.finishStep(stepRecord.id, { output: redactedOut });
          this.runSvc.updateCtx(run.id, ctx);
          const finishedStep = this.runSvc.getStep(stepRecord.id)!;
          // workflow.step.finished carries output — route through emitRedacted.
          emitRedacted({
            type: 'workflow.step.finished',
            runId: run.id, nodeId: node.id,
            output: redactedOut, durationMs: finishedStep.durationMs ?? 0,
            occurredAt: Date.now(),
          });

          // Durable progress checkpoint at the node boundary. Pure DB side
          // effect — emits no event (the exact-event-sequence test relies on
          // this). A checkpoint is advisory state for the startup
          // orphan-sweep (D3); a write failure here must never fail the run,
          // so it's logged and swallowed.
          try {
            this.runSvc.writeCheckpoint(run.id, args.jobId, node.id, ctx);
          } catch (err) {
            console.warn(
              `[workflow] writeCheckpoint failed for run ${run.id} at node ${node.id}:`,
              err,
            );
          }

          // Determine which outgoing edge to traverse and advance the cursor.
          // pickNext is called BEFORE emitting edge.traversed so the event log
          // reflects the actual traversal decision — for multi-edge non-router
          // nodes this requires the async LLM pick to complete first. The
          // chosen edge id is threaded back up so edge.traversed carries the
          // right edgeId without duplicating the routing logic here.
          const { nextId, chosenEdgeId, routing } = await this.pickNext(
            postDef, node.id, ctx[node.id], ctx, ac.signal,
            args.jobId, run.id,
          );
          // Emit edge.traversed only for the edge that was actually taken. For
          // router nodes this is the edge the executor declared; for single-edge
          // non-routers it is the only outgoing edge; for multi-edge non-routers
          // it is the edge chosen by EdgePicker. Unchosen edges are never
          // emitted — keeping the event log a faithful trace of traversal. The
          // `routing` rationale rides along so the chat broadcaster can render an
          // explicit "moving to <node> — <why>" line.
          if (chosenEdgeId) {
            const takenEdge = postDef.edges.find(e => e.id === chosenEdgeId);
            if (takenEdge) {
              this.emit({
                type: 'workflow.edge.traversed',
                runId: run.id,
                edgeId: takenEdge.id,
                fromNodeId: takenEdge.source,
                toNodeId: takenEdge.target,
                ...(routing ? { routing } : {}),
                occurredAt: Date.now(),
              }, args.jobId);
            }
          }
          cursorId = nextId;
        } catch (err) {
          const rawMsg = (err as Error).message;
          const msg = redactor.redact(rawMsg);
          this.runSvc.finishStep(stepRecord.id, { error: msg });
          // workflow.step.failed carries the error message — redact in case a
          // credential value leaked into the exception message (e.g. a failed
          // HTTP request that echoes back the Authorization header).
          this.emit({
            type: 'workflow.step.failed',
            runId: run.id, nodeId: node.id, error: msg,
            occurredAt: Date.now(),
          }, args.jobId);

          // Self-repair: bounded reflexion before giving up. Gated by the same
          // flag as modify_workflow (repair leans on it) and by per-run/per-node
          // budgets. Headless-safe: the repair turn has no ask_user.
          const allowRepair =
            !!this.repairRunner &&
            this.getJobDefinition(args.jobId)?.flags?.allowAgentModification !== false;
          if (allowRepair) {
            const runCount = this.repairAttempts.get(run.id) ?? 0;
            const nodeMap = this.repairNodeAttempts.get(run.id) ?? new Map<string, number>();
            const nodeCount = nodeMap.get(node.id) ?? 0;
            if (runCount < CAPS.MAX_REPAIR_ATTEMPTS_PER_RUN && nodeCount < CAPS.MAX_REPAIR_ATTEMPTS_PER_NODE) {
              this.repairAttempts.set(run.id, runCount + 1);
              nodeMap.set(node.id, nodeCount + 1);
              this.repairNodeAttempts.set(run.id, nodeMap);
              emitRedacted({
                type: 'workflow.step.output', runId: run.id, nodeId: node.id,
                chunk: `\n[self-repair] attempt ${runCount + 1}/${CAPS.MAX_REPAIR_ATTEMPTS_PER_RUN} on node ${node.id}…\n`,
                occurredAt: Date.now(),
              });
              const decision = await this.repairRunner!.attempt({ node, error: msg, exec: execCtx });
              if (decision.action === 'retry') { cursorId = node.id; continue; }
              if (decision.action === 'reroute') {
                const target = (this.workflowSvc.getJobWorkflow(args.jobId)?.definition.nodes ?? [])
                  .find(n => n.id === decision.targetNodeId);
                if (target) { cursorId = decision.targetNodeId!; continue; }
                // invalid target → fall through to finalize with the diagnosis
              }
              // abort or invalid reroute target: finalize with the agent's diagnosis.
              const diag = `node ${node.id} failed: ${msg}. repair: ${decision.reason}`;
              this.runSvc.finishRun(run.id, 'failed', { nodeId: node.id, message: diag });
              this.emit({
                type: 'workflow.run.finished', runId: run.id, channelId: runChannelId,
                status: 'failed', error: { nodeId: node.id, message: diag },
                totalMs: Date.now() - run.startedAt, occurredAt: Date.now(),
              }, args.jobId);
              return;
            }
          }

          // No repair (disabled / budget exhausted): original immediate-fail path.
          this.runSvc.finishRun(run.id, 'failed', { nodeId: node.id, message: msg });
          this.emit({
            type: 'workflow.run.finished',
            runId: run.id, channelId: runChannelId, status: 'failed',
            error: { nodeId: node.id, message: msg },
            totalMs: Date.now() - run.startedAt,
            occurredAt: Date.now(),
          }, args.jobId);
          return;
        }
      }

      this.runSvc.finishRun(run.id, 'completed');
      this.emit({
        type: 'workflow.run.finished',
        runId: run.id, channelId: runChannelId, status: 'completed',
        totalMs: Date.now() - run.startedAt,
        occurredAt: Date.now(),
      }, args.jobId);
    } catch (err) {
      // Defensive: anything escaping the per-step try/catch (registry miss,
      // broadcast throw, …) — finalize the run as failed so it doesn't sit
      // in 'running' indefinitely and block the FIFO tail.
      const msg = (err as Error)?.message ?? String(err);
      this.runSvc.finishRun(run.id, 'failed', { nodeId: 'engine', message: msg });
      this.emit({
        type: 'workflow.run.finished',
        runId: run.id, channelId: runChannelId, status: 'failed',
        error: { nodeId: 'engine', message: msg },
        totalMs: Date.now() - run.startedAt,
        occurredAt: Date.now(),
      }, args.jobId);
    } finally {
      clearTimeout(wallTimer);
      this.activeRunAborts.delete(args.jobId);
      this.modifyVisits.delete(run.id);
      this.badRouteRetries.delete(run.id);
      this.repairAttempts.delete(run.id);
      this.repairNodeAttempts.delete(run.id);
      // Sweep any pending-approval tokens that were issued but never consumed
      // during this run (e.g. run aborted before the second call arrived).
      // Prevents unbounded growth of the approval map across runs.
      for (const [token, entry] of this.pendingApprovals) {
        if (entry.runIdForCleanup === run.id) {
          this.pendingApprovals.delete(token);
        }
      }
    }
  }

  /**
   * Determine the next cursor node after `fromId` completes, returning both
   * the target node id and the id of the edge that was taken (for
   * edge.traversed emission). Returns `{ nextId: null, chosenEdgeId: null }`
   * when the run should terminate (no outgoing edges).
   *
   * Routing rules (in priority order):
   *  1. Zero outgoing edges → terminate.
   *  2. Executor returned `takenEdgeId` → use it directly (any node type).
   *  3. One outgoing edge → take it unconditionally.
   *  4. Multi-edge → evaluate `edge.data.condition` expressions in order;
   *     first truthy condition wins.
   *  5. Fall back to the edge marked `isDefault` if no condition matched.
   *  6. No condition matched and no default → throw with a clear diagnostic.
   *
   * Rule 2 generalises the former router-only special case: any executor that
   * performs its own routing (routers via their built-in logic, agentic nodes
   * via the `route` tool) can return `{ takenEdgeId }` and the engine will
   * honour it without any condition evaluation.
   *
   * Condition expressions are filtrex strings evaluated against a flattened
   * version of `ctx` (see `flattenCtxForConditions`). `$trigger.priority`
   * becomes `trigger_priority`; plain node-output keys pass through unchanged.
   */
  private async pickNext(
    def: WorkflowDefinition,
    fromId: string,
    lastOutput: unknown,
    ctx: Record<string, unknown>,
    signal: AbortSignal,
    jobId: string,
    runId: string,
  ): Promise<{ nextId: string | null; chosenEdgeId: string | null; routing?: WorkflowEdgeRouting }> {
    const outgoing = def.edges.filter(e => e.source === fromId);
    if (outgoing.length === 0) return { nextId: null, chosenEdgeId: null };

    // Any executor that self-routes returns takenEdgeId in its output.
    // This covers routers (always) and agentic nodes (when the route tool fires).
    const out = lastOutput as { takenEdgeId?: string; routeReason?: string | null } | undefined;
    const takenId = out?.takenEdgeId;
    if (takenId) {
      const found = outgoing.find(e => e.id === takenId);
      if (found) {
        // Agentic / self-routed: carry the agent's rationale when present.
        const routeReason = typeof out?.routeReason === 'string' && out.routeReason.trim()
          ? out.routeReason
          : undefined;
        const routing: WorkflowEdgeRouting = routeReason
          ? { kind: 'agent', reason: routeReason }
          : { kind: 'agent' };
        return { nextId: found.target, chosenEdgeId: found.id, routing };
      }
      // Stale takenEdgeId recovery. After a `modify_workflow` mutation the
      // agent occasionally emits an edge id that was valid pre-mutation but
      // no longer exists on the post-mutation graph. Surface this to the
      // active loop ONCE per run as a `[BAD_ROUTE]` user-turn injection and
      // re-execute the SAME node so the agent can call `route()` (or another
      // `modify_workflow`) with a valid edge id. A second stale route in the
      // same run, or no active loop registered (headless cron/webhook runs
      // have no chat surface to surface the notice on), is a hard failure.
      const available = outgoing.map(e => e.id).join(', ') || '(none)';
      const flag = this.badRouteRetries.get(runId) ?? 0;
      const loop = this.activeLoops.get(jobId);
      if (loop && flag < 1) {
        this.badRouteRetries.set(runId, flag + 1);
        loop.append(
          `[BAD_ROUTE] takenEdgeId="${takenId}" is not an outgoing edge of node ${fromId}. ` +
          `Available outgoing edges: [${available}]. Re-emit a valid route (call route() with a valid edge id, ` +
          `or call modify_workflow if the graph needs to change).`,
        );
        return { nextId: fromId, chosenEdgeId: null };
      }
      throw new Error(
        `pickNext: takenEdgeId="${takenId}" is not in the outgoing edges of node "${fromId}". Available: [${available}]. ` +
        `Agent did not recover after one retry.`,
      );
    }

    if (outgoing.length === 1) {
      return { nextId: outgoing[0]!.target, chosenEdgeId: outgoing[0]!.id, routing: { kind: 'only-path' } };
    }

    // Multi-edge: evaluate conditions in edge order; first truthy wins.
    // ctx is flattened once so filtrex identifiers are valid ($-free).
    const flatCtx = flattenCtxForConditions(ctx);
    for (const edge of outgoing) {
      const expr = edge.data?.condition;
      if (!expr) continue;
      try {
        const compiled = compileCondition(expr);
        if (compiled(flatCtx)) {
          // Prefer the human edge description for display; always carry the
          // matched expression as the precise fallback.
          const label = edge.data?.description?.trim();
          const routing: WorkflowEdgeRouting = label
            ? { kind: 'condition', label, expression: expr }
            : { kind: 'condition', expression: expr };
          return { nextId: edge.target, chosenEdgeId: edge.id, routing };
        }
      } catch (err) {
        console.warn(`[engine] edge ${edge.id} condition failed at runtime; ignoring:`, err);
      }
    }

    // Fall back to the isDefault edge if one exists.
    const defaultEdge = outgoing.find(e => e.data?.isDefault === true);
    if (defaultEdge) return { nextId: defaultEdge.target, chosenEdgeId: defaultEdge.id, routing: { kind: 'default' } };

    throw new Error(
      `pickNext: node "${fromId}" has ${outgoing.length} outgoing edges and no condition matched ` +
      `and no isDefault edge is set. Edge ids: ${outgoing.map(e => e.id).join(', ')}`,
    );
  }
}
