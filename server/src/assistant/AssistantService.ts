/**
 * AssistantService — one chat turn, run as one of the server's own agents.
 *
 * A turn starts from one of two places:
 *
 *  - the chat dock's assistant view (`assistant:send`): the user's private
 *    transcript (AssistantStore) is the conversation; the reply goes back to
 *    that user's sockets and into the transcript;
 *  - a `/agent …` command in a chat room (`chat:send`): the room's recent
 *    messages are the conversation; the reply is posted INTO the room AS the
 *    agent (the AgentEntity is the message's author), so everyone sees what
 *    was asked and done and who did it;
 *  - a chat AUTOMATION firing (`runUnattendedTurn`): the same room turn, with
 *    nobody at the keyboard. It runs as the person who armed the automation,
 *    its actions run here instead of in a browser
 *    (`UnattendedActionExecutor`), and the chat is the log — the cause, the
 *    reply and every action land in the room for the next person to read.
 *
 * Either way the turn is the same: system prompt (prompt.ts, written as the
 * agent) + messages + tool definitions go to an AssistantEngine (`engineFor`
 * resolves the chat's agent and its engine: the metered API loop, or a coder
 * CLI) together with ONE way to run a tool —
 * `EngineTurn.call`, implemented here so that a server tool runs here, a
 * client tool runs in the requester's browser through the ClientToolBridge,
 * and either way the action is recorded, the status line moves and the call
 * cap holds, whichever engine asked. Every tool run is an AssistantAction on
 * the reply so the UI can show "Created task · Opened Todo" without trusting
 * the prose.
 *
 * A room turn shows its work as it happens: every stream-json event the
 * engine emits (`EngineTurn.emit`) is numbered and persisted (TurnTraceStore)
 * and broadcast to the room as `assistant:trace`, and `assistant:trace_end`
 * closes it whether the turn succeeded or failed. The images a user attached
 * to the messages the turn answers are read from the chat upload dir and
 * handed to the engine as attachments; the transcript shows `[image]` where
 * they were.
 *
 * Failures never reach the socket as errors: a credit limit, a proxy outage
 * or a timeout becomes an assistant message that says what happened.
 *
 * One turn per user at a time, and one per room. A second send while one runs
 * is answered with `assistant:status { status: 'busy' }` — the dock disables
 * its composer while a turn is in flight, so the user lock only guards a
 * second tab; the room lock is what keeps a scheduled run and a person from
 * resuming the same engine session at once.
 */

import {
  ASSISTANT_UNATTENDED_TOOL_NAMES,
  UNATTENDED_TOOL_REFUSAL,
  assistantSurfaceProjectId,
  parseAssistantSurface,
  type AssistantAction,
  type AssistantChatMetadata,
  type AssistantContext,
  type AssistantMessage,
  type AssistantServerMessage,
  type AssistantTraceEvent,
  type AssistantTurnStatus,
  type ChatChannelMessage,
} from '@runhq/server-protocol';
import { CreditLimitError, type Message } from '@runhq/server-runtime';
import { ids } from '@runhq/server-shared';
import { NoChatAgentError, type ChatAgent } from './AgentOptions.js';
import { NoModelProviderError } from '../services/modelProvider/ModelProvider.js';
import type { AssistantStore } from './AssistantStore.js';
import type { AssistantCaller, AssistantToolRegistry } from './AssistantToolRegistry.js';
import { isMemberAuthored, transcriptLine } from './AssistantToolRegistry.js';
import { parseUploadMarkers } from './chatUploads.js';
import type { ClientToolBridge } from './ClientToolBridge.js';
import type { UnattendedActionExecutor } from './UnattendedActionExecutor.js';
import type { TurnTraceStore } from './TurnTraceStore.js';
import { TOO_MANY_STEPS, type AssistantEngine, type EngineTurn, type ToolOutcome, type TurnImage } from './engines/AssistantEngine.js';
import { buildSystemPrompt } from './prompt.js';

/**
 * The ApiEngine's round allowance: model calls per turn beyond the first.
 * Sized for an analysis (readiness → metrics → a few module reads → the
 * reply), not just an operator errand; MAX_TOOL_CALLS bounds the total.
 */
export const MAX_TOOL_ROUNDS = 24;
/**
 * Tool calls per turn, whichever engine asks. A coder CLI has no round cap
 * of its own, so this is what stops one that loops on a failing tool.
 */
export const MAX_TOOL_CALLS = 60;
/** How much of a private transcript the model sees. */
export const HISTORY_WINDOW = 40;
/** How much of a room the model sees on a `/agent` command. */
export const ROOM_WINDOW = 40;
/**
 * Images per turn. The turn's input is the messages since the agent last
 * spoke; a paste-storm beyond this is the oldest dropped, and the transcript
 * still says `[image]` for each.
 */
export const MAX_TURN_IMAGES = 6;

/**
 * What an action gets back in an unattended turn on a deployment that wired
 * no executor. Distinct from `UNATTENDED_TOOL_REFUSAL` on purpose: that one
 * says "this action needs a person", which would be a lie here — the action
 * is a fine one, this build simply cannot run it without a browser.
 */
export const NO_UNATTENDED_EXECUTOR =
  'This turn is running unattended and this workspace has no server-side executor for actions, so nothing was done. ' +
  'Say what you would have done and leave it for someone to pick up in the chat.';

/**
 * The token a turn's MODEL calls are attributed with: the attended person's
 * own session, and null for an unattended turn.
 */
export function modelCallToken(requester: AssistantRequester): string | null {
  return requester.clientId === null ? null : requester.authToken;
}

/**
 * The socket a turn came from — where client tools run and where status goes.
 *
 * `clientId` is null for an UNATTENDED turn: a chat automation fired (a
 * trigger, a schedule) and there is nobody at a keyboard. Such a turn still
 * acts as a person — the one who armed the automation — but its actions run
 * on this server (`UnattendedActionExecutor`) instead of in a browser, and
 * the status line has no socket to move.
 */
export interface AssistantRequester extends AssistantCaller {
  clientId: string | null;
  /**
   * The requester's own session token, for module reads and the brief. Null
   * unattended. Model calls use `modelCallToken`, never this directly.
   */
  authToken: string | null;
}

/**
 * `context` on both kinds is what the requester had on screen when they sent
 * the message — the chat sidebar's "Viewing:" line. A room turn has one too:
 * the dock's agent chats ARE rooms, so dropping it there would leave every
 * dock message blind to the page it was sent from.
 */
export type AssistantTurnSource =
  | { kind: 'direct'; context?: AssistantContext | null }
  | { kind: 'room'; channelId: string; context?: AssistantContext | null };

export interface AssistantTurnRequest {
  requester: AssistantRequester;
  source: AssistantTurnSource;
  /** What the user typed (the instruction after `/agent`, or the dock message). */
  text: string;
}

/**
 * The agent a turn runs as and the engine it runs on, resolved from the
 * chat's stored agent choice (`AgentOptions.resolve`), and what the service
 * needs to know around them.
 */
export interface ResolvedEngine {
  engine: AssistantEngine;
  /** The agent that answers: its name and persona shape the prompt, its id and name author the reply. */
  agent: ChatAgent;
  /** Why the chat's choice did not answer as declared; opens the reply when non-null. */
  note: string | null;
  /** The project folder the turn is about (a coder engine runs there); null when there is none. */
  cwd: string | null;
}

export interface AssistantServiceDeps {
  serverId: string;
  serverName: () => string;
  /** The engine for this turn — built per request so model calls carry the requester's token. */
  engineFor: (request: AssistantTurnRequest) => Promise<ResolvedEngine>;
  tools: AssistantToolRegistry;
  /** The MODULES block of the system prompt — the modules' own `describe` text, rendered once per turn. */
  moduleDescriptions: () => string;
  /**
   * The PROJECT block: where the project in context stands right now
   * (`buildProjectBrief`). Awaited before every turn's prompt is built, so
   * the agent opens informed rather than spending a tool round on the
   * numbers. Optional — a deployment that does not wire one simply keeps the
   * old, briefless prompt.
   */
  projectBrief?: (request: { projectId: string; caller: AssistantCaller; authToken: string | null; unattended: boolean }) => Promise<string | null>;
  bridge: ClientToolBridge;
  /**
   * Where an ACTION runs when the turn has no browser to run it in. Absent on
   * a deployment that never fires an automation — then an unattended turn can
   * still read and still talk, and an action says so rather than pretending.
   */
  unattended?: UnattendedActionExecutor;
  store: AssistantStore;
  /** Where a room turn's trace is kept (and numbered) before it is broadcast. */
  traces: TurnTraceStore;
  /** The room reads a `/agent` turn needs. */
  room: {
    get: (channelId: string) => { id: string; name: string; projectId: string | null; assistantSessionId: string | null } | null | undefined;
    recentMessages: (channelId: string, limit: number) => ChatChannelMessage[];
    memberName: (userId: string) => string | undefined;
    /** Persist + broadcast the reply into the room, authored by `agent`. */
    post: (channelId: string, agent: Pick<ChatAgent, 'id' | 'name'>, content: string, metadata: Record<string, unknown>) => void;
    /** The typing indicator, shown as `agent`; `false` clears it. */
    typing: (channelId: string, agent: Pick<ChatAgent, 'id' | 'name'>, typing: boolean) => void;
    /** One numbered event of a running turn, to everyone viewing the room (`assistant:trace`). */
    trace: (channelId: string, trace: { turnId: string; agentId: string; seq: number; event: AssistantTraceEvent }) => void;
    /** The turn is over — success or failure — and no more events follow (`assistant:trace_end`). */
    traceEnd: (channelId: string, turnId: string) => void;
    /**
     * A turn took this room (`true`) or let it go (`false`) — exactly when
     * `isChannelBusy` flips, so the chat's activity (`ChatActivityHub`) is
     * the lock itself, not a guess from the trace. Optional: a deployment
     * with no activity count simply never hears.
     */
    working?: (channelId: string, working: boolean) => void;
    /** Store the engine's resumable conversation on the room (`Channel.assistantSessionId`) for its next turn. */
    rememberSession: (channelId: string, sessionId: string) => void;
    /** The image behind an upload marker of this room, or null when it is not an image or is gone. */
    resolveUpload: (channelId: string, filename: string) => TurnImage | null;
  };
  isAdmin: (caller: AssistantCaller) => boolean;
  /**
   * Is this user the server's owner? An ATTENDED turn is told by the socket
   * that authenticated it; an unattended one has no socket, so the identity
   * the automation was armed with is rebuilt here — every permission check
   * that already exists then applies to the person who armed it. Absent means
   * nobody is taken for the owner, which is the safe reading.
   */
  isOwner?: (userId: string) => boolean;
  /** Deliver to every socket of a user (direct turns). */
  sendToUser: (userId: string, message: AssistantServerMessage) => void;
  now?: () => Date;
}

export interface AssistantTurnResult {
  turnId: string;
  status: 'done' | 'error' | 'busy';
  reply: string | null;
  actions: AssistantAction[];
}

export class AssistantService {
  /**
   * Who has a turn in flight, in two keyings, because a turn now has two
   * things it can collide with.
   *
   *  - by USER: one attended turn per person, which is what stops a second
   *    tab. An unattended turn is NOT in here: it acts as the person who
   *    armed the automation, and that person must not find their own chat
   *    refusing them because something they scheduled is running.
   *  - by CHANNEL: one turn per room, held by every room turn, attended or
   *    not. Two turns in one room would resume the same engine session twice
   *    and fork it (`rememberSession` writes one id per room), and a fire on
   *    a busy channel is skipped rather than queued — an every-minute cron
   *    with a five-minute turn must not build a backlog.
   */
  private activeTurns = new Map<string, string>(); // userId → turnId
  private activeChannelTurns = new Map<string, { turnId: string; unattended: boolean }>();

  constructor(private deps: AssistantServiceDeps) {}

  /** A client answered a bridged tool call. */
  resolveClientTool(turnId: string, toolUseId: string, ok: boolean, result: unknown): boolean {
    return this.deps.bridge.resolve(turnId, toolUseId, { ok, result });
  }

  isBusy(userId: string): boolean {
    return this.activeTurns.has(userId);
  }

  /** Is a turn — anyone's, attended or not — already running in this chat? */
  isChannelBusy(channelId: string): boolean {
    return this.activeChannelTurns.has(channelId);
  }

  /** Waiting for a room's current turn to end: resolved when it has (at once when none runs). */
  private channelIdleWaiters = new Map<string, Array<() => void>>();

  /** Resolves when this chat's current turn has ended — at once when none runs (R100: a busy fire's one retry). */
  whenChannelIdle(channelId: string): Promise<void> {
    if (!this.activeChannelTurns.has(channelId)) return Promise.resolve();
    return new Promise((resolve) => {
      const waiting = this.channelIdleWaiters.get(channelId) ?? [];
      waiting.push(resolve);
      this.channelIdleWaiters.set(channelId, waiting);
    });
  }

  /**
   * Run a turn in a chat with nobody watching: a chat automation fired.
   *
   * It is an ordinary ROOM turn in the ways that show — the trace streams
   * into the room, the reply is posted there as the agent — but its context
   * is built from trusted parts (R94): a FRESH engine session the engine owns
   * and ends with the turn (R103), never the room's resumed one, only the
   * room's member-authored lines, and no web tools (R104). Who asked: no
   * socket (`clientId: null`), no session token — so a cloud module reads
   * nothing and says so — and the identity of the person who armed the
   * automation, so every permission check applies to them rather than to the
   * server.
   *
   * A channel already running a turn is answered `busy` and nothing is
   * started; the caller records the skip and leaves a one-shot armed.
   */
  runUnattendedTurn(req: { channelId: string; text: string; actor: { userId: string; userName: string } }): Promise<AssistantTurnResult> {
    return this.runTurn({
      requester: {
        clientId: null,
        authToken: null,
        userId: req.actor.userId,
        userName: req.actor.userName,
        isOwner: this.deps.isOwner?.(req.actor.userId) ?? false,
      },
      source: { kind: 'room', channelId: req.channelId },
      text: req.text,
    });
  }

  async runTurn(incoming: AssistantTurnRequest): Promise<AssistantTurnResult> {
    const { requester, source } = incoming;
    const turnId = ids.chatMsg();
    const unattended = requester.clientId === null;
    const channelId = source.kind === 'room' ? source.channelId : null;
    const busy = this.busyReason(requester, channelId);
    if (busy) {
      this.status(incoming, turnId, 'busy', busy);
      return { turnId, status: 'busy', reply: null, actions: [] };
    }
    if (!unattended) this.activeTurns.set(requester.userId, turnId);
    if (channelId) {
      this.activeChannelTurns.set(channelId, { turnId, unattended });
      this.deps.room.working?.(channelId, true);
    }
    const actions: AssistantAction[] = [];
    // Aborted once the turn is over: anything an engine left running (a CLI
    // mid-thought) has no turn to report into any more.
    const abort = new AbortController();
    // Who answers. Known before anything is shown, because the typing
    // indicator and the room reply are both attributed to the agent; when
    // resolution itself fails (no agents) the failure is still delivered
    // and, in a room, delivered as nobody in particular.
    let resolved: ResolvedEngine | null = null;
    const request = incoming;
    try {
      const text = request.text.trim();
      // A direct turn is part of a transcript: echo + persist the user message
      // first so the dock (every tab of it) shows the question before the
      // status line starts moving.
      if (source.kind === 'direct') {
        const userMessage = this.deps.store.append(requester.userId, 'user', text);
        this.deps.sendToUser(requester.userId, { type: 'assistant:message', message: userMessage });
      }
      resolved = await this.deps.engineFor(request);
      if (source.kind === 'room') this.deps.room.typing(source.channelId, author(resolved.agent), true);
      this.status(request, turnId, 'thinking');

      const reply = await this.loop(request, resolved, turnId, actions, abort.signal);
      this.deliver(request, resolved.agent, turnId, reply, actions);
      this.status(request, turnId, 'done');
      return { turnId, status: 'done', reply, actions };
    } catch (err) {
      const reply = explainFailure(err);
      console.error('[AssistantService] turn failed', { turnId, userId: requester.userId }, err);
      // The trace closes the way the CLI closes a failed turn — an error
      // `result` carrying the reason — so a viewer of the room's trace reads
      // why it stopped, not just that it did. A turn whose engine never
      // resolved has no agent to attribute a trace to.
      if (resolved) {
        this.roomSeams(request, resolved, turnId).emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: reply });
      }
      this.deliver(request, resolved?.agent ?? null, turnId, reply, actions);
      this.status(request, turnId, 'error', reply);
      return { turnId, status: 'error', reply, actions };
    } finally {
      abort.abort();
      if (source.kind === 'room' && resolved) {
        this.deps.room.typing(source.channelId, author(resolved.agent), false);
        // Closes the live trace after the reply is in the room, so a viewer
        // never sees the pending block vanish before the answer is there.
        this.deps.room.traceEnd(source.channelId, turnId);
      }
      // Only the locks THIS turn took: a turn refused as busy never reached
      // here, but a release keyed on nothing but the id cannot free a lock
      // another turn is holding either.
      if (this.activeTurns.get(requester.userId) === turnId) this.activeTurns.delete(requester.userId);
      if (channelId && this.activeChannelTurns.get(channelId)?.turnId === turnId) {
        this.activeChannelTurns.delete(channelId);
        this.deps.room.working?.(channelId, false);
        const waiting = this.channelIdleWaiters.get(channelId);
        this.channelIdleWaiters.delete(channelId);
        for (const resolve of waiting ?? []) resolve();
      }
    }
  }

  // ---------------------------------------------------------------------------

  /**
   * Why this turn cannot start now, in the words the asker gets — or null to
   * go ahead. The CHANNEL is checked first: when both locks are held, what a
   * person most needs to know is what is happening in the chat in front of
   * them, and "the agent is finishing a scheduled run" is the answer that
   * explains a chat that answers nobody.
   */
  private busyReason(requester: AssistantRequester, channelId: string | null): string | null {
    const holder = channelId ? this.activeChannelTurns.get(channelId) : undefined;
    if (holder) {
      return holder.unattended
        ? 'The agent is finishing a scheduled run in this chat — your message will have to wait for it'
        : 'Still working on the previous message in this chat';
    }
    if (requester.clientId !== null && this.activeTurns.has(requester.userId)) return 'Still working on your previous message';
    return null;
  }

  private async loop(request: AssistantTurnRequest, resolved: ResolvedEngine, turnId: string, actions: AssistantAction[], signal: AbortSignal): Promise<string> {
    const { messages, attachments } = this.initialMessages(request);
    const turn: EngineTurn = {
      turnId,
      system: await this.systemPrompt(request, resolved),
      messages,
      // Unattended, the model is offered only the actions that run without a
      // browser — it can never pick `navigate` in a turn with nothing to
      // navigate. The call-time refusal below stays as the second gate: a
      // coder CLI resuming a session can replay a tool name from an older,
      // attended turn.
      tools: this.deps.tools.definitions({ unattended: request.requester.clientId === null }),
      call: this.toolCaller(request, turnId, actions),
      ...this.roomSeams(request, resolved, turnId),
      attachments,
      cwd: resolved.cwd,
      unattended: request.requester.clientId === null,
      signal,
    };
    const { reply } = await resolved.engine.run(turn);
    // An engine that ended without a word still did things (or nothing):
    // the action log is the reply then.
    const body = reply || summarizeActions(actions);
    // A fallback is never silent: the reader chose an agent and gets told,
    // first thing, who actually answered and how.
    return resolved.note ? `*${resolved.note}*\n\n${body}` : body;
  }

  /**
   * `EngineTurn.call` for one turn. The engine sees a tool name and input;
   * this runs it where it lives, records the action, moves the status line
   * and stops answering once the turn has used its call allowance.
   */
  private toolCaller(request: AssistantTurnRequest, turnId: string, actions: AssistantAction[]): EngineTurn['call'] {
    let calls = 0;
    return async (name, input) => {
      if (calls >= MAX_TOOL_CALLS) return { ok: false, result: { error: TOO_MANY_STEPS } };
      calls += 1;
      this.status(request, turnId, 'tool', this.toolLabel(name));
      // The bridge matches a client's answer on (turnId, toolUseId); the id
      // is minted here because an engine's own ids (a model's tool_use id, an
      // MCP request id) never reach this side.
      const outcome = await this.runTool(request, turnId, `call-${calls}`, name, input);
      actions.push(outcome.action);
      return { ok: outcome.ok, result: outcome.result };
    };
  }

  private async runTool(
    request: AssistantTurnRequest,
    turnId: string,
    toolUseId: string,
    name: string,
    input: Record<string, unknown>,
  ): Promise<ToolOutcome & { action: AssistantAction }> {
    const { requester, source } = request;
    if (this.deps.tools.isServerTool(name)) {
      const channelId = source.kind === 'room' ? source.channelId : null;
      const r = await this.deps.tools.runServerTool(name, input, requester, requester.authToken, channelId, requester.clientId === null);
      return { ok: r.ok, result: r.result, action: { tool: name, summary: r.summary, ok: r.ok, ...(this.isRead(name) ? { readOnly: true } : {}), ...(r.ok ? {} : { error: errorOf(r.result) }) } };
    }
    if (this.deps.tools.isClientTool(name)) {
      // An action runs where the turn is: in the browser that asked, or —
      // when nobody asked — on this server, through the service the browser
      // would have reached through the API anyway.
      const r = requester.clientId !== null
        ? await this.deps.bridge.request(requester.clientId, { turnId, toolUseId, name, input })
        : await this.runUnattendedAction(name, input, requester);
      // The executor that did the thing wrote the summary; a result without
      // one (an older client) falls back to what the status line said.
      const label = this.toolLabel(name);
      const summary = r.ok ? summaryOf(r.result) ?? label : `${label} failed`;
      const target = r.ok ? targetOf(r.result) : null;
      return {
        ok: r.ok,
        result: r.result,
        action: {
          tool: name,
          summary,
          ok: r.ok,
          ...(this.isRead(name) ? { readOnly: true } : {}),
          ...(target ? { target } : {}),
          ...(r.ok ? {} : { error: errorOf(r.result) }),
        },
      };
    }
    const error = `Unknown tool ${name}`;
    return { ok: false, result: { error }, action: { tool: name, summary: error, ok: false, error } };
  }

  /**
   * One action of a turn with no browser.
   *
   * A tool outside `ASSISTANT_UNATTENDED_TOOLS` is REFUSED rather than
   * attempted — and refused as a result the model reads, never as a throw, so
   * it says what it would have done and leaves it for a person. This is the
   * second of the two gates: the turn's tool list never offered it, but a
   * coder CLI resuming a session can replay a name from an earlier turn.
   */
  private async runUnattendedAction(name: string, input: Record<string, unknown>, requester: AssistantRequester): Promise<ToolOutcome> {
    if (!ASSISTANT_UNATTENDED_TOOL_NAMES.has(name)) return { ok: false, result: { error: UNATTENDED_TOOL_REFUSAL } };
    const executor = this.deps.unattended;
    if (!executor) return { ok: false, result: { error: NO_UNATTENDED_EXECUTOR } };
    return executor.run(name, input, { actor: { userId: requester.userId, userName: requester.userName } });
  }

  /** Did this tool only READ? The definition's own `readOnlyHint` is the authority. */
  private isRead(name: string): boolean {
    return this.deps.tools.definition(name)?.annotations.readOnlyHint === true;
  }

  /**
   * The parts of an `EngineTurn` that only a room has: the live trace and
   * the remembered conversation. A dock turn has no room to show its work
   * in and no room row to remember a session on — its transcript messages
   * carry no turn id a trace could hang from — so there they are no-ops,
   * and the engine runs the same code either way.
   */
  private roomSeams(request: AssistantTurnRequest, resolved: ResolvedEngine, turnId: string): Pick<EngineTurn, 'emit' | 'sessionId' | 'rememberSession'> {
    const { source } = request;
    if (source.kind !== 'room') {
      return { emit: () => {}, sessionId: null, rememberSession: () => {} };
    }
    const { channelId } = source;
    const agentId = resolved.agent.id;
    // Numbered here — one turn, one counter — so the persisted trace and
    // the broadcast agree on the order, whatever the engine's own pacing.
    // A trace that cannot be written is a view lost, not a turn lost: the
    // engine keeps working and the reply still lands.
    let failed = false;
    const emit = (event: AssistantTraceEvent): void => {
      try {
        const seq = this.deps.traces.append(turnId, channelId, agentId, event);
        this.deps.room.trace(channelId, { turnId, agentId, seq, event });
      } catch (err) {
        if (!failed) console.error('[AssistantService] trace write failed; the turn continues without one', { turnId }, err);
        failed = true;
      }
    };
    // An unattended turn starts a FRESH engine session and never replaces the
    // room's (R94): the room's session holds every raw tool result an
    // attended turn ever read, and its context must be built from trusted
    // parts only.
    if (request.requester.clientId === null) return { emit, sessionId: null, rememberSession: () => {} };
    return {
      emit,
      sessionId: this.deps.room.get(channelId)?.assistantSessionId ?? null,
      rememberSession: (sessionId) => this.deps.room.rememberSession(channelId, sessionId),
    };
  }

  /** What the status line shows while a tool runs — the definition's label. */
  private toolLabel(name: string): string {
    return this.deps.tools.definition(name)?.label ?? `Running ${name}`;
  }

  private async systemPrompt(request: AssistantTurnRequest, resolved: ResolvedEngine): Promise<string> {
    const { requester, source } = request;
    const room = source.kind === 'room' ? this.deps.room.get(source.channelId) : null;
    return buildSystemPrompt({
      serverName: this.deps.serverName(),
      modules: this.deps.moduleDescriptions(),
      requester: { userId: requester.userId, userName: requester.userName, isOwner: requester.isOwner, isAdmin: this.deps.isAdmin(requester) },
      context: source.context ?? null,
      room: room ? { channelId: room.id, name: room.name, projectId: room.projectId } : null,
      brief: await this.projectBrief(request, room?.projectId ?? null),
      agent: resolved.agent,
      engine: resolved.engine.kind,
    });
  }

  /**
   * The project this turn is about, and its brief. The room's own project
   * wins — a `/agent` command in a project room is about that project even
   * if the sender happens to be looking at another page — and the page on
   * screen answers for every other turn, the dock included.
   *
   * A brief that cannot be built is not a turn that fails: the numbers are a
   * convenience, the tools are the authority. The failure is logged and the
   * turn goes on with the prompt it always had.
   */
  private async projectBrief(request: AssistantTurnRequest, roomProjectId: string | null): Promise<string | null> {
    const build = this.deps.projectBrief;
    const projectId = roomProjectId ?? assistantSurfaceProjectId(request.source.context?.view);
    if (!build || !projectId) return null;
    const { requester } = request;
    try {
      return await build({
        projectId,
        caller: { userId: requester.userId, userName: requester.userName, isOwner: requester.isOwner },
        authToken: requester.authToken,
        unattended: requester.clientId === null,
      });
    } catch (err) {
      console.error('[AssistantService] project brief failed; the turn continues without one', { projectId }, err);
      return null;
    }
  }

  /**
   * The conversation the model sees before this turn's tool rounds, and the
   * images that ride along with it.
   */
  private initialMessages(request: AssistantTurnRequest): { messages: Message[]; attachments: TurnImage[] } {
    const { requester, source } = request;
    const text = request.text.trim();
    if (source.kind === 'direct') {
      // The transcript already holds this turn's user message (appended in
      // runTurn), so the window ends with it. The dock has no uploads.
      const history = this.deps.store.list(requester.userId, HISTORY_WINDOW);
      return { messages: foldAdjacent(history.map((m): Message => ({ role: m.role, content: m.content || '(empty)' }))), attachments: [] };
    }
    const all = this.deps.room.recentMessages(source.channelId, ROOM_WINDOW);
    // Unattended, the room is what MEMBERS wrote and nothing else (R94): no
    // agent reply (it may quote what an attended turn read), no automation
    // post, no system line.
    const recent = requester.clientId === null ? all.filter((m) => isMemberAuthored(m, (id) => this.deps.room.memberName(id) !== undefined)) : all;
    const transcript = recent.map((m) => transcriptLine(m, this.deps.room.memberName)).join('\n');
    const instruction = text || 'Assess this room: summarise what was discussed and decided, and say (or do) what should happen next.';
    return {
      messages: [{
        role: 'user',
        content: `Room transcript (oldest first; the last line is the message you are answering):\n${transcript || '(no messages yet)'}\n\n` +
          `Message from ${requester.userName}: ${instruction}`,
      }],
      attachments: this.turnImages(source.channelId, recent),
    };
  }

  /**
   * The images of the turn's own input: those in the messages since the
   * agent last spoke in the room (the last agent-authored message), in
   * order, capped at MAX_TURN_IMAGES (the newest kept — they are what the
   * message being answered is about). Only this room's uploads resolve: a
   * marker pointing at another room's file is text here, never a read.
   */
  private turnImages(channelId: string, recent: ChatChannelMessage[]): TurnImage[] {
    let start = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      if (recent[i].agentChannelId) { start = i + 1; break; }
    }
    const images: TurnImage[] = [];
    for (const message of recent.slice(start)) {
      if (message.deleted) continue;
      for (const marker of parseUploadMarkers(message.content)) {
        if (marker.kind !== 'image' || marker.channelId !== channelId) continue;
        const image = this.deps.room.resolveUpload(channelId, marker.filename);
        if (image) images.push(image);
      }
    }
    return images.slice(-MAX_TURN_IMAGES);
  }

  /**
   * Hand the reply to where the turn came from. `agent` is null only when
   * the turn failed before an agent was resolved; a room then gets nothing
   * posted (there is nobody to post as) and the requester reads the failure
   * on the status line.
   */
  private deliver(request: AssistantTurnRequest, agent: ChatAgent | null, turnId: string, reply: string, actions: AssistantAction[]): void {
    const { requester, source } = request;
    if (source.kind === 'direct') {
      const message = this.deps.store.append(requester.userId, 'assistant', reply, actions);
      this.deps.sendToUser(requester.userId, { type: 'assistant:message', message });
    } else if (agent) {
      const metadata: AssistantChatMetadata = { turnId, actions, agentId: agent.id };
      this.deps.room.post(source.channelId, author(agent), reply, { assistant: metadata });
    }
  }

  /**
   * The status line, to the socket that asked. An unattended turn has none:
   * nobody typed, and pushing "thinking" at the person who armed the
   * automation would move a composer they are not using. What that turn is
   * doing is visible where it belongs — the room's live trace.
   */
  private status(request: AssistantTurnRequest, turnId: string, status: AssistantTurnStatus, label?: string): void {
    if (request.requester.clientId === null) return;
    this.deps.sendToUser(request.requester.userId, { type: 'assistant:status', turnId, status, ...(label ? { label } : {}) });
  }
}

// -----------------------------------------------------------------------------
// helpers
// -----------------------------------------------------------------------------

/** What a room needs of the agent to attribute a message or a typing indicator. */
function author(agent: ChatAgent): Pick<ChatAgent, 'id' | 'name'> {
  return { id: agent.id, name: agent.name };
}

/** Anthropic requires alternating roles; two adjacent same-role messages are merged. */
function foldAdjacent(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last && last.role === m.role && typeof last.content === 'string' && typeof m.content === 'string') {
      last.content = `${last.content}\n\n${m.content}`;
    } else {
      out.push({ ...m });
    }
  }
  // The conversation must open with a user turn.
  while (out.length > 0 && out[0].role !== 'user') out.shift();
  return out;
}

function errorOf(result: unknown): string {
  if (result && typeof result === 'object' && typeof (result as { error?: unknown }).error === 'string') {
    return (result as { error: string }).error;
  }
  return typeof result === 'string' ? result : 'failed';
}

/** The `summary` a client executor put on its result, if it wrote one. */
function summaryOf(result: unknown): string | undefined {
  if (result && typeof result === 'object' && typeof (result as { summary?: unknown }).summary === 'string') {
    return (result as { summary: string }).summary;
  }
  return undefined;
}

/**
 * The surface a client executor said it acted on, narrowed.
 *
 * It arrives from a browser like any other tool result, so it goes through
 * the protocol's own narrowing rather than being trusted — an unknown kind
 * simply means the chip is not a link.
 */
function targetOf(result: unknown): AssistantAction['target'] | null {
  if (!result || typeof result !== 'object') return null;
  return parseAssistantSurface((result as { target?: unknown }).target);
}

/** The reply when the engine ended without one: the action log, or an honest blank. */
function summarizeActions(actions: AssistantAction[]): string {
  if (actions.length === 0) return 'I could not come up with a reply — try rephrasing.';
  return actions.map((a) => `${a.ok ? '✓' : '✗'} ${a.summary}${a.ok ? '' : ` — ${a.error ?? 'failed'}`}`).join('\n');
}

/** How much of a failure's reason the reply carries — one line, not a dump. */
const MAX_REASON_CHARS = 300;

/**
 * A failure the user can read — and one that says WHY. A reply that hides
 * the reason behind "try again" reads as the agent failing silently, and
 * the reason is the only thing a reader can act on or report (ticket
 * 4bc61d2a: an API turn rejected upstream read only "Something went wrong").
 * Never a stack: the message's first line, capped.
 */
export function explainFailure(err: unknown): string {
  // Already written for the reader: it names where to add an agent.
  if (err instanceof NoChatAgentError) return err.message;
  // Also written for the reader: it names the sign-in that lets anyone answer.
  if (err instanceof NoModelProviderError) return err.message;
  if (err instanceof CreditLimitError) {
    // The platform's upstream account is not something the owner can fix;
    // every other code is the workspace owner's billing state.
    if (err.code === 'PLATFORM_CREDITS_EXHAUSTED') {
      return 'I can\'t run right now: the AI service is temporarily unavailable. Nothing to fix on your side — please try again later.';
    }
    // The cloud API's sentence names the cause and the fix — auto-refill
    // paused by a declined card, its monthly limit, no card — with the
    // billing link.
    if (err.code === 'INSUFFICIENT_CREDITS' && err.message) return `I can't run right now. ${err.message}`;
    return 'I can\'t run right now: this workspace is out of AI credit. The owner can add credit in Settings › Billing.';
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/not authenticated|401|403/i.test(message)) {
    return 'I couldn\'t reach the AI service with your session — try reloading the page.';
  }
  return `Something went wrong while I was working on that: ${failureReason(message)}`;
}

/** The reason on one line: the message's first non-blank line, capped, never empty. */
function failureReason(message: string): string {
  const line = message.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const capped = line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS - 1)}…` : line;
  return capped || 'it ended without saying why';
}

export type { AssistantMessage };
export type { AssistantModelClient } from './engines/ApiEngine.js';
