/**
 * Event translator — turns ToolAgentLoop's domain-specific events into the
 * unified AgentRun event taxonomy.
 *
 * Every surface subscribes to AgentRun events, never to ToolAgentLoop events.
 * This decouples surfaces from the underlying loop implementation: if
 * ToolAgentLoop's event names or shapes change, only this translator does.
 *
 * Translation table (ToolAgentLoop → AgentRun):
 *
 *   claude:response          → text.delta (per-turn — one delta per assistant
 *                              turn, not per token; true token-level streaming
 *                              is Phase 5 follow-on)
 *   claude:thinking          → thinking.delta
 *   claude:cost              → usage.updated
 *   tool:start               → tool.start
 *   tool:end                 → tool.end (with structured envelope; the loop
 *                              currently emits a {success, error?, output?}
 *                              ToolResult — we translate to the discriminated
 *                              union shape)
 *   state:waiting_for_user   → clarification.requested (kind: 'open')
 *   state:waiting_for_choice → clarification.requested (kind: 'choice')
 *   state:error              → terminal.failure (code: 'agent_loop_error')
 *   state:usage_limit        → terminal.failure (code: from details)
 *   state:running            → state.changed (→ 'running')
 *   state:complete           → state.changed (→ 'complete')
 *   loop:stop                → run.complete
 *
 * Aggregate stats (turn count, tokens, tool calls, failures) are tracked here
 * so the final AgentRunResult can be assembled without each surface
 * re-computing them.
 *
 * `state:waiting_for_worker_proposal` is intentionally NOT translated — it's
 * a worker-delegation surface that AgentRun does not expose yet. The
 * translator silently ignores it.
 */

import { EventEmitter } from 'node:events';
import type { ToolAgentLoop } from '@runhq/server-runtime';
import type {
  AgentRunEvents,
  AgentRunState,
  TerminalFailure,
  ToolEndEvent,
  ToolError,
} from './types.js';

export interface TranslatorStats {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  failureCount: number;
  lastAssistantText: string;
  lastVisibleText: string;
  terminalFailure: TerminalFailure | null;
}

/**
 * Wraps a ToolAgentLoop and re-emits its events under the unified taxonomy.
 *
 * The returned emitter is typed against AgentRunEvents. Surfaces subscribe to
 * it; the underlying ToolAgentLoop is never exposed.
 */
export class EventTranslator {
  readonly emitter: TypedEmitter<AgentRunEvents>;
  readonly stats: TranslatorStats;
  private state: AgentRunState = 'running';
  private turn = 0;
  private thinkingChunkSeq = 0;
  private toolStartTimes = new Map<string, number>();

  constructor(private loop: ToolAgentLoop) {
    this.emitter = new EventEmitter() as TypedEmitter<AgentRunEvents>;
    this.stats = {
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      toolCallCount: 0,
      failureCount: 0,
      lastAssistantText: '',
      lastVisibleText: '',
      terminalFailure: null,
    };
    this.wire();
  }

  /**
   * Mark a clarification reply received. AgentRun calls this when the host
   * surface routes a user message into `queueUserMessage` while the run is
   * `awaiting_user`. The translator does not own the user-message queue; it
   * only emits the corresponding event for subscribers.
   */
  notifyClarificationReceived(answer: string): void {
    if (this.state === 'awaiting_user') {
      this.changeState('running');
      this.emitter.emit('clarification.received', { answer });
    }
  }

  private wire(): void {
    this.loop.on('state:running', () => this.changeState('running'));

    this.loop.on('claude:response', (text, costInfo) => {
      this.turn += 1;
      this.thinkingChunkSeq = 0;
      this.stats.turns = this.turn;
      this.stats.lastAssistantText = text;
      this.stats.lastVisibleText = text;
      if (costInfo) {
        this.stats.inputTokens += costInfo.inputTokens ?? 0;
        this.stats.outputTokens += costInfo.outputTokens ?? 0;
        this.emitter.emit('usage.updated', {
          inputTokens: costInfo.inputTokens ?? 0,
          outputTokens: costInfo.outputTokens ?? 0,
          costCents: costInfo.costCents,
        });
      }
      if (text) {
        this.emitter.emit('text.delta', { turn: this.turn, chunk: text });
      }
    });

    this.loop.on('claude:thinking', (text, costInfo) => {
      if (costInfo) {
        this.stats.inputTokens += costInfo.inputTokens ?? 0;
        this.stats.outputTokens += costInfo.outputTokens ?? 0;
        this.emitter.emit('usage.updated', {
          inputTokens: costInfo.inputTokens ?? 0,
          outputTokens: costInfo.outputTokens ?? 0,
          costCents: costInfo.costCents,
        });
      }
      if (text) {
        this.stats.lastVisibleText = text;
        this.emitter.emit('thinking.delta', {
          turn: this.turn,
          chunkSeq: this.thinkingChunkSeq++,
          chunk: text,
        });
      }
    });

    this.loop.on('tool:start', (toolCall) => {
      this.stats.toolCallCount += 1;
      this.toolStartTimes.set(toolCall.id, Date.now());
      this.emitter.emit('tool.start', {
        id: toolCall.id,
        name: toolCall.name,
        input: toolCall.input,
      });
    });

    this.loop.on('tool:end', (toolCall, result) => {
      const startedAt = this.toolStartTimes.get(toolCall.id);
      this.toolStartTimes.delete(toolCall.id);
      const latencyMs = startedAt !== undefined ? Date.now() - startedAt : 0;
      this.emitter.emit('tool.end', toolEndFromResult(toolCall, result, latencyMs));
      if (!result.success) this.stats.failureCount += 1;
    });

    this.loop.on('state:waiting_for_user', (question, reason) => {
      this.changeState('awaiting_user');
      this.emitter.emit('clarification.requested', {
        kind: 'open',
        question,
        ...(reason ? { reason } : {}),
      });
    });

    this.loop.on('state:waiting_for_choice', (info) => {
      this.changeState('awaiting_user');
      this.emitter.emit('clarification.requested', {
        kind: 'choice',
        question: info.question,
        options: info.options,
        ...(info.context ? { context: info.context } : {}),
        allowCustom: info.allowCustom,
      });
    });

    this.loop.on('state:error', (message) => {
      const failure: TerminalFailure = {
        code: 'agent_loop_error',
        message,
      };
      this.stats.terminalFailure = failure;
      this.changeState('error');
      this.emitter.emit('terminal.failure', failure);
    });

    this.loop.on('state:usage_limit', (details) => {
      const d = details as { code?: string; message?: string; plan?: string; balanceCents?: number } | undefined;
      const code = d?.code ?? 'usage_limit';
      const message = formatUsageLimit(d);
      const failure: TerminalFailure = { code, message, detail: d };
      this.stats.terminalFailure = failure;
      this.changeState('error');
      this.emitter.emit('terminal.failure', failure);
    });

    this.loop.on('state:complete', () => {
      if (this.state !== 'error') this.changeState('complete');
    });

    this.loop.on('loop:stop', (reason) => {
      if (this.state !== 'error') this.changeState('complete');
      this.emitter.emit('run.complete', {
        finalText: this.stats.lastAssistantText,
        ...this.maybeRunCompleteExtras(reason),
      });
    });
  }

  private changeState(next: AgentRunState): void {
    if (next === this.state) return;
    const prev = this.state;
    this.state = next;
    this.emitter.emit('state.changed', { prev, next });
  }

  private maybeRunCompleteExtras(_reason: string): Record<string, never> {
    return {};
  }
}

function toolEndFromResult(
  toolCall: { id: string; name: string },
  result: { success: boolean; output?: unknown; error?: string },
  latencyMs: number,
): ToolEndEvent {
  if (result.success) {
    return {
      id: toolCall.id,
      name: toolCall.name,
      ok: true,
      output: result.output,
      latencyMs,
    };
  }
  const err: ToolError = {
    code: classifyToolError(result.error),
    message: result.error ?? 'tool failed',
    detail: result,
    retryable: isRetryableToolError(result.error),
  };
  return {
    id: toolCall.id,
    name: toolCall.name,
    ok: false,
    error: err,
    latencyMs,
  };
}

// Error-classification rules. Each rule pairs a regex with a stable code +
// retryability hint. First match wins. Rule ordering is significant — more
// specific patterns precede generic ones. The regexes match on the
// lowercased message so callers don't need to think about case.
const ERROR_RULES: ReadonlyArray<{ test: RegExp; code: string; retryable: boolean }> = [
  { test: /\btimed?\s*out\b|\btimeout\b|\bdeadline exceeded\b/, code: 'timeout', retryable: true },
  { test: /\baborted\b|\bcancell?ed\b/, code: 'aborted', retryable: false },
  { test: /\benoent\b|\bnot found\b/, code: 'not_found', retryable: false },
  { test: /\beacces\b|\bpermission denied\b|\bforbidden\b/, code: 'permission_denied', retryable: false },
  { test: /\brate[ -]?limit(?:ed)?\b|\b429\b|\bquota exceeded\b/, code: 'rate_limited', retryable: true },
  { test: /\b5\d{2}\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b/, code: 'server_error', retryable: true },
  { test: /\beconnreset\b|\beconnrefused\b|\bnetwork error\b/, code: 'network_error', retryable: true },
];

function matchToolError(message: string | undefined): { code: string; retryable: boolean } {
  if (!message) return { code: 'tool_error', retryable: false };
  const lower = message.toLowerCase();
  for (const rule of ERROR_RULES) {
    if (rule.test.test(lower)) return { code: rule.code, retryable: rule.retryable };
  }
  return { code: 'tool_error', retryable: false };
}

function classifyToolError(message: string | undefined): string {
  return matchToolError(message).code;
}

function isRetryableToolError(message: string | undefined): boolean {
  return matchToolError(message).retryable;
}

function formatUsageLimit(d: { code?: string; message?: string; plan?: string; balanceCents?: number } | undefined): string {
  // The cloud API's own sentence says why and what fixes it — auto-refill
  // paused, its monthly limit, no card — with the billing link. These
  // fallbacks are for an API that sent none.
  if (d?.code === 'NO_SUBSCRIPTION') {
    return d.message || `A RunHQ plan is required. Choose one in Settings › Billing.`;
  }
  if (d?.code === 'INSUFFICIENT_CREDITS') {
    return d.message || `Out of AI credit. Add credit or turn on auto-refill in Settings › Billing.`;
  }
  if (d?.code === 'PAYMENT_PAST_DUE') {
    return d.message || `Payment past due. Update your card in Settings › Billing.`;
  }
  if (d?.code === 'PLATFORM_CREDITS_EXHAUSTED') {
    // The platform's upstream AI account, not this workspace's balance —
    // nothing the operator can fix from their billing page.
    return `AI service temporarily unavailable: the platform is out of AI credits (not your workspace balance). Contact RunHQ support.`;
  }
  return `Usage limit hit: ${d?.message ?? 'unknown'}`;
}

// ---------------------------------------------------------------------------
// Typed event emitter
// ---------------------------------------------------------------------------

/**
 * Minimal typed wrapper around Node's EventEmitter.
 *
 * Constraint-less — the event map is a plain object with method-typed
 * values, not Record-shaped, because TypeScript can't always treat
 * dot-namespaced keys (`text.delta`, `tool.start`, …) as Record indices.
 * The Parameters<> indexed accessors below carry the per-event signatures.
 */
export type TypedEmitter<Events> = {
  on<E extends keyof Events>(event: E, listener: Events[E] & ((...args: never[]) => void)): TypedEmitter<Events>;
  off<E extends keyof Events>(event: E, listener: Events[E] & ((...args: never[]) => void)): TypedEmitter<Events>;
  emit<E extends keyof Events>(event: E, ...args: Events[E] extends (...args: infer P) => void ? P : never): boolean;
  removeAllListeners(event?: keyof Events): TypedEmitter<Events>;
};
