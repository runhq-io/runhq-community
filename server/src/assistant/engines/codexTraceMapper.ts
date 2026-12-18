/**
 * codexTraceMapper — `codex exec --json` lines → the stream-json trace.
 *
 * Codex narrates a run as JSONL: `thread.started`, `turn.started`, one
 * `item.started` / `item.updated` / `item.completed` per unit of work, then
 * `turn.completed` (or `turn.failed`). The room renders ONE vocabulary — the
 * Claude CLI's stream-json shape, which `reduceClaudeEvent` in `@runhq/ui`
 * already turns into thinking / text / tool cards — so every codex item is
 * expressed in it here, and nothing the CLI did goes unrendered:
 *
 *   reasoning          → assistant `thinking` block (its text exists only when complete)
 *   agent_message      → assistant `text` block (the reply is the ones the turn closed with)
 *   command_execution  → started: assistant `tool_use` Bash {command}
 *                        completed: user `tool_result` {output, is_error: exit_code ≠ 0}
 *   mcp_tool_call      → started: `tool_use` mcp__<server>__<tool> {arguments}
 *                        completed: `tool_result` (the call's text content, or the error)
 *   anything else      → `tool_use` named after the item type with the item as
 *                        its input, closed by a `tool_result` on completion —
 *                        a new item kind shows up as an honest card, never as
 *                        a hole in the trace
 *   turn.completed     → `result` success; turn.failed / error → `result` error
 *
 * The mapper is stateful in one respect: it remembers which item ids it has
 * opened a `tool_use` for, so a completion whose start was never seen still
 * gets its card (the reducer pairs results to uses by id and would otherwise
 * drop it), and it accumulates what the engine needs at the end — the
 * thread id, the reply, whether the turn completed, and why not.
 */

import type { AssistantTraceEvent } from '@runhq/server-protocol';
import { ClosingText } from './closingText.js';

/** A codex `item` as the JSONL carries it; everything past `id`/`type` depends on the type. */
export interface CodexItem {
  id: string;
  type: string;
  [key: string]: unknown;
}

export interface CodexMapped {
  /** The trace events this line becomes, in order (often none). */
  events: AssistantTraceEvent[];
  /** Set on `thread.started`. */
  threadId?: string;
  /** A line that was not JSON — kept for the diagnostic when a run ends badly. */
  unparsed?: string;
}

export class CodexTraceMapper {
  /** Item ids a `tool_use` has been emitted for. */
  private readonly opened = new Set<string>();
  private readonly closing = new ClosingText();
  private _threadId: string | null = null;
  private _completed = false;
  private _failure: string | null = null;

  /** The thread codex announced, or null before `thread.started`. */
  get threadId(): string | null { return this._threadId; }
  /** True once `turn.completed` arrived — the ONLY evidence a run succeeded (codex exits 0 either way). */
  get completed(): boolean { return this._completed; }
  /** `turn.failed` / `error`'s message, or null. */
  get failure(): string | null { return this._failure; }
  /** The agent messages the turn closed with (`ClosingText`), joined by blank lines. */
  get reply(): string { return this.closing.text; }

  map(line: string): CodexMapped {
    const trimmed = line.trim();
    if (!trimmed) return { events: [] };
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return { events: [], unparsed: trimmed };
    }
    if (!raw || typeof raw !== 'object') return { events: [], unparsed: trimmed };
    const event = raw as { type?: unknown; thread_id?: unknown; item?: unknown; error?: unknown; message?: unknown };
    switch (event.type) {
      case 'thread.started': {
        if (typeof event.thread_id === 'string') this._threadId = event.thread_id;
        return { events: [], ...(this._threadId ? { threadId: this._threadId } : {}) };
      }
      case 'item.started':
      case 'item.completed': {
        const events = this.item(itemOf(event.item), event.type === 'item.started' ? 'started' : 'completed');
        for (const mapped of events) this.closing.observe(mapped);
        return { events };
      }
      case 'turn.completed': {
        this._completed = true;
        return { events: [{ type: 'result', subtype: 'success', is_error: false }] };
      }
      case 'turn.failed':
      case 'error': {
        const message = failureMessage(event);
        this._failure = message;
        return { events: [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: message }] };
      }
      default:
        // `turn.started`, `item.updated` (a command's output growing): the
        // room learns the same from the started/completed pair.
        return { events: [] };
    }
  }

  private item(item: CodexItem | null, phase: 'started' | 'completed'): AssistantTraceEvent[] {
    if (!item) return [];
    switch (item.type) {
      case 'reasoning':
        return phase === 'completed' && typeof item.text === 'string' && item.text
          ? [assistant([{ type: 'thinking', thinking: item.text }])]
          : [];
      case 'agent_message': {
        if (phase !== 'completed' || typeof item.text !== 'string' || !item.text) return [];
        return [assistant([{ type: 'text', text: item.text }])];
      }
      case 'command_execution':
        return this.tool(item, phase,
          () => ({ name: 'Bash', input: { command: typeof item.command === 'string' ? item.command : '' } }),
          () => ({
            content: typeof item.aggregated_output === 'string' ? item.aggregated_output : '',
            is_error: item.exit_code !== 0 && item.exit_code !== null && item.exit_code !== undefined,
          }));
      case 'mcp_tool_call':
        return this.tool(item, phase,
          () => ({
            name: `mcp__${String(item.server ?? '')}__${String(item.tool ?? '')}`,
            input: item.arguments && typeof item.arguments === 'object' ? (item.arguments as Record<string, unknown>) : {},
          }),
          () => mcpResult(item));
      default:
        return this.tool(item, phase,
          () => ({ name: item.type, input: withoutIdentity(item) }),
          () => ({ content: JSON.stringify(withoutIdentity(item)), is_error: item.status === 'failed' }));
    }
  }

  /**
   * The tool_use / tool_result pair for one item. A completion whose start
   * was never seen opens the card first, so the result has something to
   * attach to.
   */
  private tool(
    item: CodexItem,
    phase: 'started' | 'completed',
    use: () => { name: string; input: Record<string, unknown> },
    result: () => { content: string; is_error: boolean },
  ): AssistantTraceEvent[] {
    const events: AssistantTraceEvent[] = [];
    if (phase === 'started' || !this.opened.has(item.id)) {
      this.opened.add(item.id);
      const { name, input } = use();
      events.push(assistant([{ type: 'tool_use', id: item.id, name, input }]));
    }
    if (phase === 'completed') {
      const { content, is_error } = result();
      events.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: item.id, content, is_error }] } });
    }
    return events;
  }
}

function itemOf(raw: unknown): CodexItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== 'string' || typeof item.type !== 'string') return null;
  return item as CodexItem;
}

function assistant(content: Array<Record<string, unknown>>): AssistantTraceEvent {
  return { type: 'assistant', message: { role: 'assistant', content } };
}

/** The item minus what the card already shows (its id and type are the card's identity). */
function withoutIdentity(item: CodexItem): Record<string, unknown> {
  const { id: _id, type: _type, ...rest } = item;
  return rest;
}

/**
 * An MCP call's outcome as text. The shim answers with MCP `content` text
 * blocks (the tool's JSON result), so those are shown as they are; anything
 * else is stringified. `error` wins, and an `isError` result counts as one.
 */
function mcpResult(item: CodexItem): { content: string; is_error: boolean } {
  if (item.error !== undefined && item.error !== null) {
    const error = item.error as { message?: unknown };
    const message = typeof error === 'string' ? error : typeof error.message === 'string' ? error.message : JSON.stringify(error);
    return { content: message, is_error: true };
  }
  const result = item.result as { content?: unknown; isError?: unknown } | undefined;
  if (result && typeof result === 'object') {
    const texts = Array.isArray(result.content)
      ? (result.content as Array<{ type?: unknown; text?: unknown }>).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string)
      : [];
    return { content: texts.length ? texts.join('\n') : JSON.stringify(result), is_error: result.isError === true };
  }
  return { content: result === undefined ? '' : JSON.stringify(result), is_error: false };
}

function failureMessage(event: { type?: unknown; error?: unknown; message?: unknown }): string {
  if (typeof event.message === 'string' && event.message) return event.message;
  const error = event.error as { message?: unknown } | string | undefined;
  if (typeof error === 'string' && error) return error;
  if (error && typeof error === 'object' && typeof error.message === 'string' && error.message) return error.message;
  return event.type === 'turn.failed' ? 'codex did not complete the turn' : 'codex reported an error';
}
