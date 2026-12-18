/**
 * CodexAppServerMapper — app-server notifications → the stream-json trace.
 *
 * The Formatted view renders ONE vocabulary, the Claude CLI's stream-json
 * shape (`reduceClaudeEvent` in `@runhq/ui`). `codex app-server` narrates a
 * thread as notifications — `turn/started`, an `item/started` /
 * `item/completed` pair per unit of work with deltas between, `turn/completed`
 * — and every one that shows on screen is expressed in that vocabulary here:
 *
 *   item/agentMessage/delta   → `stream_event` text delta (the reply as it is written)
 *   agentMessage              → assistant `text` block, under the item's own id
 *   reasoning                 → assistant `thinking` block, from its summary
 *   plan (plan mode's draft)  → assistant `text` block
 *   commandExecution          → started: `tool_use` Bash {command}
 *                               completed: `tool_result` {output, is_error}
 *   fileChange                → `tool_use` file_change {changes:[{path, kind, diff}]} / `tool_result`
 *   mcpToolCall               → `tool_use` mcp__<server>__<tool> {arguments} / `tool_result`
 *   dynamicToolCall           → `tool_use` <tool> {arguments} / `tool_result`
 *   webSearch                 → `tool_use` web_search {query…} / `tool_result`
 *   any other item            → `tool_use` named after the item type, the item
 *                               as its input — a new kind is an honest card,
 *                               never a hole in the trace
 *   turn/plan/updated         → `tool_use` TodoWrite {todos} + its result: the
 *                               checklist tool the view already knows
 *   turn/completed            → completed: `result` success
 *                               interrupted: the interrupt marker, then `result`
 *                               failed: `result` error with codex's message
 *                               — each after the turn's UNFINISHED replies
 *
 * An unfinished reply is one codex streamed and never completed: a turn that
 * is interrupted or fails mid-reply ends with no `item/completed` for the
 * message being written (verified on 0.174.0 — ~670 chars of deltas, then
 * `turn/completed` interrupted), and its rollout holds none of it. What was
 * written of it is filed as the assistant message it was, under its own id,
 * before the turn's end — the way Claude leaves a stopped reply (its partial
 * message, then the interrupt marker; claude 2.1.337) — and the turn's end
 * names it (`unfinished`) so the session can file it into the thread too.
 *
 * What is not conversation comes back as SIGNALS for the session to act on —
 * the turn's edges, the message codex took up, token use, limits, the goal, a
 * command's output as it grows. The mapper holds only what pairing needs:
 * which items it opened a card for, how many plans a turn has posted, and the
 * text of each reply still being written.
 *
 * It is handed one thread's notifications. The process narrates every thread
 * it has loaded (a fork, a subagent's); telling them apart is the caller's.
 */
import type { ClaudeStreamEvent } from '../../ClaudeCodeSessionManager.js';
import type {
  CodexFileUpdateChange,
  CodexPlanStep,
  CodexRateLimitSnapshot,
  CodexThreadGoal,
  CodexThreadItem,
  CodexThreadTokenUsage,
  CodexTurnError,
} from './protocol.js';

/** The marker the Formatted view reads as "the person stopped this turn". */
export const CODEX_INTERRUPT_MARKER = '[Request interrupted by user]';

/** The checklist tool the view renders — Claude's, which a Codex plan maps onto. */
export const CODEX_PLAN_TOOL = 'TodoWrite';

export interface CodexPlan {
  turnId: string;
  explanation: string | null;
  steps: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }>;
}

export type CodexSignal =
  | { kind: 'turnStarted'; turnId: string }
  | {
      kind: 'turnEnded';
      turnId: string;
      status: 'completed' | 'interrupted' | 'failed';
      error: CodexTurnError | null;
      /** Replies the turn ended in the middle of — on screen now, in no record codex keeps. */
      unfinished: CodexUnfinishedReply[];
    }
  /** Codex took a message up as a turn's input. `clientId` is the id it was sent under, when it was sent from here. */
  | { kind: 'userMessage'; turnId: string; itemId: string; clientId: string | null; text: string }
  | { kind: 'plan'; plan: CodexPlan }
  | { kind: 'tokenUsage'; usage: CodexThreadTokenUsage }
  | { kind: 'rateLimits'; rateLimits: CodexRateLimitSnapshot }
  | { kind: 'goal'; goal: CodexThreadGoal | null }
  | { kind: 'commandStarted'; itemId: string; turnId: string; command: string; cwd: string | null; processId: string | null }
  | { kind: 'commandOutput'; itemId: string; delta: string }
  | { kind: 'commandEnded'; itemId: string; exitCode: number | null }
  /** A turn's API call failed and codex is trying again; the turn is still running. */
  | { kind: 'retrying'; turnId: string; error: CodexTurnError }
  /** The server withdrew a request it had made (the turn moved on without the answer). */
  | { kind: 'requestResolved'; requestId: number | string }
  | { kind: 'reverted' };

/** A reply codex streamed and never completed: its item id, and what was written of it. */
export interface CodexUnfinishedReply {
  itemId: string;
  text: string;
}

export interface CodexMapped {
  events: ClaudeStreamEvent[];
  signals: CodexSignal[];
}

const NOTHING: CodexMapped = { events: [], signals: [] };

export class CodexAppServerMapper {
  /** Item ids a `tool_use` has been emitted for. */
  private readonly opened = new Set<string>();
  /** Plans posted per turn — a turn's plan is re-posted whole each time it changes. */
  private readonly planCount = new Map<string, number>();
  /** Replies being written: the text streamed so far, by item id, in the order they began. */
  private readonly writing = new Map<string, string>();

  map(method: string, params: unknown): CodexMapped {
    if (!params || typeof params !== 'object') return NOTHING;
    const p = params as Record<string, unknown>;
    switch (method) {
      case 'turn/started': {
        const turn = turnOf(p.turn);
        return turn ? { events: [], signals: [{ kind: 'turnStarted', turnId: turn.id }] } : NOTHING;
      }
      case 'turn/completed':
        return this.turnCompleted(turnOf(p.turn));
      case 'item/started':
      case 'item/completed':
        return this.item(itemOf(p.item), method === 'item/started' ? 'started' : 'completed', str(p.turnId) ?? '');
      case 'item/agentMessage/delta': {
        const delta = str(p.delta);
        if (!delta) return NOTHING;
        const itemId = str(p.itemId);
        if (itemId) this.writing.set(itemId, (this.writing.get(itemId) ?? '') + delta);
        return {
          events: [{ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } } }],
          signals: [],
        };
      }
      case 'item/commandExecution/outputDelta': {
        const itemId = str(p.itemId);
        const delta = str(p.delta);
        return itemId && delta ? { events: [], signals: [{ kind: 'commandOutput', itemId, delta }] } : NOTHING;
      }
      case 'turn/plan/updated':
        return this.plan(str(p.turnId) ?? '', str(p.explanation), Array.isArray(p.plan) ? (p.plan as CodexPlanStep[]) : []);
      case 'error': {
        // A final error is repeated on the turn's `turn/completed`, which ends it; only a retry is news here.
        const error = errorOf(p.error);
        return p.willRetry === true && error ? { events: [], signals: [{ kind: 'retrying', turnId: str(p.turnId) ?? '', error }] } : NOTHING;
      }
      case 'thread/tokenUsage/updated':
        return p.tokenUsage && typeof p.tokenUsage === 'object'
          ? { events: [], signals: [{ kind: 'tokenUsage', usage: p.tokenUsage as CodexThreadTokenUsage }] }
          : NOTHING;
      case 'account/rateLimits/updated':
        return p.rateLimits && typeof p.rateLimits === 'object'
          ? { events: [], signals: [{ kind: 'rateLimits', rateLimits: p.rateLimits as CodexRateLimitSnapshot }] }
          : NOTHING;
      case 'thread/goal/updated':
        return p.goal && typeof p.goal === 'object' ? { events: [], signals: [{ kind: 'goal', goal: p.goal as CodexThreadGoal }] } : NOTHING;
      case 'thread/goal/cleared':
        return { events: [], signals: [{ kind: 'goal', goal: null }] };
      case 'serverRequest/resolved':
        return typeof p.requestId === 'number' || typeof p.requestId === 'string'
          ? { events: [], signals: [{ kind: 'requestResolved', requestId: p.requestId }] }
          : NOTHING;
      case 'thread/reverted':
        return { events: [], signals: [{ kind: 'reverted' }] };
      default:
        return NOTHING;
    }
  }

  private turnCompleted(turn: { id: string; status: string; error: CodexTurnError | null } | null): CodexMapped {
    if (!turn) return NOTHING;
    let status: 'completed' | 'interrupted' | 'failed';
    let error: CodexTurnError | null = null;
    let end: ClaudeStreamEvent[];
    switch (turn.status) {
      case 'completed':
        status = 'completed';
        end = [{ type: 'result', subtype: 'success', is_error: false }];
        break;
      case 'interrupted':
        status = 'interrupted';
        end = interruptedTurnEvents();
        break;
      case 'failed':
        status = 'failed';
        error = turn.error ?? { message: 'codex did not complete the turn' };
        end = [failedTurnEvent(error.message)];
        break;
      default:
        // `inProgress`: not an end.
        return NOTHING;
    }
    this.planCount.delete(turn.id);
    const { events, unfinished } = this.closeUnfinished();
    return {
      events: [...events, ...end],
      signals: [{ kind: 'turnEnded', turnId: turn.id, status, error, unfinished }],
    };
  }

  /**
   * The turn is over with replies still being written: each is filed as what
   * was written of it, an assistant message under its own id (exactly what
   * its `item/completed` would have filed, had codex sent one). Called at a
   * turn's end, and by the session when a turn ends without codex saying so
   * (its process died).
   */
  closeUnfinished(): { events: ClaudeStreamEvent[]; unfinished: CodexUnfinishedReply[] } {
    // Whitespace alone is nothing written.
    const unfinished = [...this.writing].filter(([, text]) => text.trim()).map(([itemId, text]) => ({ itemId, text }));
    this.writing.clear();
    return { events: unfinished.map((r) => assistant(r.itemId, [{ type: 'text', text: r.text }])), unfinished };
  }

  private item(item: CodexThreadItem | null, phase: 'started' | 'completed', turnId: string): CodexMapped {
    if (!item) return NOTHING;
    switch (item.type) {
      case 'userMessage':
        if (phase !== 'completed') return NOTHING;
        return { events: [], signals: [{ kind: 'userMessage', turnId, itemId: item.id, clientId: str(item.clientId), text: userText(item.content) }] };
      case 'agentMessage': {
        const text = str(item.text);
        if (phase === 'completed') this.writing.delete(item.id);
        if (phase !== 'completed' || !text) return NOTHING;
        return { events: [assistant(item.id, [{ type: 'text', text }])], signals: [] };
      }
      case 'plan': {
        const text = str(item.text);
        if (phase !== 'completed' || !text) return NOTHING;
        return { events: [assistant(item.id, [{ type: 'text', text }])], signals: [] };
      }
      case 'reasoning': {
        if (phase !== 'completed') return NOTHING;
        const summary = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).join('\n\n') : '';
        return summary ? { events: [assistant(item.id, [{ type: 'thinking', thinking: summary }])], signals: [] } : NOTHING;
      }
      case 'commandExecution': {
        const command = str(item.command) ?? '';
        const events = this.tool(item, phase, () => ({ name: 'Bash', input: { command } }), () => commandResult(item));
        const signals: CodexSignal[] = [];
        if (phase === 'started') signals.push({ kind: 'commandStarted', itemId: item.id, turnId, command, cwd: str(item.cwd), processId: str(item.processId) });
        else signals.push({ kind: 'commandEnded', itemId: item.id, exitCode: typeof item.exitCode === 'number' ? item.exitCode : null });
        return { events, signals };
      }
      case 'fileChange':
        return {
          events: this.tool(item, phase, () => ({ name: 'file_change', input: { changes: fileChanges(item.changes) } }), () => fileChangeResult(item)),
          signals: [],
        };
      case 'mcpToolCall':
        return {
          events: this.tool(
            item,
            phase,
            () => ({ name: `mcp__${String(item.server ?? '')}__${String(item.tool ?? '')}`, input: objectOf(item.arguments) }),
            () => mcpResult(item),
          ),
          signals: [],
        };
      case 'dynamicToolCall':
        return {
          events: this.tool(item, phase, () => ({ name: String(item.tool ?? 'tool'), input: objectOf(item.arguments) }), () => dynamicToolResult(item)),
          signals: [],
        };
      case 'webSearch':
        return {
          events: this.tool(item, phase, () => ({ name: 'web_search', input: withoutBookkeeping(item) }), () => ({ content: '', is_error: false })),
          signals: [],
        };
      default:
        return {
          events: this.tool(
            item,
            phase,
            () => ({ name: snakeCase(item.type), input: withoutBookkeeping(item) }),
            () => ({ content: JSON.stringify(withoutBookkeeping(item)), is_error: item.status === 'failed' }),
          ),
          signals: [],
        };
    }
  }

  /**
   * The tool_use / tool_result pair for one item. A completion whose start was
   * never seen opens the card first, so the result has something to attach to
   * (the reducer pairs results to uses by id and would otherwise drop it).
   */
  private tool(
    item: CodexThreadItem,
    phase: 'started' | 'completed',
    use: () => { name: string; input: Record<string, unknown> },
    result: () => { content: string; is_error: boolean },
  ): ClaudeStreamEvent[] {
    const events: ClaudeStreamEvent[] = [];
    if (!this.opened.has(item.id)) {
      this.opened.add(item.id);
      const { name, input } = use();
      events.push(assistant(null, [{ type: 'tool_use', id: item.id, name, input }]));
    }
    if (phase === 'completed') {
      this.opened.delete(item.id);
      events.push(toolResultEvent(item.id, result()));
    }
    return events;
  }

  /**
   * A plan is posted whole each time it changes. Each posting is one finished
   * checklist call — the same shape Claude's TodoWrite takes — so the view's
   * checklist follows a Codex plan with nothing Codex-specific in it.
   */
  private plan(turnId: string, explanation: string | null, steps: CodexPlanStep[]): CodexMapped {
    const plan: CodexPlan = {
      turnId,
      explanation: explanation?.trim() ? explanation : null,
      steps: steps
        .filter((s) => s && typeof s.step === 'string')
        .map((s) => ({ step: s.step, status: s.status === 'inProgress' ? 'in_progress' : s.status === 'completed' ? 'completed' : 'pending' })),
    };
    const n = this.planCount.get(turnId) ?? 0;
    this.planCount.set(turnId, n + 1);
    const id = `plan-${turnId}-${n}`;
    const todos = plan.steps.map((s) => ({ content: s.step, status: s.status, activeForm: s.step }));
    return {
      events: [
        assistant(null, [{ type: 'tool_use', id, name: CODEX_PLAN_TOOL, input: { todos, ...(plan.explanation ? { explanation: plan.explanation } : {}) } }]),
        toolResultEvent(id, { content: 'Plan updated', is_error: false }),
      ],
      signals: [{ kind: 'plan', plan }],
    };
  }
}

/** How an interrupted turn ends on screen: the marker the view reads as a stop, then the turn's end — not an error to report. */
export function interruptedTurnEvents(): ClaudeStreamEvent[] {
  return [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } },
    { type: 'result', subtype: 'error_during_execution', is_error: true },
  ];
}

/** A turn that did not complete, with why — so the view never waits on it. */
export function failedTurnEvent(message: string): ClaudeStreamEvent {
  return { type: 'result', subtype: 'error_during_execution', is_error: true, result: message };
}

export function toolResultEvent(toolUseId: string, result: { content: string; is_error: boolean }): ClaudeStreamEvent {
  return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: result.content, is_error: result.is_error }] } };
}

/**
 * An assistant event. A message item carries its own id as the event's `uuid`
 * and the message's `id` — the id the rollout files it under, so a reader can
 * anchor on a live message exactly as on a replayed one.
 */
function assistant(itemId: string | null, content: Array<Record<string, unknown>>): ClaudeStreamEvent {
  return itemId
    ? { type: 'assistant', uuid: itemId, message: { id: itemId, role: 'assistant', content } }
    : { type: 'assistant', message: { role: 'assistant', content } };
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function itemOf(raw: unknown): CodexThreadItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'string' || typeof item.type !== 'string') return null;
  return item as CodexThreadItem;
}

function turnOf(raw: unknown): { id: string; status: string; error: CodexTurnError | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const turn = raw as { id?: unknown; status?: unknown; error?: unknown };
  if (typeof turn.id !== 'string' || !turn.id) return null;
  return { id: turn.id, status: typeof turn.status === 'string' ? turn.status : '', error: errorOf(turn.error) };
}

function errorOf(raw: unknown): CodexTurnError | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as CodexTurnError;
  return typeof e.message === 'string' && e.message ? e : null;
}

/** What the person typed, from a `userMessage` item's content (its pictures are files, not text). */
function userText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : ''))
    .filter(Boolean)
    .join('\n');
}

/** camelCase item type → the snake_case name the same item had in `codex exec --json` (and so on existing cards). */
function snakeCase(type: string): string {
  return type.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** The item minus what a card does not show: its identity (the card's own) and its lifecycle clock. */
function withoutBookkeeping(item: CodexThreadItem): Record<string, unknown> {
  const { id: _id, type: _type, startedAtMs: _s, completedAtMs: _c, ...rest } = item;
  return rest;
}

function commandResult(item: CodexThreadItem): { content: string; is_error: boolean } {
  if (item.status === 'declined') return { content: 'Not approved — the command did not run.', is_error: true };
  const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
  const exit = typeof item.exitCode === 'number' ? item.exitCode : null;
  return { content: output, is_error: item.status === 'failed' || (exit !== null && exit !== 0) };
}

/** A patch's files, with the change kind as the one word it is (`add`, `delete`, `update`). */
export function fileChanges(raw: unknown): Array<{ path: string; kind: string; diff: string; movedTo?: string }> {
  if (!Array.isArray(raw)) return [];
  return (raw as CodexFileUpdateChange[])
    .filter((c) => c && typeof c.path === 'string')
    .map((c) => ({
      path: c.path,
      kind: typeof c.kind === 'string' ? c.kind : String(c.kind?.type ?? 'update'),
      diff: typeof c.diff === 'string' ? c.diff : '',
      ...(c.kind && typeof c.kind === 'object' && c.kind.move_path ? { movedTo: c.kind.move_path } : {}),
    }));
}

function fileChangeResult(item: CodexThreadItem): { content: string; is_error: boolean } {
  if (item.status === 'declined') return { content: 'Not approved — the files were not changed.', is_error: true };
  const lines = fileChanges(item.changes).map((c) => `${c.kind} ${c.path}${c.movedTo ? ` → ${c.movedTo}` : ''}`);
  return { content: lines.join('\n'), is_error: item.status === 'failed' };
}

/**
 * An MCP call's outcome as text: its `content` text blocks as they are,
 * anything else stringified. `error` wins, and an `isError` result counts.
 */
function mcpResult(item: CodexThreadItem): { content: string; is_error: boolean } {
  const error = item.error as { message?: unknown } | string | null | undefined;
  if (error !== undefined && error !== null) {
    const message = typeof error === 'string' ? error : typeof error.message === 'string' ? error.message : JSON.stringify(error);
    return { content: message, is_error: true };
  }
  const result = item.result as { content?: unknown; isError?: unknown } | null | undefined;
  if (result && typeof result === 'object') {
    const texts = textBlocks(result.content);
    return { content: texts.length ? texts.join('\n') : JSON.stringify(result), is_error: result.isError === true || item.status === 'failed' };
  }
  return { content: '', is_error: item.status === 'failed' };
}

function dynamicToolResult(item: CodexThreadItem): { content: string; is_error: boolean } {
  const texts = textBlocks(item.contentItems);
  return { content: texts.join('\n'), is_error: item.success === false || item.status === 'failed' };
}

function textBlocks(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return (content as Array<{ type?: unknown; text?: unknown }>)
    .filter((b) => b && typeof b === 'object' && typeof b.text === 'string' && (b.type === 'text' || b.type === 'inputText' || b.type === 'input_text'))
    .map((b) => b.text as string);
}
