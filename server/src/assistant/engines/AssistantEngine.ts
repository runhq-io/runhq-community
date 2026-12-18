/**
 * AssistantEngine — the model loop behind one assistant turn.
 *
 * `AssistantService` owns everything AROUND the model: the transcript window,
 * the situation block, the per-user lock, status events, persistence and the
 * action log. What it hands an engine is an `EngineTurn`: the prompt, the
 * conversation, the tool definitions, and ONE way to run a tool — `call`,
 * which the service implements so that permission checks, the client bridge,
 * the action record, the status line and the call cap are the same code
 * whichever engine consumed the tools. An engine decides only how the model
 * is driven: the metered API loop (`ApiEngine`) or a coder CLI that reaches
 * `call` over the MCP shim (`ClaudeSessionEngine`, `CodexExecEngine`).
 */

import type { AssistantToolDefinition, AssistantTraceEvent } from '@runhq/server-protocol';
import type { Message } from '@runhq/server-runtime';

/** An image the user attached to the message this turn answers — read from disk by the engine, never by the model. */
export interface TurnImage {
  /** Absolute path under the workspace's chat upload dir. */
  path: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
}

export interface ToolOutcome {
  ok: boolean;
  result: unknown;
}

export interface EngineTurn {
  turnId: string;
  system: string;
  /** The conversation window; the last message is the user's. */
  messages: Message[];
  tools: AssistantToolDefinition[];
  /** Executes a tool, records the action, emits status, enforces the call cap. Never throws. */
  call: (name: string, input: Record<string, unknown>) => Promise<ToolOutcome>;
  /**
   * The turn's process, as it happens: the engine emits every stream-json
   * event it sees (or synthesizes the same shape) and the service persists it
   * and streams it to the room, so viewers watch thinking → tool → result →
   * text instead of waiting on a finished reply.
   */
  emit: (event: AssistantTraceEvent) => void;
  /** Images attached to the message being answered, oldest first. */
  attachments: TurnImage[];
  /** The room's resumable conversation for this engine kind, if one was stored (a claude session id / codex thread id). */
  sessionId: string | null;
  /** Called when the engine started or resumed a conversation the room should remember. */
  rememberSession: (sessionId: string) => void;
  /**
   * A turn nobody is watching (a chat automation fired). The engine starts
   * it fresh, OWNS whatever process it spawns for it and disposes of it when
   * the turn ends, however it ends (R103), and gives it no tool that brings
   * outside content in: no web search or fetch (R104).
   */
  unattended?: boolean;
  /** The project folder the turn is about, if any — coder engines run there. */
  cwd: string | null;
  signal: AbortSignal;
}

export interface EngineResult {
  /**
   * The text the turn closed with, read off its own trace (`ClosingText`):
   * the room draws the trace above the reply and leaves that text out of it.
   */
  reply: string;
}

export interface AssistantEngine {
  readonly kind: 'api' | 'claude' | 'codex';
  run(turn: EngineTurn): Promise<EngineResult>;
}

/**
 * The `error` a `call` returns once the service has stopped accepting calls
 * for this turn. Engines treat it like any other failed tool: report it and
 * finish with what they have.
 */
export const TOO_MANY_STEPS = 'too_many_steps';
