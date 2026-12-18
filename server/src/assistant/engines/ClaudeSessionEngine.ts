/**
 * ClaudeSessionEngine — a Claude agent answers a chat as a real, resumable
 * `claude` session.
 *
 * One process per conversation, driven in stream-json mode by the same
 * `ClaudeCodeSessionManager` that backs the Claude Code chat surface, and
 * kept alive between turns: the room's memory IS the CLI's own transcript on
 * disk, which is what makes the second question ("what did I just ask?")
 * answerable at all, and what lets a process that died (a restart, a
 * timeout) pick the conversation back up with `--resume`. The room stores
 * the claude session id (`EngineTurn.sessionId` / `rememberSession`); this
 * engine owns everything about the process behind it.
 *
 * The assistant's tools reach the CLI through the stdio MCP shim
 * (`../mcp/stdioBridge.ts`), which forwards every tool call over loopback
 * back into this server, where `TurnRegistry` resolves it to the turn's own
 * `call` — so the service's permission checks, action log, status line and
 * call cap run exactly as they do for `ApiEngine`. Because the process
 * outlives its turns, the shim's environment cannot carry a per-turn token:
 * the engine mints ONE credential per session (a registry lane, keyed by the
 * claude session id), bakes it into the shim's env at spawn, and re-opens
 * the lane for each turn — the credential always names the current turn and
 * resolves to nothing between turns (see `TurnRegistry`).
 *
 * The turn's process is the trace: every stream-json event the CLI emits
 * for this instance — `system`, `assistant` (thinking / text / tool_use),
 * `user` (tool results), `stream_event` deltas, the final `result` — is
 * handed to `turn.emit` as it lands. Only the CLI's own vocabulary goes
 * through; the manager's `runhq:*` bookkeeping (queued / settings / session)
 * is the chat surface's concern, not the room's.
 *
 * Headless means nobody answers a permission prompt. The CLI is spawned with
 * `--permission-prompt-tool stdio`, so every ask reaches the manager, which
 * refuses anything but a question on the spot; a question (`runhq:ask`) is
 * dismissed here the moment it appears. The allowlist (`--allowedTools`) is
 * therefore the whole permission policy: the MCP tools and, inside a
 * project, the web reads.
 *
 * ONE ENGINE PER AGENT, KEPT: the engine remembers the lane and process of
 * every session it opened and serialises turns per process (two people in a
 * room asking at once must not interleave into one CLI turn). An engine
 * built per turn would forget its own sessions and find them "open
 * elsewhere" on the next turn.
 */

import { randomUUID } from 'node:crypto';
import { readFile as fsReadFile } from 'node:fs/promises';
import {
  ClaudeSessionBusyError,
  type ClaudeCodeSessionManager,
  type ClaudeSessionEnd,
  type ClaudeStreamEvent,
} from '../../services/ClaudeCodeSessionManager.js';
import type { ClaudeUserContentBlock } from '../../services/claudeSessions/sessionSettings.js';
import { DEFAULT_HEADLESS_TIMEOUT_MS, READONLY_CLAUDE_TOOLS } from '../../services/headlessCoder.js';
import { ASSISTANT_MCP_SERVER, type TurnLane, type TurnRegistry } from '../mcp/TurnRegistry.js';
import type { AssistantEngine, EngineResult, EngineTurn } from './AssistantEngine.js';
import { ClosingText } from './closingText.js';
import { renderTranscript } from './transcript.js';

/**
 * Claude built-ins the agent gets on top of the read-only allowlist when it
 * runs inside a project: the operator answers questions about the product
 * and its market, which sometimes means reading a docs page or checking what
 * a competitor ships. Both are permission-gated in the CLI, so they are
 * pre-approved as well as made available — an available tool nobody may
 * approve is one the model can only be told "no" about.
 */
export const CHAT_CLAUDE_WEB_TOOLS = ['WebSearch', 'WebFetch'] as const;

/** What the engine needs from the session manager — narrow so a test can fake it with an EventEmitter. */
export interface ClaudeSessionManagerPort extends Pick<
  ClaudeCodeSessionManager,
  'createSession' | 'getSession' | 'liveInstanceFor' | 'write' | 'close' | 'answerAsk'
> {
  on(event: 'event', listener: (instanceId: string, event: ClaudeStreamEvent) => void): unknown;
  on(event: 'exit', listener: (instanceId: string, end: ClaudeSessionEnd) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(event: 'event' | 'exit', listener: (...args: any[]) => void): unknown;
}

export interface ClaudeSessionEngineDeps {
  manager: ClaudeSessionManagerPort;
  /** The agent the sessions belong to — the manager keys its sessions by it. */
  agentId: string;
  /** Model override; null for the CLI's default. */
  model: string | null;
  registry: TurnRegistry;
  /** http://127.0.0.1:<port> — where the shim calls back. */
  serverUrl: string;
  /** Absolute path of the compiled shim (dist/assistant/mcp/stdioBridge.js). */
  shimPath: string;
  /** The workspace data dir — cwd when the turn has no project. */
  fallbackCwd: string;
  /** How long one turn may take before its process is ended. */
  timeoutMs?: number;
  /** Reads an attachment's bytes; a seam for tests. */
  readFile?: (path: string) => Promise<Buffer>;
  /** Mints a claude session id; a seam for tests. */
  newSessionId?: () => string;
}

/** A session this engine opened: the process, and the credential baked into its shim. */
interface OpenSession {
  claudeSessionId: string;
  instanceId: string;
  lane: TurnLane;
  /** True when this process was started with `--resume` and has not reported `system/init` yet. */
  resumedUnproven: boolean;
}

/**
 * A resumed process died before it ever initialised: the stored conversation
 * is not on this machine any more (a rebuilt workspace, a moved project).
 * Internal — the engine answers it by starting the room over, once.
 */
class UnresumableSessionError extends Error {
  constructor(readonly claudeSessionId: string, detail: string) {
    super(`Claude session ${claudeSessionId} could not be resumed: ${detail}`);
    this.name = 'UnresumableSessionError';
  }
}

export class ClaudeSessionEngine implements AssistantEngine {
  readonly kind = 'claude' as const;
  /** By claude session id. */
  private readonly sessions = new Map<string, OpenSession>();
  /** By instance id: the tail of the turns queued on that process. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly readFile: (path: string) => Promise<Buffer>;
  private readonly newSessionId: () => string;

  constructor(private readonly deps: ClaudeSessionEngineDeps) {
    this.readFile = deps.readFile ?? ((path) => fsReadFile(path));
    this.newSessionId = deps.newSessionId ?? randomUUID;
    // A process that ends — on its own or because a turn ended it — takes
    // its lane with it: the next turn resumes the conversation in a new
    // process under a new credential. The exited record is closed too, so
    // the manager's per-agent listing does not fill with dead chat sessions.
    deps.manager.on('exit', (instanceId: string) => {
      const session = this.sessionOf(instanceId);
      if (!session) return;
      this.sessions.delete(session.claudeSessionId);
      void deps.manager.close(instanceId, 'chat session ended');
    });
  }

  async run(turn: EngineTurn): Promise<EngineResult> {
    if (!turn.unattended) return this.runOn(turn, []);
    // An unattended turn starts a conversation nothing will ever resume
    // (R94): it owns the processes IT attaches — recorded per turn, never
    // "whatever the engine spawned meanwhile", since the engine serves every
    // room of the agent (R134) — and ends them when the turn ends: answered,
    // failed, timed out or cancelled (R103).
    const owned: OpenSession[] = [];
    try {
      return await this.runOn(turn, owned);
    } finally {
      for (const session of owned) {
        if (this.sessions.get(session.claudeSessionId) === session) this.sessions.delete(session.claudeSessionId);
        void this.deps.manager.close(session.instanceId, 'unattended turn ended');
      }
    }
  }

  /** `owned` collects the processes this turn attaches (an unattended turn ends them). */
  private async runOn(turn: EngineTurn, owned: OpenSession[]): Promise<EngineResult> {
    const cwd = turn.cwd ?? this.deps.fallbackCwd;
    let session = this.attach(turn, cwd, { fresh: false });
    owned.push(session);
    try {
      return await this.serialized(session.instanceId, () => this.exchange(turn, session));
    } catch (err) {
      if (!(err instanceof UnresumableSessionError)) throw err;
      // The stored conversation is gone. Its process is dead (that is how we
      // know), so start the room over: a new conversation under a new id the
      // room remembers from here on. Once — a fresh session that also fails
      // is a real failure, reported as such.
      this.sessions.delete(session.claudeSessionId);
      void this.deps.manager.close(session.instanceId, 'conversation not found');
      session = this.attach(turn, cwd, { fresh: true });
      owned.push(session);
      return await this.serialized(session.instanceId, () => this.exchange(turn, session));
    }
  }

  /**
   * The process this turn runs on: the one already open for the room's
   * conversation, else a new process that resumes it (or, with `fresh` or no
   * stored id, starts one). The lane is minted with the process because the
   * shim's environment is fixed at spawn.
   */
  private attach(turn: EngineTurn, cwd: string, opts: { fresh: boolean }): OpenSession {
    const { manager, registry, agentId, model, serverUrl, shimPath } = this.deps;
    const stored = opts.fresh ? null : turn.sessionId;
    if (stored) {
      const open = this.sessions.get(stored);
      if (open) {
        const info = manager.getSession(open.instanceId);
        if (info && !info.exited) return open;
        // Ended without our exit listener catching it (a closed record): forget and respawn.
        this.sessions.delete(stored);
      }
      // A conversation may have ONE writer. If another surface (a Claude Code
      // tab a user opened on this session id) holds it, its shim env is not
      // ours to reach into — the turn cannot run there.
      const holder = manager.liveInstanceFor(cwd, stored);
      if (holder) throw new Error(`This chat's Claude session is open elsewhere (${holder}); close it there to keep chatting here.`);
    }
    const webTools = turn.cwd !== null && !turn.unattended;
    const claudeSessionId = stored ?? this.newSessionId();
    const lane = registry.mintLane(claudeSessionId);
    let instanceId: string;
    try {
      instanceId = manager.createSession(agentId, {
        callSource: 'assistant',
        cwd,
        // A fresh conversation is pinned to an id minted HERE so the lane's
        // handle (and the room's memory of it) exists before the process does.
        ...(stored ? { resumeSessionId: stored } : { sessionId: claudeSessionId }),
        label: 'Chat',
        mcpServers: {
          [ASSISTANT_MCP_SERVER]: {
            command: process.execPath,
            args: [shimPath],
            env: {
              RUNHQ_ASSISTANT_URL: serverUrl,
              RUNHQ_ASSISTANT_TURN: lane.handle,
              RUNHQ_ASSISTANT_TOKEN: lane.token,
            },
          },
        },
        // Fixed for the life of the process: the persona and the operator
        // layer do not move within a conversation; what moves (the situation
        // block) is in the message.
        appendSystemPrompt: turn.system,
        // Web content is outsider text with no door to pass through (R104):
        // an unattended turn gets no web tool, listed nowhere and refused.
        allowedTools: [`mcp__${ASSISTANT_MCP_SERVER}`, ...(webTools ? CHAT_CLAUDE_WEB_TOOLS : [])],
        ...(turn.unattended ? { disallowedTools: [...CHAT_CLAUDE_WEB_TOOLS] } : {}),
        // Without a project there is no tree worth reading: the fallback cwd
        // is the workspace data dir, and a read-only allowlist there would
        // only invite the model to grep SQLite files and logs. The assistant's
        // own tools still arrive over MCP, independent of this list.
        tools: turn.cwd ? [...READONLY_CLAUDE_TOOLS, ...(webTools ? CHAT_CLAUDE_WEB_TOOLS : [])] : [],
        model: model ?? undefined,
        permissionMode: 'default',
        // The room's agent is never handed Bypass: its refusals are what keep
        // an unattended turn inside the tools listed above.
        bypassPermissionsSwitchable: false,
      });
    } catch (err) {
      if (err instanceof ClaudeSessionBusyError) {
        throw new Error(`This chat's Claude session is open elsewhere (${err.instanceId}); close it there to keep chatting here.`);
      }
      throw err;
    }
    const session: OpenSession = { claudeSessionId, instanceId, lane, resumedUnproven: stored !== null };
    this.sessions.set(claudeSessionId, session);
    // Remembered as soon as the process exists, not when the turn succeeds:
    // the conversation is the room's from its first word, and a turn that
    // fails halfway still left it on disk for the next one to resume.
    if (claudeSessionId !== turn.sessionId) turn.rememberSession(claudeSessionId);
    return session;
  }

  /** One turn on a live process: send the user turn, forward the stream, settle on `result`. */
  private async exchange(turn: EngineTurn, session: OpenSession): Promise<EngineResult> {
    const { manager, registry } = this.deps;
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;
    const { instanceId, lane } = session;
    // The attachments are read before anything is subscribed or sent, so a
    // missing file fails the turn before the CLI has been told anything.
    const content = await this.userContent(turn);
    registry.open(turn, lane);

    return new Promise<EngineResult>((resolve, reject) => {
      let settled = false;
      let sawInit = false;
      const closing = new ClosingText();
      /** The manager's own diagnosis of a dead process (`runhq:error` / `runhq:auth_required`). */
      let diagnosis: string | null = null;
      let authRequired = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        manager.off('event', onEvent);
        manager.off('exit', onExit);
        turn.signal.removeEventListener('abort', onAbort);
        // Between turns the credential must resolve to nothing: an idle CLI
        // that calls back late gets a 401, not the next turn's `call`.
        registry.close(lane.handle);
      };
      const settle = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        outcome();
      };
      /** A turn that must not go on takes its process with it; the next turn resumes from disk. */
      const endProcess = (reason: string): void => {
        this.sessions.delete(session.claudeSessionId);
        void manager.close(instanceId, reason);
      };
      /**
       * A process started with `--resume` that reports an error before
       * `system/init` had nothing to resume: the stored conversation is not
       * on this machine (the CLI says "No conversation found"). A login
       * failure looks the same from here except for the manager's
       * classification, and is reported as itself.
       */
      const unresumable = (): boolean => session.resumedUnproven && !sawInit && !authRequired;

      const onEvent = (id: string, event: ClaudeStreamEvent): void => {
        if (id !== instanceId || settled) return;
        if (event.type.startsWith('runhq:')) {
          this.onSynthetic(instanceId, event, (message, auth) => { diagnosis = message; authRequired = auth; });
          return;
        }
        turn.emit(event);
        closing.observe(event);
        if (event.type === 'system' && event.subtype === 'init') {
          sawInit = true;
          session.resumedUnproven = false;
        }
        if (event.type !== 'result') return;
        if (event.is_error) {
          const detail = resultErrorText(event) || diagnosis || 'Claude Code reported an error';
          settle(() => reject(unresumable() ? new UnresumableSessionError(session.claudeSessionId, detail) : new Error(detail)));
          return;
        }
        settle(() => resolve({ reply: replyOf(event, closing.text) }));
      };
      const onExit = (id: string, end: ClaudeSessionEnd): void => {
        if (id !== instanceId) return;
        const detail = diagnosis || end.stderr || `exit ${end.code ?? end.signal ?? 'unknown'}`;
        settle(() => reject(unresumable()
          ? new UnresumableSessionError(session.claudeSessionId, detail)
          : new Error(`Claude Code exited before answering: ${detail}`)));
      };
      const onAbort = (): void => settle(() => {
        endProcess('turn cancelled');
        reject(new Error('The turn was cancelled'));
      });
      const timer = setTimeout(() => settle(() => {
        endProcess('turn timed out');
        reject(new Error(`Claude Code did not finish within ${Math.round(timeoutMs / 1000)}s`));
      }), timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      manager.on('event', onEvent);
      manager.on('exit', onExit);
      turn.signal.addEventListener('abort', onAbort, { once: true });
      if (turn.signal.aborted) {
        onAbort();
        return;
      }
      if (!manager.write(instanceId, content)) {
        settle(() => reject(new Error('Claude Code is not accepting input')));
      }
    });
  }

  /**
   * The manager's synthetic events: a question is dismissed (there is no one
   * in a room turn to answer it, and the CLI would wait forever), and a
   * diagnosis of a dying process is kept for the error the turn ends with.
   */
  private onSynthetic(instanceId: string, event: ClaudeStreamEvent, diagnose: (message: string, authRequired: boolean) => void): void {
    if (event.type === 'runhq:ask' && typeof event.toolUseId === 'string') {
      this.deps.manager.answerAsk(instanceId, event.toolUseId, 'dismiss');
      return;
    }
    if ((event.type === 'runhq:error' || event.type === 'runhq:auth_required') && typeof event.message === 'string') {
      diagnose(event.message, event.type === 'runhq:auth_required');
    }
  }

  /** The user turn: the rendered window, then the attached images as base64 blocks. */
  private async userContent(turn: EngineTurn): Promise<ClaudeUserContentBlock[]> {
    const blocks: ClaudeUserContentBlock[] = [{ type: 'text', text: renderTranscript(turn.messages) }];
    for (const image of turn.attachments) {
      const data = (await this.readFile(image.path)).toString('base64');
      blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data } });
    }
    return blocks;
  }

  /** Runs `task` after every turn already queued on the process. */
  private serialized<T>(instanceId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(instanceId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const done = next.then(() => undefined, () => undefined);
    this.queues.set(instanceId, done);
    void done.then(() => {
      if (this.queues.get(instanceId) === done) this.queues.delete(instanceId);
    });
    return next;
  }

  private sessionOf(instanceId: string): OpenSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.instanceId === instanceId) return session;
    }
    return undefined;
  }
}

/**
 * The reply: the turn's closing text (`ClosingText`) — what the room saw
 * stream — falling back to the envelope's own `result` (the CLI's account of
 * the final answer) when the turn closed on no text block.
 */
function replyOf(result: ClaudeStreamEvent, closingText: string): string {
  if (closingText) return closingText;
  return typeof result.result === 'string' ? result.result.trim() : '';
}

/** What an error `result` says went wrong, in the CLI's words. */
function resultErrorText(result: ClaudeStreamEvent): string {
  if (typeof result.result === 'string' && result.result.trim()) return result.result.trim();
  if (Array.isArray(result.errors)) {
    const lines = result.errors.filter((e): e is string => typeof e === 'string' && e.trim() !== '');
    if (lines.length) return lines.join('; ');
  }
  return '';
}
