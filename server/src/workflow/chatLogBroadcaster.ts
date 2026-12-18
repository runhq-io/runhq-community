import type {
  WorkflowEvent,
  WorkflowDefinition,
  WorkflowNode,
  TriggerData,
} from '@runhq/server-protocol';
import type { ChannelService } from '../services/ChannelService.js';
import type { WorkflowRunService } from './runService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/**
 * A translated chat-event row, ready to be rendered by an i18n-aware
 * client. The server stores the i18n key + params blob in metadata; the
 * persisted `content` field is a fallback English string built by the
 * default formatter so non-React surfaces (logs, server-rendered email,
 * etc.) still get readable text.
 */
export interface TranslatedMessage {
  /** i18n key under chat.json `workflow_event.*`. */
  i18nKey: string;
  /**
   * Interpolation params for the template. Some values are nested
   * `{ key: 'workflow_event.trigger_kind.<kind>' }` so the client
   * resolves them recursively (lets us localize "Cron schedule" etc.).
   */
  params: Record<string, unknown>;
  /**
   * The node this event refers to (used by the chat UI for click-to-focus
   * to canvas, M2). `null` for run-level events.
   */
  nodeId: string | null;
}

const ERROR_TRUNC_MAX = 240;
const TOOL_INPUT_TRUNC_MAX = 400;
const THOUGHT_TRUNC_MAX = 600;
const STDERR_TRUNC_MAX = 400;

/**
 * Stringify a tool input payload for chat display. Keeps short strings inline,
 * pretty-prints small objects, falls back to JSON.stringify for the rest.
 * Returns empty string when the payload is undefined / empty — the caller
 * still emits the event so the user sees "tool: terminal_run" even without args.
 */
function stringifyToolInput(payload: unknown): string {
  if (payload === undefined || payload === null) return '';
  if (typeof payload === 'string') return payload;
  try {
    const s = JSON.stringify(payload);
    return s === '{}' ? '' : s;
  } catch {
    return '';
  }
}

/**
 * A graph is "trivial" when it has at most one executable (non-trigger) node:
 * trigger → single step. There is no routing to explain and no multi-step
 * story to tell, so the structural lifecycle scaffolding (run started/finished,
 * step started/finished, edge traversed) is pure noise — e.g. an agent whose
 * whole job is "launch Claude Code in a terminal" emits the same 7-line block
 * (▶ Run started / → started / ✓ finished / ➜ only path / ■ Run completed)
 * on every run, describing nothing the user cares about.
 *
 * For trivial graphs we suppress that scaffolding but KEEP the events that
 * carry real signal regardless of graph shape: agent thoughts, executor
 * stderr, tool calls, and any failure/cancellation. So a trivial successful
 * run goes quiet, while a trivial run that breaks still surfaces why.
 */
export function isTrivialGraph(snapshot: WorkflowDefinition): boolean {
  return snapshot.nodes.filter(n => n.type !== 'trigger').length <= 1;
}

/**
 * Per-event translation rule. See M3 plan section "Translation rule" for
 * the authoritative table. Most events suppress (return null); the ones
 * that post return an i18n key + interpolation params. This function is
 * pure so it can be unit-tested without DB or bus state.
 */
export function translateEvent(
  event: WorkflowEvent,
  snapshot: WorkflowDefinition,
): TranslatedMessage | null {
  // Structural lifecycle scaffolding is suppressed for trivial graphs — see
  // isTrivialGraph. Failures, stderr, thoughts, and tool calls fall through.
  const trivial = isTrivialGraph(snapshot);

  switch (event.type) {
    case 'workflow.run.started': {
      if (trivial) return null;
      const triggerNode = snapshot.nodes.find(n => n.id === event.triggerNodeId);
      const kind = triggerNode?.type === 'trigger'
        ? (triggerNode.data as TriggerData).kind
        : 'unknown';
      return {
        i18nKey: 'workflow_event.run_started',
        params: { triggerKindLabel: { key: `workflow_event.trigger_kind.${kind}` } },
        nodeId: event.triggerNodeId,
      };
    }

    case 'workflow.step.started':
      if (trivial) return null;
      return {
        i18nKey: 'workflow_event.step_started',
        params: { nodeLabel: nodeLabelOf(event.nodeId, snapshot) },
        nodeId: event.nodeId,
      };

    case 'workflow.step.tool': {
      if (event.phase !== 'start') return null;
      const input = truncate(stringifyToolInput(event.payload), TOOL_INPUT_TRUNC_MAX);
      if (input) {
        return {
          i18nKey: 'workflow_event.step_tool_with_input',
          params: { toolName: event.toolName, input },
          nodeId: event.nodeId,
        };
      }
      return {
        i18nKey: 'workflow_event.step_tool',
        params: { toolName: event.toolName },
        nodeId: event.nodeId,
      };
    }

    case 'workflow.step.finished':
      if (trivial) return null;
      return {
        i18nKey: 'workflow_event.step_finished',
        params: {
          nodeLabel: nodeLabelOf(event.nodeId, snapshot),
          durationMs: event.durationMs,
        },
        nodeId: event.nodeId,
      };

    case 'workflow.step.failed':
      return {
        i18nKey: 'workflow_event.step_failed',
        params: {
          nodeLabel: nodeLabelOf(event.nodeId, snapshot),
          errorMessage: truncate(event.error, ERROR_TRUNC_MAX),
        },
        nodeId: event.nodeId,
      };

    case 'workflow.run.finished': {
      if (event.status === 'cancelled') {
        return {
          i18nKey: 'workflow_event.run_finished_cancelled',
          params: {},
          nodeId: null,
        };
      }
      if (event.status === 'failed') {
        const failedNodeId = event.error?.nodeId ?? null;
        return {
          i18nKey: 'workflow_event.run_finished_failed',
          params: {
            errorNodeLabel: failedNodeId
              ? nodeLabelOf(failedNodeId, snapshot)
              : 'unknown node',
          },
          nodeId: failedNodeId,
        };
      }
      // Success on a trivial graph is silent — failures/cancellations above
      // still post so a broken trivial run isn't swallowed.
      if (trivial) return null;
      return {
        i18nKey: 'workflow_event.run_finished_success',
        params: { totalMs: event.totalMs },
        nodeId: null,
      };
    }

    case 'workflow.edge.traversed': {
      if (trivial) return null;
      const fromLabel = nodeLabelOf(event.fromNodeId, snapshot);
      const toLabel = nodeLabelOf(event.toNodeId, snapshot);
      // nodeId is the *target* so clicking the row focuses the node we moved to.
      const nodeId = event.toNodeId;
      const routing = event.routing;
      if (routing?.kind === 'agent') {
        if (routing.reason && routing.reason.trim()) {
          return {
            i18nKey: 'workflow_event.edge_traversed_agent',
            params: { fromLabel, toLabel, reason: routing.reason },
            nodeId,
          };
        }
        // Agent self-routed without a stated reason (or fell back) — never
        // invent a rationale; show a bare transition.
        return { i18nKey: 'workflow_event.edge_traversed_bare', params: { fromLabel, toLabel }, nodeId };
      }
      if (routing?.kind === 'only-path') {
        return { i18nKey: 'workflow_event.edge_traversed_only_path', params: { fromLabel, toLabel }, nodeId };
      }
      if (routing?.kind === 'condition') {
        if (routing.label && routing.label.trim()) {
          return {
            i18nKey: 'workflow_event.edge_traversed_condition_labeled',
            params: { fromLabel, toLabel, label: routing.label },
            nodeId,
          };
        }
        return {
          i18nKey: 'workflow_event.edge_traversed_condition_expr',
          params: { fromLabel, toLabel, expression: routing.expression ?? '' },
          nodeId,
        };
      }
      if (routing?.kind === 'default') {
        return { i18nKey: 'workflow_event.edge_traversed_default', params: { fromLabel, toLabel }, nodeId };
      }
      // No routing metadata (legacy events) → bare transition line.
      return { i18nKey: 'workflow_event.edge_traversed_bare', params: { fromLabel, toLabel }, nodeId };
    }

    case 'workflow.agent.thought':
      if (!event.thoughtChunk || !event.thoughtChunk.trim()) return null;
      return {
        i18nKey: 'workflow_event.agent_thought',
        params: { thought: truncate(event.thoughtChunk, THOUGHT_TRUNC_MAX) },
        nodeId: event.nodeId,
      };

    case 'workflow.executor.stderr':
      if (!event.chunk || !event.chunk.trim()) return null;
      return {
        i18nKey: 'workflow_event.stderr',
        params: { chunk: truncate(event.chunk, STDERR_TRUNC_MAX) },
        nodeId: event.nodeId,
      };

    // Suppressed: canvas/inspector concerns the chat panel doesn't need to mirror.
    case 'workflow.node.pending':
    case 'workflow.step.input':
    case 'workflow.step.output':
    case 'workflow.node.skipped':
    case 'workflow.router.decided':
    case 'workflow.graph.mutated':
      return null;

    default:
      // Exhaustiveness guard — if a new event type lands without a
      // translation, fail loudly during local development so the table
      // is updated. In production this is a silent suppression.
      assertNever(event);
      return null;
  }
}

function nodeLabelOf(nodeId: string, snapshot: WorkflowDefinition): string {
  const node: WorkflowNode | undefined = snapshot.nodes.find(n => n.id === nodeId);
  if (!node) return nodeId;
  // Prefer the author-supplied node label when present (all node types now
  // carry an optional `data.label`); otherwise fall back to the node type.
  const label = (node.data as { label?: string } | undefined)?.label?.trim();
  return label || node.type;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)) + '…';
}

function assertNever(x: never): void {
  if (process.env.NODE_ENV !== 'production') {
    throw new Error(`translateEvent: unhandled event type: ${JSON.stringify(x)}`);
  }
}

// ===========================================================================
// Broadcaster — engine event to chat system message + WS live push
// ===========================================================================

export interface ChatLogBroadcasterDeps {
  channelService: Pick<ChannelService, 'addConversationMessage'>;
  /**
   * Read-only view of the run service; we only need to look up the
   * run snapshot for node-label resolution.
   */
  runService: Pick<WorkflowRunService, 'get'>;
  /**
   * Read-only view of the job service; we look up `job.channelId` to
   * route the event to the correct chat. Headless runs (no channelId)
   * skip the broadcaster.
   */
  jobService: { get: (jobId: string) => { id: string; channelId?: string | null } | undefined | null };
  /**
   * The ServerEventBus used to emit `agent:message` for live WS push.
   */
  eventBus: Pick<ServerEventBus, 'emit'>;
}

const SENDER_ID = 'system:workflow';
const SENDER_NAME = 'Workflow';

/**
 * Workflow event to chat system message broadcaster.
 *
 * Subscribes to `WorkflowEventBus`. For every translatable event:
 *   1. Resolves the run snapshot (for node-label lookup).
 *   2. Resolves the chat channelId via job lookup.
 *   3. Renders a fallback English content string (so non-React surfaces
 *      have readable text), persists via ChannelService.
 *   4. Emits `agent:message` so connected WS clients see the row appear
 *      without a refetch. Clients re-render the row using i18n params
 *      from the metadata blob (subdued / monospace variant).
 *
 * Errors are caught + logged. The broadcaster never propagates throws to
 * the bus — a failed write leaves the chat surface stale-by-one-line but
 * the canonical persistence (`workflow_run_events`, M1) is unaffected.
 */
export class ChatLogBroadcaster {
  constructor(private deps: ChatLogBroadcasterDeps) {}

  /** Bus subscription point — call from `eventBus.subscribe(b.handle.bind(b))`. */
  handle(event: WorkflowEvent): void {
    try {
      this.handleInner(event);
    } catch (err) {
      console.error('[ChatLogBroadcaster] failed to handle event', event.type, err);
    }
  }

  private handleInner(event: WorkflowEvent): void {
    const runId = (event as { runId?: string }).runId;
    if (!runId) return;

    const run = this.deps.runService.get(runId);
    if (!run) return; // race: event for a run that's already pruned

    const job = this.deps.jobService.get(run.jobId);
    if (!job?.channelId) return; // headless ephemeral run

    const translated = translateEvent(event, run.definitionSnapshot);
    if (!translated) return;

    const content = renderEnglishFallback(translated);
    const metadata = {
      i18nKey: translated.i18nKey,
      i18nParams: translated.params,
      workflowEvent: {
        runId,
        nodeId: translated.nodeId,
        type: event.type,
        // The bus stamps `seq` on its persistence layer (M1); we copy it
        // here so a click on this chat row can locate the canonical
        // workflow_run_events row by (runId, seq). When unavailable
        // (defensive), fall back to occurredAt.
        seq: (event as { seq?: number }).seq ?? null,
        occurredAt: event.occurredAt,
      },
      senderId: SENDER_ID,
      senderName: SENDER_NAME,
    };

    const inserted = this.deps.channelService.addConversationMessage(
      job.channelId, 'system', content, metadata,
    );

    // Live WS push. The metadata round-trips so clients re-render with i18n
    // without a separate fetch.
    this.deps.eventBus.emit('agent:message', job.channelId, {
      role: 'system',
      content,
      senderId: SENDER_ID,
      senderName: SENDER_NAME,
      metadata: { ...metadata, id: inserted.id, seq: inserted.seq },
    });
  }
}

/**
 * Build a default English string for the persisted `content` field. Clients
 * re-render via i18nKey + i18nParams; this fallback is what server-side
 * surfaces (logs, email digests) read.
 */
function renderEnglishFallback(t: TranslatedMessage): string {
  switch (t.i18nKey) {
    case 'workflow_event.run_started': {
      const kind = (t.params.triggerKindLabel as { key?: string } | undefined)?.key ?? '';
      const label =
        kind === 'workflow_event.trigger_kind.cron' ? 'Cron schedule' :
        kind === 'workflow_event.trigger_kind.webhook' ? 'Webhook' :
        kind === 'workflow_event.trigger_kind.job-started' ? 'Job started' :
        kind === 'workflow_event.trigger_kind.widget-message' ? 'Widget message' :
        kind === 'workflow_event.trigger_kind.chat-message' ? 'Chat message' :
        'unknown trigger';
      return `▶ Run started — triggered by ${label}`;
    }
    case 'workflow_event.step_started':
      return `→ ${t.params.nodeLabel} started`;
    case 'workflow_event.edge_traversed_agent':
      return `➜ ${t.params.fromLabel} → ${t.params.toLabel} — agent: ${t.params.reason}`;
    case 'workflow_event.edge_traversed_bare':
      return `➜ ${t.params.fromLabel} → ${t.params.toLabel}`;
    case 'workflow_event.edge_traversed_only_path':
      return `➜ ${t.params.fromLabel} → ${t.params.toLabel} — only path`;
    case 'workflow_event.edge_traversed_condition_labeled':
      return `➜ ${t.params.fromLabel} → ${t.params.toLabel} — "${t.params.label}"`;
    case 'workflow_event.edge_traversed_condition_expr':
      return `➜ ${t.params.fromLabel} → ${t.params.toLabel} — condition ${t.params.expression} matched`;
    case 'workflow_event.edge_traversed_default':
      return `➜ ${t.params.fromLabel} → ${t.params.toLabel} — default path (no condition matched)`;
    case 'workflow_event.step_tool':
      return `   ↳ tool: ${t.params.toolName}`;
    case 'workflow_event.step_finished':
      return `✓ ${t.params.nodeLabel} finished in ${t.params.durationMs}ms`;
    case 'workflow_event.step_failed':
      return `✗ ${t.params.nodeLabel} failed: ${t.params.errorMessage}`;
    case 'workflow_event.run_finished_success':
      return `■ Run completed in ${t.params.totalMs}ms`;
    case 'workflow_event.run_finished_failed':
      return `■ Run failed at ${t.params.errorNodeLabel}`;
    case 'workflow_event.run_finished_cancelled':
      return `■ Run cancelled`;
    default:
      return t.i18nKey;
  }
}
