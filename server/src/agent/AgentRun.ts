/**
 * AgentRun — single entry point for every agent run in RunHQ.
 *
 * Chat-with-agent, workflow tool-node agentic mode, scheduled runs, and
 * webhook runs all flow through `AgentRun.start()`. Surfaces differ only in:
 *
 *   1. The prompt layers composed in.
 *   2. The tool policy applied to the universal registry.
 *   3. The subscribers attached to the unified event stream.
 *
 * The underlying loop is always `ToolAgentLoop` (constructed via
 * `agentLoopFactory.createAgentLoop`). This module's job is to (a) compose
 * the prompt + tool list before construction, (b) translate the loop's
 * domain-specific events into the unified `AgentRunEvents` taxonomy, and
 * (c) provide a stable, testable handle for surfaces to drive the run.
 */

import type { ToolResult } from '@runhq/server-runtime';
import {
  buildAgentTools,
  composeAgentSystemPrompt,
  createAgentLoop,
  type AgentLoopFactoryDeps,
} from '../services/agentLoopFactory.js';
import type { ActiveLoopHandle } from '../workflow/engine.js';
import { EventTranslator } from './eventTranslator.js';
import {
  appendAgentRunLayers,
  defaultCapabilities,
  defaultClarificationPolicy,
  defaultGraphEvolutionPolicy,
  defaultGroundingPolicy,
  defaultReflectionPolicy,
  defaultWorkflowNodeRoutePolicy,
} from './promptLayers.js';
import { applyToolPolicy } from './toolPolicy.js';
import { buildRouteTool, type RouteCell } from './routeTool.js';
import { buildCapabilityGapTool } from './capabilityGapTool.js';
import type {
  AdditionalTool,
  AgentRunEvents,
  AgentRunHandle,
  AgentRunResult,
  AgentRunStartOptions,
} from './types.js';

/**
 * AgentRun.start — kick off a run on the unified loop.
 *
 * The host supplies a pre-composed `userMessage` (the trigger payload turned
 * into a string — different surfaces interpret triggers differently, so this
 * module deliberately doesn't reinvent that logic). The returned handle's
 * `result` promise resolves when the loop ends; subscribers listen via
 * `handle.on(event, handler)`.
 */
export async function startAgentRun(
  opts: AgentRunStartOptions & { userMessage: string },
  deps: AgentLoopFactoryDeps,
): Promise<AgentRunHandle> {
  // ---- Prompt composition: base layers + AgentRun layers ----
  // Auto-include ask_user in workflow-node tool policies that don't already
  // list it. Clarification is a universal primitive — the agent must always
  // be able to ask. Callers can opt out by passing an explicit toolPolicy
  // that omits ask_user.
  const toolPolicy = ((): typeof opts.toolPolicy => {
    if (opts.surface !== 'workflow-node') return opts.toolPolicy;
    const base = opts.toolPolicy ?? {};
    if (!base.include) return base;
    if (base.include.includes('ask_user')) return base;
    return { ...base, include: [...base.include, 'ask_user'] };
  })();

  // Auto-inject default prompt layers for workflow-node surfaces when the
  // caller did not supply them. Callers can opt out by passing an explicit
  // empty string (which appendAgentRunLayers drops) or by supplying their
  // own body to override the default.
  //
  // Table-driven so inter-policy gating (graphEvolutionPolicy → only when
  // modify_workflow is in the tool policy) is declarative rather than
  // buried in a chain of inline `if` checks. Adding a new policy = add
  // an entry to the table.
  const promptLayers = ((): typeof opts.promptLayers => {
    if (opts.surface !== 'workflow-node' && opts.surface !== 'template-editor') return opts.promptLayers;
    const base = opts.promptLayers ?? {};
    const out: NonNullable<typeof opts.promptLayers> = { ...base };
    const ctx = { toolPolicy, outgoingEdges: opts.outgoingEdges ?? [] };
    // For template-editor, only graphEvolutionPolicy is applicable — the
    // route policy, clarification policy, grounding policy, and capabilities
    // layers are workflow-node specific (they reference outgoing edges and
    // workflow topology concepts not relevant to template editing).
    const layersToConsider = opts.surface === 'template-editor'
      ? WORKFLOW_NODE_DEFAULT_LAYERS.filter(d => d.key === 'graphEvolutionPolicy')
      : WORKFLOW_NODE_DEFAULT_LAYERS;
    for (const def of layersToConsider) {
      if (out[def.key] !== undefined) continue;        // caller provided a value
      if (def.gate && !def.gate(ctx)) continue;        // gated and not eligible
      out[def.key] = def.factory(ctx) as never;
    }
    return out;
  })();

  const baseSystemPrompt = await composeAgentSystemPrompt(deps, opts.agent, {
    ...(opts.agentEntityId !== undefined ? { agentEntityId: opts.agentEntityId } : {}),
    ...(opts.jobId !== undefined ? { jobId: opts.jobId } : {}),
    ...(promptLayers?.stepInstructions !== undefined ? { stepInstructions: promptLayers.stepInstructions } : {}),
    ...(promptLayers?.mainObjective !== undefined ? { mainObjective: promptLayers.mainObjective } : {}),
    ...(promptLayers?.workflowTopology !== undefined ? { workflowTopology: promptLayers.workflowTopology } : {}),
  });
  const systemPrompt = appendAgentRunLayers(baseSystemPrompt, promptLayers);

  // ---- Tools: build universal list, then apply name-based policy ----
  // Pass jobId so buildAgentTools can FAIL CLOSED on MCP for untrusted jobs
  // (this AgentRun surface otherwise loads MCP unguarded — a confinement bypass).
  const allTools = await buildAgentTools(deps, opts.agent, undefined, opts.jobId);
  const tools = applyToolPolicy(allTools, toolPolicy);

  // ---- Additional surface-scoped tools ----
  // Workflow-node surface auto-injects a dynamic `route(edgeId)` tool whose
  // enum is the node's outgoing edges. A successful route() call records the
  // decision on `routeCell` AND aborts the loop via the `stopAfterRoute`
  // indirection: the route handler is built before createAgentLoop runs
  // (closures must exist before construction), so we capture a placeholder
  // and rebind it to abortController.abort() after the loop is constructed.
  const additionalTools: AdditionalTool[] = [...(opts.additionalTools ?? [])];
  const routeCell: RouteCell = { decision: null };
  const stopAfterRoute: { stop: () => void } = { stop: () => {} };
  if (opts.surface === 'workflow-node' && opts.outgoingEdges && opts.outgoingEdges.length > 0) {
    additionalTools.push(buildRouteTool(opts.outgoingEdges, routeCell, () => stopAfterRoute.stop()));
  }

  // Auto-inject report_capability_gap for workflow-node surfaces. The tool
  // lets the agent surface a missing capability BEFORE attempting
  // workarounds — paired with defaultCapabilities + defaultGroundingPolicy
  // prompt layers, this is the structural fix for "agent fabricates output
  // because it doesn't have the right tool."
  if (opts.surface === 'workflow-node' && opts.hooks?.chatPoster && opts.jobId) {
    additionalTools.push(buildCapabilityGapTool({
      chatPoster: opts.hooks.chatPoster,
      jobId: opts.jobId,
      agentId: opts.agent.id,
    }));
  }
  const additionalToolHandlers = new Map<string, (input: Record<string, unknown>) => Promise<ToolResult>>(
    additionalTools.map(t => [t.definition.name, t.handle]),
  );
  const additionalToolDefs = additionalTools.map(t => t.definition);

  // ---- Construct the underlying loop ----
  // Declare activeHandle ahead of createAgentLoop so the awaiterResolver
  // closure can capture it. The closure is only called when modify_workflow
  // dispatches (i.e. after loop.start()), by which point activeHandle has
  // been assigned below.
  let activeHandle: ActiveLoopHandle | null = null;

  const { loop, abortController } = await createAgentLoop(deps, {
    agent: opts.agent,
    ...(opts.jobId !== undefined ? { jobId: opts.jobId } : {}),
    ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
    ...(opts.taskLabel !== undefined ? { taskLabel: opts.taskLabel } : {}),
    ...(opts.channelId !== undefined ? { channelId: opts.channelId } : {}),
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
    ...(opts.caps?.maxTurns !== undefined ? { maxActions: opts.caps.maxTurns } : {}),
    ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
    ...(opts.currentNodeId !== undefined ? { currentNodeId: opts.currentNodeId } : {}),
    ...(opts.engine !== undefined ? { engine: opts.engine } : {}),
    ...(opts.approvalStore !== undefined ? { approvalStore: opts.approvalStore } : {}),
    ...(opts.hooks?.chatPoster !== undefined ? { chatPoster: opts.hooks.chatPoster } : {}),
    externalAbortSignal: opts.signal,
    precomposedSystemPrompt: systemPrompt,
    precomposedTools: tools,
    ...(additionalToolDefs.length > 0 ? { additionalTools: additionalToolDefs } : {}),
    ...(additionalToolHandlers.size > 0 ? { additionalToolHandlers } : {}),
    ...(opts.target !== undefined ? { target: opts.target } : {}),
    ...(opts.target?.kind === 'template' && opts.channelId ? { editorChannelId: opts.channelId } : {}),
    ...(opts.listSecretNames !== undefined ? { listSecretNames: opts.listSecretNames } : {}),
    awaiterResolver: () => activeHandle,
  });

  // Rebind the route-tool stop hook now that abortController exists. Calls
  // before this point are impossible because the tool can only fire after
  // loop.start() runs.
  stopAfterRoute.stop = (): void => abortController.abort();

  // ---- Event translation ----
  const translator = new EventTranslator(loop);

  // ---- Chat surface wiring ----
  // When a chatPoster is wired, AgentRun mirrors the run into the job's
  // backing chat channel so the user sees what's happening in real time —
  // assistant text per turn, thinking preambles as italic supporting
  // context, tool failures as one-liner notices, and terminal failures
  // as the loop's last word. This replaces the post-at-exit-only
  // semantics of the previous stateAgentLoop: the chat channel now sees
  // a step-by-step run, not a single polished completion message.
  //
  // Each `post` call is guarded — a chat-delivery failure must never
  // abort the workflow run.
  const chatPoster = opts.hooks?.chatPoster;
  let chatPostedIncrementally = false;
  const targetIsTemplate = opts.target?.kind === 'template';
  if (chatPoster && (opts.jobId || (targetIsTemplate && opts.channelId))) {
    const agentIdForPoster = opts.agent.id;
    const safePost = (message: string): void => {
      try {
        if (targetIsTemplate && opts.channelId) {
          chatPoster.postToChannel({ channelId: opts.channelId, message });
        } else if (opts.jobId) {
          chatPoster.post({ jobId: opts.jobId, agentId: agentIdForPoster, message });
        }
        chatPostedIncrementally = true;
      } catch (err) {
        console.warn('[AgentRun] chatPoster post failed:', err);
      }
    };

    // Per-turn assistant text — streams the response into chat as it
    // becomes available, rather than waiting for the loop to exit.
    translator.emitter.on('text.delta', (e) => {
      if (e.chunk.trim()) safePost(e.chunk);
    });

    // Thinking preambles between tool calls — rendered as italic so the
    // user can tell "I'm about to do X" reasoning apart from direct
    // status / final responses.
    translator.emitter.on('thinking.delta', (e) => {
      const trimmed = e.chunk.trim();
      if (trimmed) safePost(asItalic(trimmed));
    });

    // Tool failures — short one-liner so the user can see what broke
    // without scrolling through a stack trace. Full payloads stay in
    // the run drawer / event log.
    translator.emitter.on('tool.end', (e) => {
      if (e.ok) return;
      safePost(`_❌ \`${e.name}\` failed: ${truncate(e.error.message, 240)}_`);
    });

    // Terminal failures — always surface, so the chat surface never
    // ends silently. Pairs the loop's final word with what the user
    // saw streamed mid-run.
    translator.emitter.on('terminal.failure', (f) => {
      safePost(`_⛔ Run terminated: ${truncate(f.message, 360)}_`);
    });

    // Bridge translator events to the global agent:* event bus so the
    // CLIENT's agentStore listeners surface design-loop activity in the
    // chat panel — same UX the regular workspace agent gets from
    // ToolLoopRunner. Without this bridge the chat goes silent between
    // the user's prompt and the final assistant bubble.
    //
    // The bus key is the channel the chat panel subscribes to: for a job,
    // job.channelId (== ChannelAwareChatPoster.post's resolved target);
    // for a template, opts.channelId. Falls back to opts.agent.id if
    // neither resolves so we never emit on `null`.
    const broadcastAgentId =
      (opts.jobId ? deps.jobService?.get(opts.jobId)?.channelId : opts.channelId) ??
      opts.agent.id;

    // Emit `running` up front. EventTranslator initialises its `state` as
    // 'running' so the loop's `state:running` is a no-op transition and
    // `state.changed` never fires — bridging that event alone would leave
    // the "Agent is thinking…" badge dark. Push the transition directly.
    deps.eventBus.emit('agent:state-change', broadcastAgentId, 'running');

    translator.emitter.on('tool.start', (e) => {
      deps.eventBus.emit('agent:tool-start', broadcastAgentId, {
        name: e.name,
        input: e.input as Record<string, unknown>,
      });
    });
    translator.emitter.on('tool.end', (e) => {
      deps.eventBus.emit(
        'agent:tool-end',
        broadcastAgentId,
        { name: e.name },
        { success: e.ok, output: e.ok ? undefined : e.error.message },
      );
    });

    // Per-turn assistant text: bridge ONLY to `agent:chunk` (the
    // "Agent is thinking…" indicator — purely a badge, does NOT render a
    // bubble). The bubble itself is delivered by the `safePost` listener
    // above (chatPoster → ChannelService.deliver → `agent:message` /
    // `chat:message`, the authoritative persisted bubble that survives
    // refresh). Previously we ALSO emitted `agent:response` here, mirroring
    // ToolLoopRunner; but ToolLoopRunner does NOT use chatPoster — for
    // workspace agents `agent:response` IS the only bubble event, and
    // `addMessage` writes to DB without a broadcast. AgentRun, in contrast,
    // already broadcasts the bubble through chatPoster, so emitting
    // `agent:response` here made `useAgentStore.onMessage` AND
    // `useAgentStore.onResponse` both append the same text, rendering it
    // twice in the chat panel (refresh fixed it because only the persisted
    // copy survives). Drop the redundant emit — see streaming-events test
    // 'no double bubbles' for the regression guard.
    translator.emitter.on('text.delta', (e) => {
      const text = e.chunk;
      if (!text) return;
      deps.eventBus.emit('agent:chunk', broadcastAgentId, text);
    });

    // Thinking preambles: the chatPoster `safePost` listener above already
    // posts the thinking text wrapped in `_..._` (italic markdown) via
    // chatPoster → `agent:message`, which the client renders as an italic
    // bubble. Emitting a SECOND `agent:thinking` event made the client's
    // `onThinking` handler also append a separate (different-styled) bubble
    // for the same content. Drop the redundant emit for the same reason
    // `agent:response` was dropped above. The italic-marked `agent:message`
    // is sufficient for users to recognise the thinking preamble.

    translator.emitter.on('terminal.failure', (f) => {
      deps.eventBus.emit('agent:state-change', broadcastAgentId, 'error', {
        error: f.message,
      });
    });

    // Wind the "working" badge back down once the run completes
    // naturally. EventTranslator only emits `run.complete` on graceful
    // exit; failures route through `terminal.failure` above.
    translator.emitter.on('run.complete', () => {
      deps.eventBus.emit('agent:state-change', broadcastAgentId, 'complete', { summary: '' });
    });
  }

  // ---- Active-loop handle: enables queueUserMessage + awaitNextUserMessage ----
  // Mirrors the pending-resolver pattern from agentRunnerAdapter so tools
  // running inside this loop (ask_user, modify_workflow destructive-op
  // confirmation) can block on user input.
  //
  // No timer. A question to the user blocks until the user actually answers,
  // or until the run is aborted (user stops the agent, engine kills it for
  // wall-time, etc.). Silently giving up after N minutes lets the agent
  // proceed without user input — exactly the bug this contract prevents.
  let pendingUserResolve: ((s: string) => void) | null = null;
  const clearPending = (): void => {
    pendingUserResolve = null;
  };

  // Most recently injected structured reflection message (one prefixed with
  // [BAD_ROUTE], [STALL], or [REFLECTION:*]). Captured in append() so the
  // engine / executors can surface it via ctx.$injectedUserMessage without
  // consuming it. Plain user messages do NOT overwrite this — the
  // reflection stays visible across unrelated chat turns until the engine
  // clears the loop.
  let lastReflection: string | null = null;

  activeHandle = {
    append: (msg: string): void => {
      if (/^\[(BAD_ROUTE|STALL|REFLECTION)\]/.test(msg)) {
        lastReflection = msg;
      }
      if (pendingUserResolve) {
        const r = pendingUserResolve;
        clearPending();
        r(msg);
      }
      loop.queueUserMessage(msg);
      translator.notifyClarificationReceived(msg);
    },
    peekQueuedReflection: (): string | null => lastReflection,
    awaitNextUserMessage: (_jobId: string): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        if (opts.signal.aborted) {
          reject(new Error('awaitNextUserMessage: aborted'));
          return;
        }
        if (pendingUserResolve !== null) {
          reject(new Error('awaitNextUserMessage: another await already pending'));
          return;
        }
        pendingUserResolve = resolve;
        opts.signal.addEventListener('abort', () => {
          if (pendingUserResolve === resolve) {
            clearPending();
            reject(new Error('awaitNextUserMessage: aborted'));
          }
        }, { once: true });
      }),
  };

  if (opts.hooks?.activeLoopRegistrar) {
    opts.hooks.activeLoopRegistrar.register(activeHandle);
  } else if (opts.engine && opts.jobId) {
    opts.engine.registerActiveLoop(opts.jobId, activeHandle);
  }

  // ---- Run the loop ----
  const runPromise = (async (): Promise<AgentRunResult> => {
    try {
      // Thread prior conversation history into the loop so chat-driven
      // surfaces (template editor, chat-to-idle, job design) survive an
      // `end_turn` between turns. Without this, the agent answers
      // introspective questions ("do you remember the old messages?") as if
      // the conversation started one message ago — because for the model, it
      // did. `loop.start` re-appends `opts.userMessage` after restoring the
      // history (see ToolAgentLoop.ts).
      const seededHistory = opts.existingMessages && opts.existingMessages.length > 0
        ? [...opts.existingMessages]
        : undefined;
      await loop.start(opts.userMessage, seededHistory);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        // Expected when opts.signal fires.
      } else {
        throw err;
      }
    } finally {
      abortController.abort();
      clearPending();
      if (opts.hooks?.activeLoopRegistrar) {
        opts.hooks.activeLoopRegistrar.deregister();
      } else if (opts.engine && opts.jobId) {
        opts.engine.deregisterActiveLoop(opts.jobId);
      }
    }
    return buildResult(translator, routeCell, opts, chatPostedIncrementally);
  })();

  // ---- Handle ----
  return {
    result: runPromise,
    queueUserMessage: (msg: string): void => {
      if (pendingUserResolve) {
        const r = pendingUserResolve;
        clearPending();
        r(msg);
      }
      loop.queueUserMessage(msg);
      translator.notifyClarificationReceived(msg);
    },
    abort: (): void => abortController.abort(),
    on: <E extends keyof AgentRunEvents>(event: E, handler: AgentRunEvents[E]): (() => void) => {
      translator.emitter.on(event, handler);
      return () => translator.emitter.off(event, handler);
    },
  };
}

/**
 * Render a default `capabilities` prompt-layer body from the active tool
 * policy. Lists what the agent CAN call in this run and surfaces a curated
 * list of commonly-expected tools it CANNOT — so the agent detects gaps
 * before fabricating a workaround.
 *
 * The "commonly-expected NOT-available" set is intentional, not
 * exhaustive: these are the tools an LLM trained on general-purpose
 * agent corpora most often assumes exist (web fetch / search, OS shell,
 * file system, browser). When a workflow-node surface's tool policy
 * doesn't include them, naming them explicitly prompts the agent to
 * surface the gap via `ask_user` or `report_capability_gap` rather than
 * pretending it has access.
 */
/**
 * Workflow-node default prompt-layer table. Each entry describes how to
 * auto-inject a layer when the caller didn't supply one. Optional `gate`
 * predicate lets a layer opt out based on tool-policy state (graph-evolution
 * policy is only relevant when modify_workflow is actually exposed).
 *
 * Order in this table matches the desired evaluation order. Each layer is
 * independent — the `out` object is built up by simple assignment, no
 * inter-layer dependencies beyond the `gate` predicate.
 */
interface DefaultLayerContext {
  toolPolicy: import('./types.js').ToolPolicy | undefined;
  outgoingEdges: readonly import('@runhq/server-protocol').WorkflowEdge[];
}

interface DefaultLayerSpec {
  key: keyof import('./types.js').PromptLayers;
  factory: (ctx: DefaultLayerContext) => string;
  /** When provided, the layer is only injected when this returns true. */
  gate?: (ctx: DefaultLayerContext) => boolean;
}

function isToolAvailable(toolPolicy: import('./types.js').ToolPolicy | undefined, name: string): boolean {
  const included = !toolPolicy?.include || toolPolicy.include.includes(name);
  const excluded = toolPolicy?.exclude?.includes(name) ?? false;
  return included && !excluded;
}

const WORKFLOW_NODE_DEFAULT_LAYERS: ReadonlyArray<DefaultLayerSpec> = [
  { key: 'routePolicy',          factory: ctx => defaultWorkflowNodeRoutePolicy(ctx.outgoingEdges) },
  { key: 'clarificationPolicy',  factory: () => defaultClarificationPolicy() },
  { key: 'groundingPolicy',      factory: () => defaultGroundingPolicy() },
  { key: 'capabilities',         factory: ctx => renderDefaultCapabilities(ctx.toolPolicy) },
  // Only inject when modify_workflow is actually exposed. With it absent,
  // the capabilities block already tells the agent the tool is unavailable;
  // adding a policy that references a missing tool just creates noise.
  { key: 'graphEvolutionPolicy', factory: () => defaultGraphEvolutionPolicy(),
    gate: ctx => isToolAvailable(ctx.toolPolicy, 'modify_workflow') },
  // Reflection guidance is only actionable when the agent can change the
  // graph / route in response to a [REFLECTION:*] signal — same gate as
  // graphEvolutionPolicy (modify_workflow present).
  { key: 'reflectionPolicy',     factory: () => defaultReflectionPolicy(),
    gate: ctx => isToolAvailable(ctx.toolPolicy, 'modify_workflow') },
];

function renderDefaultCapabilities(toolPolicy: import('./types.js').ToolPolicy | undefined): string {
  const available = (toolPolicy?.include ?? []).filter(name => !(toolPolicy?.exclude ?? []).includes(name));
  const COMMONLY_EXPECTED = [
    'WebSearch', 'WebFetch', 'http_request',
    'terminal_run', 'file_read', 'file_write',
    'browser_visit',
  ];
  const notAvailable = COMMONLY_EXPECTED.filter(name => !available.includes(name));
  return defaultCapabilities({ available, notAvailable });
}

export function buildResult(
  translator: EventTranslator,
  routeCell: RouteCell,
  opts: AgentRunStartOptions,
  chatPostedIncrementally: boolean,
): AgentRunResult {
  const s = translator.stats;
  const result: AgentRunResult = {
    finalText: s.lastAssistantText,
    lastVisibleText: s.lastVisibleText,
    tokensConsumed: s.inputTokens + s.outputTokens,
    toolCallCount: s.toolCallCount,
    failureCount: s.failureCount,
    chatPostedIncrementally,
  };
  if (s.terminalFailure) result.terminalFailure = s.terminalFailure;

  // Workflow-node surfaces resolve a takenEdgeId on every run:
  //   - route() succeeded → its captured edgeId
  //   - loop hit turn cap or terminated without route() → fall back to
  //     isDefault edge, then first-by-id, then null (terminal node)
  if (opts.surface === 'workflow-node') {
    if (routeCell.decision) {
      result.takenEdgeId = routeCell.decision.edgeId;
      // Thread the agent's rationale so the engine can explain the transition
      // in chat (why we advanced, not just which edge).
      if (routeCell.decision.reason) result.routeReason = routeCell.decision.reason;
    } else if (opts.outgoingEdges && opts.outgoingEdges.length > 0) {
      const fallback = resolveFallbackEdge(opts.outgoingEdges);
      result.takenEdgeId = fallback.edgeId;
      result.fallback = fallback.kind;
    } else {
      result.takenEdgeId = null;
      result.fallback = 'terminal-no-edges';
    }
  }
  return result;
}

function resolveFallbackEdge(outgoing: readonly { id: string; data?: { isDefault?: boolean } | undefined }[]): { edgeId: string; kind: 'isDefault' | 'first-edge' } {
  const defaultEdge = outgoing.find(e => e.data?.isDefault === true);
  if (defaultEdge) return { edgeId: defaultEdge.id, kind: 'isDefault' };
  const sorted = [...outgoing].sort((a, b) => a.id.localeCompare(b.id));
  return { edgeId: sorted[0]!.id, kind: 'first-edge' };
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + '…';
}

/**
 * Wrap text in markdown italic delimiters. Multi-paragraph text is wrapped
 * per-paragraph because CommonMark italic does not span blank lines — a
 * single `_…\n\n…_` wrap would render the underscores literally on the
 * second paragraph.
 */
function asItalic(text: string): string {
  return text
    .split(/\n{2,}/)
    .map(p => `_${p.trim()}_`)
    .join('\n\n');
}
