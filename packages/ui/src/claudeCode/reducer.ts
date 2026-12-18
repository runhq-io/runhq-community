/**
 * Pure reducer that folds a Claude Code stream-json event stream into a render
 * model. Shared by the web chat viewport and the React Native pane so both
 * surfaces show the same conversation, and free of React so it is unit testable
 * in isolation.
 *
 * It consumes a single stream that carries two things in the same shape: the
 * conversation as it stood when the process attached (normalized server-side
 * from the CLI's own `.jsonl` transcript and seeded into the replay buffer,
 * closed by a `runhq:history` marker), followed by live
 * `--output-format stream-json` events.
 *
 * That single-source design is deliberate. Fetching history separately and
 * merging it with a live replay buffer double-renders every turn present in
 * both. Here history and live output are one ordered stream, so a conversation
 * typed into a terminal on a laptop and continued from a phone renders once,
 * in order, through one code path.
 *
 * Event shapes (verified against claude 2.1.252):
 *   { type:'system', subtype:'init', session_id, model, cwd }
 *   { type:'assistant', message:{ id, content:[ text | thinking | tool_use ] } }
 *   { type:'user', message:{ content: string | [ text | tool_result ] } }
 *   { type:'result', subtype, is_error, result, api_error_status, total_cost_usd, usage }
 *   { type:'stream_event', event:{ type:'content_block_delta', delta:{ type:'text_delta', text } } }
 *   { type:'system', subtype:'api_retry', attempt, max_retries, error_status, error }
 *   { type:'system', subtype:'background_tasks_changed', tasks:[{ task_id, task_type, description }] }
 *   { type:'system', subtype:'task_started'|'task_progress', task_id, description, … }
 *   { type:'assistant', message:{ model:'<synthetic>', content:[ text ] } }   // a CLI-authored error, not Claude
 *   { type:'user', message:{ content:'[Request interrupted by user]' } }      // the interrupt marker
 * Plus synthetic lifecycle events from the server manager:
 *   { type:'runhq:session', claudeSessionId, cwd, resumed, capabilities? }
 *   { type:'runhq:history', trimmed }   // end of the seeded conversation history
 *   { type:'runhq:auth_required', message }
 *   { type:'runhq:auth_ok' }            // a sign-in opened the gate; held messages run now (Codex)
 *   { type:'runhq:error', message }
 *   { type:'runhq:exited', code }
 *   { type:'runhq:trimmed', filedThrough? }   // the ring dropped its oldest; filedThrough: the last main-thread message uuid it dropped
 *   { type:'runhq:queued', uuid, message, timestamp }   // sent from here; the CLI has not taken it up yet
 *   { type:'runhq:withdrawn', uuid }    // …and was taken back into the composer before it did
 *   { type:'runhq:ask', toolUseId, toolName, approval? }   // the CLI is blocked on a question (or, with `approval`, a tool call to allow)
 *   { type:'runhq:ask_resolved', toolUseId }    // …and is not any more
 *   { type:'runhq:goal_status', goal, at }      // a `/goal` changed (from the transcript; see claudeGoal)
 * And, from the CLI, what its own slash commands print — `/recap`, `/goal`:
 *   { type:'assistant', local_command_run:{ command, args }, message:{ model:'<synthetic>', content:[ text ] } }
 *
 * ## Why blocks are merged, not replaced
 *
 * The CLI emits **one `assistant` event per content block**, every one carrying
 * the same `message.id`:
 *
 *   assistant id=msg_A content=[thinking]
 *   assistant id=msg_A content=[text 'Listing now.']
 *   assistant id=msg_A content=[tool_use Bash]
 *
 * Treating a repeated id as a fresh snapshot destroys everything the message
 * said before its tool call. So blocks are merged into the existing turn: tool
 * blocks upsert by `tool_use` id (keeping a result already attached to them),
 * text and thinking blocks append unless identical content is already there.
 * That is also correct for a cumulative-snapshot emitter, where each event
 * repeats the blocks before it.
 */

export interface ClaudeToolCall {
  id: string;
  name: string;
  input: unknown;
  result?: { content: string; isError: boolean };
  /**
   * The turn that made this call ended without its result: the process exited
   * (or was killed — a restart, a deploy) mid-call, the user stopped the turn,
   * or a resumed conversation's history ends on it. Nothing will answer it, so
   * it is not running. A resumed CLI files its own "[Tool call interrupted…]"
   * result into the transcript but never on the live stream (verified 2.1.300),
   * so this is the only way a live surface learns the call is over. A result
   * that does arrive later still attaches.
   */
  interrupted?: true;
}

export type ClaudeBlock =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; tool: ClaudeToolCall }
  | ClaudeImageBlock;

/**
 * A picture in the conversation — today only ever in a user turn, put there by
 * the composer as an Anthropic `image` content block. The CLI echoes that turn
 * back (`--replay-user-messages`) and writes it to its transcript verbatim, so
 * the same block arrives on the live path and on the reload path and this is
 * the one place it can be lost.
 *
 * `data` is base64 with no data-URI prefix. It is **null** when the server
 * elided an oversized payload from the replay: the picture cannot be shown,
 * but the fact that the person attached one still belongs in the transcript,
 * and a truncated base64 string would be garbage rather than a smaller image.
 */
export interface ClaudeImageBlock {
  kind: 'image';
  mediaType: string;
  data: string | null;
  /** Decoded size, when the sender said — only used to label an elided image. */
  bytes: number | null;
}

export interface ClaudeTurn {
  id: string;
  /**
   * `notice` is a line the CLI wrote into the conversation on the user's
   * behalf rather than something they typed — today, the interrupt marker.
   * It renders as a status line, not as a message from the user.
   */
  role: 'assistant' | 'user' | 'notice';
  blocks: ClaudeBlock[];
  /**
   * A notice that is a slash command's output (`/recap`, `/goal`): the
   * command, so a surface can set the output as what it is — a recap as a
   * recap — rather than as one more status line.
   */
  command?: string;
  /**
   * A person's message: the uuid the CLI filed it under — what a rewind or
   * a fork from it names. Absent when the event carried none.
   */
  uuid?: string;
  /**
   * A person's message the CLI refused to run (no working sign-in, the
   * account at a usage limit): it reached no model, and the server sends it
   * again once it can run. That copy takes this one's place (see
   * {@link withUserTurn}), so the message is drawn once.
   */
  refused?: true;
  /**
   * When the message was sent or written (epoch ms) — see {@link eventTime}.
   * Absent when nothing says: a reply still streaming, a past read from a
   * source that kept no time.
   */
  at?: number;
}

/**
 * When an event's message was sent or written (epoch ms), or undefined when
 * it does not say. The transcript's own `timestamp` (a Claude `.jsonl`
 * record, a Codex rollout line, the server's `runhq:queued`) wins: a past
 * replayed into a live session is stamped `runhqAt` as it is replayed, which
 * is when the server read it, not when it was said. A live CLI event carries
 * no time of its own, so there the server's `runhqAt` is the moment.
 */
export function eventTime(event: ClaudeStreamEvent): number | undefined {
  if (typeof event.timestamp === 'string') {
    const at = Date.parse(event.timestamp);
    if (Number.isFinite(at)) return at;
  }
  return typeof event.runhqAt === 'number' && Number.isFinite(event.runhqAt) ? event.runhqAt : undefined;
}

/**
 * A tool call the CLI holds for the person to allow or deny (the server's
 * `runhq:ask` with an `approval`). Everything the card shows is here: a
 * subagent's call is not drawn in the main thread at all.
 */
export interface ClaudeApproval {
  toolUseId: string;
  toolName: string;
  /** The call's input, for display; cut to fit when `inputTruncated`. */
  input: Record<string, unknown>;
  inputTruncated: boolean;
  description: string | null;
  title: string | null;
  /** Why the CLI asked, in its words. */
  reason: string | null;
  blockedPath: string | null;
  /** What "Always allow" applies (the CLI's suggestions); null: not offered. */
  alwaysAllow: Record<string, unknown>[] | null;
  /** False: approve only from the full card, never a one-tap shortcut. */
  oneTap: boolean;
  /** Approve is never the pre-selected choice. */
  defaultToNo: boolean;
  /** Asked by a subagent. */
  agentId: string | null;
}

/** What the live process can do about its own past — announced by `runhq:session`. */
export interface ClaudeSessionCapabilities {
  /** Rewind the conversation, fork it. */
  branches: boolean;
  /** Put the code back as it was before a message (file checkpoints are on). */
  rewindCode: boolean;
  sideQuestions: boolean;
}

/**
 * A transport-level retry the CLI is performing on the user's behalf. Without
 * surfacing it, ten retries against a revoked login look like a hung turn.
 */
export interface ClaudeRetryState {
  attempt: number;
  maxRetries: number;
  /** The CLI's error tag, e.g. `authentication_failed`. */
  error: string;
  status: number | null;
}

/**
 * What a user record is when it is not something the person said — the
 * interrupt marker, slash-command bookkeeping, the CLI's own background-task
 * notices. Shared with the server, which lists the person's messages of a
 * conversation the reader has not loaded yet (its outline) by the same rules.
 */
export { cliNotificationLines, isClaudeInterruptMarker, localCommandRecord } from '@runhq/server-protocol';
import { cliNotificationLines, isClaudeInterruptMarker, localCommandRecord } from '@runhq/server-protocol';

/** Shared with the server, which sends a refused message again after the sign-in. */
export { isSignInRequiredResult } from '@runhq/server-protocol';
import { isAuthFailureMessage, isSignInRefusalMessage, isSignInRefusalResult, isSignInRequiredResult, isUsageLimitMessage, usageLimitHit, type ClaudeUsageLimitHit } from '@runhq/server-protocol';

/** The model name the CLI puts on messages it authored itself (errors). */
const SYNTHETIC_MODEL = '<synthetic>';

import { emptyClaudeSettings, type ClaudeSessionSettings } from './sessionSettings';
import { CLAUDE_GOAL_STATUS_EVENT, claudeGoalFromActiveGoal, claudeGoalStatusRecord, foldClaudeGoalStatus, type ClaudeGoal } from '@runhq/server-protocol';
export type { ClaudeGoal, ClaudeGoalState } from '@runhq/server-protocol';
import { CLAUDE_QUESTION_TOOL } from './questions';

/** How this surface is attached to the conversation. */
export type ClaudeAttachmentKind = 'process' | 'mirror';

/**
 * Work the CLI is doing off to the side of the conversation — a command run
 * in the background, a subagent — as the terminal lists it under its input.
 * From `system/background_tasks_changed` (the authoritative set, verified on
 * 2.1.267), `task_started` (when) and `task_progress` (what, for a subagent).
 */
export interface ClaudeBackgroundTask {
  id: string;
  kind: 'command' | 'agent';
  description: string;
  /** What a subagent is doing right now, when the CLI has said. */
  activity: string | null;
  /** When the server first saw the task (its `runhqAt` stamp), for elapsed time; null if unknown. */
  startedAt: number | null;
}

export interface ClaudeRenderState {
  /**
   * Which coder CLI is behind this conversation. The view is one; the
   * backend is Claude Code (a stream-json process) or Codex (one
   * `codex exec` per turn). Announced by `runhq:session`.
   */
  coder: 'claude' | 'codex';
  /**
   * `process`: this surface owns the conversation and can send. `mirror`: a
   * terminal's `claude` owns it; this is a live, read-only view of its
   * transcript.
   */
  kind: ClaudeAttachmentKind;
  /** The terminal pane this session belongs to, when it was opened from one. */
  terminalId: string | null;
  /** What the process runs with — model, permission mode, effort, and the CLI's model list. */
  settings: ClaudeSessionSettings;
  /** The `claude` conversation id — the handle a terminal can `--resume`. */
  claudeSessionId: string | null;
  model: string | null;
  cwd: string | null;
  /** True when this process attached to a conversation that already existed. */
  resumed: boolean;
  authRequired: boolean;
  authMessage: string | null;
  /**
   * The CLI tagged this turn's failure message `authentication_failed` (see
   * `isAuthFailureMessage`). Carried to the turn's `result`, which decides the
   * sign-in panel but cannot itself say the turn failed to authenticate.
   */
  turnAuthFailed: boolean;
  /**
   * The last turn was refused because the workspace's Claude account hit a
   * usage limit (the CLI's `rate_limit` tag — see `isUsageLimitMessage`):
   * which limit, when it resets, and how many prompts the server holds to
   * send again once the account has room (`runhq:usage_held`). The chat's
   * usage card, not a red banner. Cleared by the next turn. `message` is the
   * server's own sentence when the limit is not the workspace's account but
   * the RunHQ pool's capacity (a Codex chat: every ChatGPT account at its
   * limit) — that card has no accounts to offer, only the wait.
   */
  usageLimit: { hit: ClaudeUsageLimitHit | null; held: number; message?: string | null } | null;
  exited: boolean;
  exitCode: number | null;
  error: string | null;
  trimmed: boolean;
  /** A turn is in flight (assistant streaming / tools running). */
  thinking: boolean;
  /** Set while the CLI is retrying a failed API call; cleared by any progress. */
  retry: ClaudeRetryState | null;
  turns: ClaudeTurn[];
  /**
   * Messages sent from this surface MID-TURN that the CLI has not taken up
   * yet: it queues them silently until the next tool boundary. The server
   * announces every send at once (`runhq:queued`) under the uuid the echo
   * will carry; a send to an idle session goes straight into `turns` (the
   * CLI starts on it immediately), one sent mid-turn waits here until its
   * echo moves it into `turns`, where the CLI put it. Rendered after the
   * conversation, the way the terminal shows its queue.
   */
  queued: ClaudeTurn[];
  /** See {@link ClaudeBackgroundTask}; empty when nothing runs off to the side. */
  backgroundTasks: ClaudeBackgroundTask[];
  lastCostUsd: number | null;
  /**
   * `tool_use` ids of interactive questions a live process is blocked on,
   * waiting for THIS surface to answer (see claudeCode/questions.ts). The
   * questions themselves are in the turn's tool blocks; this only says which
   * are still actionable, so a question replayed out of an old transcript —
   * whose process is long gone — never presents as answerable.
   */
  openAsks: string[];
  /**
   * The open asks that are tool approvals, by `tool_use` id (always a subset
   * of `openAsks`, which is what gates the composer).
   */
  approvals: Record<string, ClaudeApproval>;
  /**
   * The open asks a subagent raised: `tool_use` id → the subagent's task id
   * (a {@link ClaudeBackgroundTask} id while it runs in the background).
   * A background subagent's ask outlives the main thread's turn — the
   * subagent keeps waiting on it — so it is settled by its answer, by the
   * subagent leaving the task list, or by the process exiting.
   */
  askAgents: Record<string, string>;
  /** Null until a live process says (a mirror, an older server: none of it). */
  capabilities: ClaudeSessionCapabilities | null;
  /**
   * What the CLI predicts the person will say next (its `prompt_suggestion`,
   * sent after a turn's `result` when the session was launched asking for
   * them): the composer's placeholder, taken with Tab, as in the terminal.
   * Only ever set while the conversation is idle; anything that sets it
   * working again — a send, a turn the CLI starts itself — clears it.
   */
  suggestion: string | null;
  /**
   * The conversation's `/goal`, if it has had one: running, or how the last
   * one ended (met, cleared, judged impossible). See @runhq/server-protocol
   * claudeGoal for where it comes from.
   */
  goal: ClaudeGoal | null;
}

export const STREAMING_ID = '__streaming__';

/**
 * A person's message is drawn under the uuid it was sent (and echoed) with,
 * so the announcement, the echo and a withdrawal all name the same turn.
 */
const USER_TURN_PREFIX = 'user-';
/** The turn a person's message filed (or sent) under `uuid` is drawn as. */
export const userTurnId = (uuid: string): string => `${USER_TURN_PREFIX}${uuid}`;

/** The uuid a queued turn was sent under — what the server withdraws it by. */
export function queuedTurnUuid(turn: ClaudeTurn): string {
  return turn.id.slice(USER_TURN_PREFIX.length);
}

export const initialClaudeState: ClaudeRenderState = {
  coder: 'claude',
  kind: 'process',
  terminalId: null,
  settings: emptyClaudeSettings,
  claudeSessionId: null,
  model: null,
  cwd: null,
  resumed: false,
  authRequired: false,
  authMessage: null,
  turnAuthFailed: false,
  usageLimit: null,
  exited: false,
  exitCode: null,
  error: null,
  trimmed: false,
  thinking: false,
  retry: null,
  turns: [],
  queued: [],
  backgroundTasks: [],
  lastCostUsd: null,
  openAsks: [],
  approvals: {},
  askAgents: {},
  capabilities: null,
  suggestion: null,
  goal: null,
};

export interface ClaudeStreamEvent {
  type: string;
  subtype?: string;
  [key: string]: unknown;
}

function stringifyResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (!c || typeof c !== 'object') return JSON.stringify(c);
        if ('text' in c) return String((c as { text: unknown }).text);
        // A tool that returns an image (a screenshot, a Read of a PNG) puts
        // megabytes of base64 here. The activity line never shows it, so
        // serialising it would only pin the bytes in memory for nothing.
        if ((c as { type?: unknown }).type === 'image') return '[image]';
        return JSON.stringify(c);
      })
      .join('\n');
  }
  if (content == null) return '';
  return JSON.stringify(content);
}

/**
 * Read an Anthropic `image` content block, or the placeholder the server puts
 * in its place when the payload was too large to replay (`runhqElided`).
 * Anything else — a URL source, a shape we have not verified — is dropped
 * rather than guessed at.
 */
export function imageBlockFrom(block: unknown): ClaudeImageBlock | null {
  if (!block || typeof block !== 'object') return null;
  const b = block as { type?: unknown; source?: unknown; runhqElided?: unknown };
  if (b.type !== 'image') return null;
  const elided = b.runhqElided as { mediaType?: unknown; bytes?: unknown } | undefined;
  if (elided && typeof elided === 'object') {
    return {
      kind: 'image',
      mediaType: typeof elided.mediaType === 'string' ? elided.mediaType : 'image/png',
      data: null,
      bytes: typeof elided.bytes === 'number' ? elided.bytes : null,
    };
  }
  const source = b.source as { type?: unknown; media_type?: unknown; data?: unknown } | undefined;
  if (!source || typeof source !== 'object') return null;
  if (source.type !== 'base64' || typeof source.data !== 'string' || !source.data) return null;
  return {
    kind: 'image',
    mediaType: typeof source.media_type === 'string' ? source.media_type : 'image/png',
    data: source.data,
    bytes: null,
  };
}

/** The slash command whose output this `assistant` event is, or null (see the module doc). */
function localCommandRun(event: ClaudeStreamEvent): string | null {
  const run = event.local_command_run as { command?: unknown } | undefined;
  return run && typeof run === 'object' && typeof run.command === 'string' && run.command ? run.command : null;
}

function blocksFromContent(content: unknown): ClaudeBlock[] {
  if (typeof content === 'string') return content ? [{ kind: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out: ClaudeBlock[] = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const block = c as { type?: unknown; text?: unknown; thinking?: unknown; id?: unknown; name?: unknown; input?: unknown };
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ kind: 'text', text: block.text });
    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
      out.push({ kind: 'thinking', text: block.thinking });
    } else if (block.type === 'image') {
      const image = imageBlockFrom(block);
      if (image) out.push(image);
    } else if (block.type === 'tool_use') {
      out.push({
        kind: 'tool',
        tool: { id: String(block.id ?? ''), name: String(block.name ?? 'tool'), input: block.input },
      });
    }
    // redacted_thinking has nothing renderable in it.
  }
  return out;
}

/**
 * Fold incoming blocks into the ones a turn already has. See the module doc:
 * the CLI splits one message across several events, so this must never discard
 * what arrived earlier under the same message id.
 */
export function mergeBlocks(existing: ClaudeBlock[], incoming: ClaudeBlock[]): ClaudeBlock[] {
  const merged = [...existing];
  for (const block of incoming) {
    if (block.kind === 'tool' && block.tool.id) {
      const index = merged.findIndex((b) => b.kind === 'tool' && b.tool.id === block.tool.id);
      if (index >= 0) {
        const previous = (merged[index] as { tool: ClaudeToolCall }).tool;
        // A later snapshot may complete the tool input; the result was attached
        // by a `user` event and must survive.
        merged[index] = { kind: 'tool', tool: { ...block.tool, result: previous.result ?? block.tool.result } };
        continue;
      }
      merged.push(block);
      continue;
    }
    if (block.kind === 'text' || block.kind === 'thinking') {
      const duplicate = merged.some((b) => b.kind === block.kind && b.text === block.text);
      if (duplicate) continue;
      merged.push(block);
      continue;
    }
    if (block.kind === 'image') {
      // A cumulative snapshot repeats the blocks before it; the same picture
      // must not be pushed twice (and never copied twice — these are megabytes).
      const duplicate = merged.some((b) => b.kind === 'image' && b.data === block.data && b.mediaType === block.mediaType);
      if (duplicate) continue;
      merged.push(block);
      continue;
    }
    merged.push(block);
  }
  return merged;
}

/**
 * What a user-role message carries, sorted into the tool results flowing back
 * and what the person put in it — text and pictures, kept in the order the
 * message had them so a caption still reads above its picture. `userText` is
 * the text alone, for the markers the CLI files as user messages.
 */
function userContent(content: unknown): {
  toolResults: { toolUseId: string; result: NonNullable<ClaudeToolCall['result']> }[];
  userText: string[];
  spoken: ClaudeBlock[];
} {
  const toolResults: { toolUseId: string; result: NonNullable<ClaudeToolCall['result']> }[] = [];
  const userText: string[] = [];
  const spoken: ClaudeBlock[] = [];
  if (typeof content === 'string') {
    if (content) {
      userText.push(content);
      spoken.push({ kind: 'text', text: content });
    }
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const it = item as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown; text?: unknown };
      if (it.type === 'tool_result') {
        toolResults.push({
          toolUseId: String(it.tool_use_id ?? ''),
          result: { content: stringifyResultContent(it.content), isError: !!it.is_error },
        });
      } else if (it.type === 'text' && typeof it.text === 'string') {
        userText.push(it.text);
        spoken.push({ kind: 'text', text: it.text });
      } else if (it.type === 'image') {
        const image = imageBlockFrom(it);
        if (image) spoken.push(image);
      }
    }
  }
  return { toolResults, userText, spoken };
}

/**
 * What of a subagent's event the main thread keeps: its AskUserQuestion
 * calls (a card the person answers) and the tool results that settle them.
 * Null when there is nothing to keep — the usual case.
 */
function subagentEventForMainThread(event: ClaudeStreamEvent): ClaudeStreamEvent | null {
  const message = event.message as { content?: unknown } | undefined;
  if (!Array.isArray(message?.content)) return null;
  const kept = message.content.filter((block) => {
    if (!block || typeof block !== 'object') return false;
    const b = block as { type?: unknown; name?: unknown };
    return event.type === 'assistant' ? b.type === 'tool_use' && b.name === CLAUDE_QUESTION_TOOL : b.type === 'tool_result';
  });
  if (kept.length === 0) return null;
  return { ...event, message: { ...message, content: kept } };
}

/** Attach a tool_result to the first matching tool card (by tool_use_id). */
function attachToolResult(
  turns: ClaudeTurn[],
  toolUseId: string,
  result: { content: string; isError: boolean },
): ClaudeTurn[] {
  return turns.map((turn) => {
    let changed = false;
    const blocks = turn.blocks.map((b) => {
      if (b.kind === 'tool' && b.tool.id === toolUseId && !b.tool.result) {
        changed = true;
        return { kind: 'tool', tool: { ...b.tool, result } } as ClaudeBlock;
      }
      return b;
    });
    return changed ? { ...turn, blocks } : turn;
  });
}

/**
 * The turn is over, so every call in it still waiting for a result never gets
 * one — see {@link ClaudeToolCall.interrupted}. Only ever applied where the
 * stream proves nothing is in flight; a call in a running turn is running.
 */
function interruptUnansweredTools(turns: ClaudeTurn[]): ClaudeTurn[] {
  let changedAny = false;
  const next = turns.map((turn) => {
    if (turn.role !== 'assistant') return turn;
    let changed = false;
    const blocks = turn.blocks.map((b) => {
      if (b.kind === 'tool' && !b.tool.result && !b.tool.interrupted) {
        changed = true;
        return { kind: 'tool', tool: { ...b.tool, interrupted: true } } as ClaudeBlock;
      }
      return b;
    });
    if (!changed) return turn;
    changedAny = true;
    return { ...turn, blocks };
  });
  return changedAny ? next : turns;
}

function appendStreamingText(turns: ClaudeTurn[], text: string): ClaudeTurn[] {
  const next = [...turns];
  const last = next[next.length - 1];
  if (last && last.id === STREAMING_ID) {
    const blocks = [...last.blocks];
    const lastBlock = blocks[blocks.length - 1];
    if (lastBlock && lastBlock.kind === 'text') {
      blocks[blocks.length - 1] = { kind: 'text', text: lastBlock.text + text };
    } else {
      blocks.push({ kind: 'text', text });
    }
    next[next.length - 1] = { ...last, blocks };
  } else {
    next.push({ id: STREAMING_ID, role: 'assistant', blocks: [{ kind: 'text', text }] });
  }
  return next;
}

function dropStreaming(turns: ClaudeTurn[]): ClaudeTurn[] {
  const last = turns[turns.length - 1];
  return last && last.id === STREAMING_ID ? turns.slice(0, -1) : turns;
}

/**
 * The CLI refused the turn on its prompt (no sign-in, a usage limit): the
 * person's message that started it, when it is the conversation's last turn,
 * is marked refused. A turn refused partway through its work ends on Claude's
 * output instead, and what the server sends to carry it on is a continuation,
 * not this message again.
 */
function markRefusedPrompt(turns: ClaudeTurn[]): ClaudeTurn[] {
  const last = turns[turns.length - 1];
  if (!last || last.role !== 'user' || last.refused) return turns;
  return [...turns.slice(0, -1), { ...last, refused: true }];
}

/**
 * `turn` joins the conversation. When it is the refused message the server
 * sent again (the same content, right after the refusal), it replaces that
 * one: the refused copy never ran, and drawing both reads as the person
 * having sent it twice.
 */
function withUserTurn(turns: ClaudeTurn[], turn: ClaudeTurn): ClaudeTurn[] {
  const last = turns[turns.length - 1];
  const resent = !!last && last.role === 'user' && last.refused === true && JSON.stringify(last.blocks) === JSON.stringify(turn.blocks);
  return [...(resent ? turns.slice(0, -1) : turns), turn];
}

export function reduceClaudeEvent(state: ClaudeRenderState, event: ClaudeStreamEvent): ClaudeRenderState {
  let next = reduceEvent(state, event);
  // An approval lives exactly as long as its ask: whatever settles the ask
  // (its result, the turn's end, the process exiting, another viewer's
  // answer) settles the card.
  if (next.openAsks !== state.openAsks && Object.keys(next.approvals).some((id) => !next.openAsks.includes(id))) {
    next = { ...next, approvals: Object.fromEntries(Object.entries(next.approvals).filter(([id]) => next.openAsks.includes(id))) };
  }
  if (next.openAsks !== state.openAsks && Object.keys(next.askAgents).some((id) => !next.openAsks.includes(id))) {
    next = { ...next, askAgents: Object.fromEntries(Object.entries(next.askAgents).filter(([id]) => next.openAsks.includes(id))) };
  }
  // A suggestion is for the next thing to say to an idle conversation. Once
  // it is working again (or gone), whatever was suggested has been overtaken.
  return next.suggestion !== null && (next.thinking || next.exited) ? { ...next, suggestion: null } : next;
}

function reduceEvent(state: ClaudeRenderState, event: ClaudeStreamEvent): ClaudeRenderState {
  // A subagent's own turns (`parent_tool_use_id` set, verified on 2.1.267)
  // belong under the Agent card's background task, not in the main thread;
  // `task_progress` carries what it is doing. The terminal does not
  // interleave them either. The one exception is a question it asks: that
  // goes through the same gate as the main thread's (the server announces a
  // `runhq:ask` for it), so the person must be able to see and answer it.
  if ((event.type === 'assistant' || event.type === 'user') && typeof event.parent_tool_use_id === 'string' && event.parent_tool_use_id) {
    const kept = subagentEventForMainThread(event);
    if (!kept) return state;
    event = kept;
  }
  switch (event.type) {
    case 'runhq:session':
      return {
        ...state,
        coder: event.coder === 'codex' ? 'codex' : event.coder === 'claude' ? 'claude' : state.coder,
        // '' is "no thread yet" for a fresh Codex session — not an id.
        claudeSessionId: typeof event.claudeSessionId === 'string' ? (event.claudeSessionId || null) : state.claudeSessionId,
        cwd: typeof event.cwd === 'string' ? event.cwd : state.cwd,
        resumed: typeof event.resumed === 'boolean' ? event.resumed : state.resumed,
        kind: event.kind === 'mirror' ? 'mirror' : event.kind === 'process' ? 'process' : state.kind,
        terminalId: typeof event.terminalId === 'string' ? event.terminalId : event.terminalId === null ? null : state.terminalId,
        capabilities: parseCapabilities(event.capabilities) ?? state.capabilities,
      };

    case 'system': {
      if (event.subtype === 'init') {
        return {
          ...state,
          claudeSessionId: typeof event.session_id === 'string' ? event.session_id : state.claudeSessionId,
          model: typeof event.model === 'string' ? event.model : state.model,
          cwd: typeof event.cwd === 'string' ? event.cwd : state.cwd,
          error: null,
          exited: false,
          exitCode: null,
        };
      }
      if (event.subtype === 'background_tasks_changed') {
        const listed = Array.isArray(event.tasks) ? (event.tasks as unknown[]) : [];
        const seenAt = typeof event.runhqAt === 'number' ? event.runhqAt : null;
        const backgroundTasks = listed.flatMap((item): ClaudeBackgroundTask[] => {
          if (!item || typeof item !== 'object') return [];
          const t = item as { task_id?: unknown; task_type?: unknown; description?: unknown };
          if (typeof t.task_id !== 'string' || !t.task_id) return [];
          const known = state.backgroundTasks.find((k) => k.id === t.task_id);
          return [{
            id: t.task_id,
            kind: t.task_type === 'local_agent' ? 'agent' : 'command',
            description: typeof t.description === 'string' ? t.description : known?.description ?? '',
            activity: known?.activity ?? null,
            startedAt: known?.startedAt ?? seenAt,
          }];
        });
        // A background subagent that stopped no longer waits on what it asked.
        const stopped = state.backgroundTasks.filter((t) => !backgroundTasks.some((b) => b.id === t.id)).map((t) => t.id);
        const openAsks = stopped.length > 0 && state.openAsks.some((id) => stopped.includes(state.askAgents[id]))
          ? state.openAsks.filter((id) => !stopped.includes(state.askAgents[id]))
          : state.openAsks;
        return { ...state, backgroundTasks, openAsks };
      }
      if (event.subtype === 'task_started' || event.subtype === 'task_progress') {
        const taskId = typeof event.task_id === 'string' ? event.task_id : '';
        const idx = state.backgroundTasks.findIndex((t) => t.id === taskId);
        if (idx === -1) return state;
        const seenAt = typeof event.runhqAt === 'number' ? event.runhqAt : null;
        const current = state.backgroundTasks[idx];
        const next: ClaudeBackgroundTask = event.subtype === 'task_started'
          ? { ...current, startedAt: current.startedAt ?? seenAt }
          : { ...current, activity: typeof event.description === 'string' ? event.description : current.activity };
        return { ...state, backgroundTasks: state.backgroundTasks.map((t, i) => (i === idx ? next : t)) };
      }
      if (event.subtype === 'api_retry') {
        // { attempt, max_retries, error_status, error } — the CLI is retrying
        // an API call. Shown, because ten silent retries look like a hang.
        const e = event as { attempt?: unknown; max_retries?: unknown; error_status?: unknown; error?: unknown };
        return {
          ...state,
          thinking: true,
          retry: {
            attempt: typeof e.attempt === 'number' ? e.attempt : 0,
            maxRetries: typeof e.max_retries === 'number' ? e.max_retries : 0,
            error: typeof e.error === 'string' ? e.error : 'error',
            status: typeof e.error_status === 'number' ? e.error_status : null,
          },
        };
      }
      return state;
    }

    case 'stream_event': {
      const inner = (event as { event?: { type?: string; delta?: { type?: string; text?: unknown } } }).event;
      if (
        inner?.type === 'content_block_delta' &&
        inner.delta?.type === 'text_delta' &&
        typeof inner.delta.text === 'string'
      ) {
        return { ...state, thinking: true, retry: null, turns: appendStreamingText(state.turns, inner.delta.text) };
      }
      return state;
    }

    case 'assistant': {
      const message = (event as { message?: { id?: unknown; model?: unknown; content?: unknown } }).message;
      if (!message) return state;
      const blocks = blocksFromContent(message.content);
      const localCommand = localCommandRun(event);
      if (localCommand) {
        // What a slash command the CLI ran itself printed (`/recap`, `/goal
        // …`): sent as a `<synthetic>` message, but it is no failure — it is
        // the command's answer, a line from the CLI in the conversation.
        const lines = blocks.flatMap((b) => (b.kind === 'text' && b.text.trim() ? [{ kind: 'text' as const, text: b.text.trim() }] : []));
        if (lines.length === 0) return state;
        const id = typeof event.uuid === 'string' && event.uuid ? `command-${event.uuid}` : typeof message.id === 'string' && message.id ? `command-${message.id}` : `command-${state.turns.length}`;
        if (state.turns.some((t) => t.id === id)) return state;
        return { ...state, turns: [...dropStreaming(state.turns), { id, role: 'notice', command: localCommand, blocks: lines }] };
      }
      if (message.model === SYNTHETIC_MODEL) {
        // Not Claude answering — the CLI reporting a failure ("Failed to
        // authenticate…", "Prompt is too long…") in message clothing. It is
        // an error state, not a turn in the conversation.
        const text = blocks
          .filter((b): b is Extract<ClaudeBlock, { kind: 'text' }> => b.kind === 'text')
          .map((b) => b.text)
          .join('\n')
          .trim();
        // A sign-in refusal ("Not logged in · Please run /login", "Failed to
        // authenticate: OAuth session expired and could not be refreshed") must
        // not become a banner. The CLI files it into the TRANSCRIPT, so it
        // comes back on every replay — and a workspace that has since signed in
        // opened on a stale sign-in error it could do nothing about, over a
        // chat that was otherwise ready. A live refusal still raises the
        // sign-in panel from the `result` event, which carries the same text.
        const turnAuthFailed = state.turnAuthFailed || isAuthFailureMessage(event);
        // Refused for a usage limit: the usage card says which limit and what
        // happens next, so neither this message nor the turn's result is a banner.
        if (isUsageLimitMessage(event)) {
          return { ...state, thinking: false, retry: null, usageLimit: { hit: usageLimitHit(event), held: state.usageLimit?.held ?? 0 }, turns: markRefusedPrompt(dropStreaming(state.turns)) };
        }
        if (isSignInRefusalMessage(event)) {
          return { ...state, thinking: false, retry: null, turnAuthFailed, turns: markRefusedPrompt(dropStreaming(state.turns)) };
        }
        return {
          ...state,
          thinking: false,
          retry: null,
          turnAuthFailed,
          error: text || 'Claude Code reported an error',
          turns: dropStreaming(state.turns),
        };
      }
      const id = typeof message.id === 'string' && message.id ? message.id : `assistant-${state.turns.length}`;
      // Replace any in-flight streaming turn with the authoritative message.
      let turns = dropStreaming(state.turns);
      const existingIdx = turns.findIndex((t) => t.id === id);
      const at = eventTime(event);
      if (existingIdx >= 0) {
        // One API message arrives as one event per content block: the
        // message was begun at its first.
        turns = turns.map((t, i) => {
          if (i !== existingIdx) return t;
          const kept = t.at ?? at;
          return { id, role: 'assistant', blocks: mergeBlocks(t.blocks, blocks), ...(kept !== undefined ? { at: kept } : {}) };
        });
      } else {
        turns = [...turns, { id, role: 'assistant', blocks, ...(at !== undefined ? { at } : {}) }];
      }
      // The message's own `stop_reason` says whether Claude is done: a live
      // process follows an `end_turn` with `result`, but a mirrored transcript
      // has no `result` to wait for — this is the only end-of-turn it gets.
      // Partial messages (stop_reason null) and tool calls keep it working.
      const stop = (message as { stop_reason?: unknown }).stop_reason;
      const finished = stop === 'end_turn' || stop === 'stop_sequence' || stop === 'max_tokens';
      return { ...state, thinking: !finished, retry: null, turns };
    }

    case 'runhq:queued': {
      const { spoken } = userContent((event as { message?: { content?: unknown } }).message?.content);
      if (spoken.length === 0 || typeof event.uuid !== 'string' || !event.uuid) return state;
      const at = eventTime(event);
      const turn: ClaudeTurn = { id: userTurnId(event.uuid), role: 'user', blocks: spoken.filter((b) => b.kind !== 'text' || b.text.length > 0), uuid: event.uuid, ...(at !== undefined ? { at } : {}) };
      // Only a message sent mid-turn waits: the CLI holds it until the next
      // tool boundary and says nothing meanwhile. Sent to an idle session it
      // is the next turn, taken up at once (measured on 2.1.267: echoed
      // 0.9–2.7s after the send, the reply within a second of that) — so it
      // belongs in the conversation from the start, with Claude working on
      // it, not dimmed under "Queued" until the echo. The echo then finds it
      // already placed (see `user` below).
      // Behind the RunHQ pool's capacity (a Codex chat, `message` set) the server
      // holds it with the refused turn until there is room (`runhq:usage_released`).
      if (state.thinking || state.usageLimit?.message) return { ...state, queued: [...state.queued, turn] };
      return { ...state, thinking: true, retry: null, error: null, usageLimit: null, turns: withUserTurn(dropStreaming(state.turns), turn) };
    }

    case 'runhq:withdrawn': {
      // Taken back into the composer before the coder took it up: it never
      // became part of the conversation, so it simply leaves the queue.
      const id = typeof event.uuid === 'string' && event.uuid ? userTurnId(event.uuid) : null;
      if (!id || !state.queued.some((t) => t.id === id)) return state;
      return { ...state, queued: state.queued.filter((t) => t.id !== id) };
    }

    case 'user': {
      // A `user` event is EITHER tool results flowing back (attach to cards) OR
      // a user message we render as a turn — either replayed live by
      // `--replay-user-messages`, or read back out of the transcript.
      const { toolResults, userText, spoken } = userContent((event as { message?: { content?: unknown } }).message?.content);
      let turns = state.turns;
      for (const { toolUseId, result } of toolResults) turns = attachToolResult(turns, toolUseId, result);
      // A question's result IS its resolution: the CLI has run the tool and
      // moved on, so nothing here is waiting on the user any more. Keying on
      // this rather than on a separate "answered" announcement means the
      // question settles at the moment it is settled, with no beat in between
      // where it reads as abandoned.
      const settledAsks = toolResults.map((r) => r.toolUseId);
      const openAsks = settledAsks.some((id) => state.openAsks.includes(id))
        ? state.openAsks.filter((id) => !settledAsks.includes(id))
        : state.openAsks;
      if (spoken.length > 0) {
        const id = typeof event.uuid === 'string' && event.uuid ? userTurnId(event.uuid) : userTurnId(String(turns.length));
        // The echo of a message sent to an idle session: it was drawn as the
        // next turn when it was sent, and this is the CLI confirming it took
        // it up — nothing to add.
        if (turns.some((t) => t.id === id)) return turns === state.turns && openAsks === state.openAsks ? state : { ...state, turns, openAsks };
        // The echo of a message sent mid-turn: it leaves the queue and takes
        // its place in the conversation, where the CLI put it.
        const queued = state.queued.some((t) => t.id === id) ? state.queued.filter((t) => t.id !== id) : state.queued;
        const text = userText.join('');
        const textOnly = spoken.every((b) => b.kind === 'text');
        if (textOnly && isClaudeInterruptMarker(text)) {
          // The CLI files its interrupt marker as a user message. It ends the
          // turn, and it is a status line, not something the person said.
          turns = [...interruptUnansweredTools(dropStreaming(turns)), { id, role: 'notice', blocks: [{ kind: 'text', text }] }];
          return { ...state, thinking: false, retry: null, turns, queued };
        }
        const notifications = textOnly ? cliNotificationLines(text) : null;
        if (notifications) {
          // The CLI's own background-task events: status lines, and the CLI
          // is now handling them — a turn like any other.
          turns = [...dropStreaming(turns), { id, role: 'notice', blocks: notifications.map((line) => ({ kind: 'text' as const, text: line })) }];
          return { ...state, thinking: true, retry: null, turns, queued };
        }
        const local = textOnly ? localCommandRecord(text) : null;
        if (local) {
          // Slash-command bookkeeping: nothing is in flight because of it.
          if (local.kind === 'invocation' || !local.text) return turns === state.turns && queued === state.queued ? state : { ...state, turns, queued };
          turns = [...turns, { id, role: 'notice', blocks: [{ kind: 'text', text: local.text }] }];
          return { ...state, turns, queued };
        }
        // Empty text blocks (an image sent with no caption produces one on
        // some paths) would draw an empty paragraph above the picture.
        const blocks = spoken.filter((b) => b.kind !== 'text' || b.text.length > 0);
        const uuid = typeof event.uuid === 'string' && event.uuid ? event.uuid : undefined;
        // A message that waited in the queue was sent when it was queued.
        const at = state.queued.find((t) => t.id === id)?.at ?? eventTime(event);
        turns = withUserTurn(dropStreaming(turns), { id, role: 'user', blocks, ...(uuid ? { uuid } : {}), ...(at !== undefined ? { at } : {}) });
        // The user's turn has landed, so Claude is now working on it. Without
        // this the composer looks idle until the first assistant token. A new
        // turn also supersedes whatever the previous one failed with.
        return { ...state, thinking: true, retry: null, error: null, usageLimit: null, turns, queued, openAsks };
      }
      return turns === state.turns && openAsks === state.openAsks ? state : { ...state, turns, openAsks };
    }

    case 'result': {
      const r = event as { total_cost_usd?: unknown; is_error?: unknown; result?: unknown; api_error_status?: unknown };
      const cost = typeof r.total_cost_usd === 'number' ? r.total_cost_usd : state.lastCostUsd;
      const next: ClaudeRenderState = {
        ...state,
        thinking: false,
        retry: null,
        turnAuthFailed: false,
        lastCostUsd: cost,
        turns: interruptUnansweredTools(dropStreaming(state.turns)),
        // The turn is over, so nothing it asked is still waiting — the server
        // says so too, but a `result` alone is proof and arrives first on a
        // replay whose synthetic events were trimmed. A background subagent's
        // ask is not the turn's: that subagent is still waiting on it.
        openAsks: state.openAsks.length > 0 ? state.openAsks.filter((id) => heldByBackgroundAgent(state, id)) : state.openAsks,
      };
      if (r.is_error === true) {
        // The turn did not complete. `result` carries the CLI's own message
        // when there is one; a 401 means the stored login is gone, which is
        // the "connect your account" card, not a red banner nobody can act on.
        //
        // An interrupt also ends in `is_error: true` (subtype
        // error_during_execution, no text) right after the interrupt marker —
        // verified against claude 2.1.209. The user asked for that; it is
        // not an error to report.
        const text = typeof r.result === 'string' && r.result.trim() ? r.result.trim() : null;
        const lastTurn = next.turns[next.turns.length - 1];
        const interrupted = lastTurn?.role === 'notice';
        if (state.usageLimit) {
          // The usage card already says it (set by this turn's refusal — any
          // earlier one was cleared when this turn began).
        } else if (text) {
          next.error = text;
        } else if (!interrupted) {
          next.error = state.error ?? `Claude Code stopped (${typeof event.subtype === 'string' ? event.subtype : 'error'})`;
        }
        // The sign-in cases the CLI reports differently: a REVOKED login is a
        // 401 on the turn; NEVER having signed in is a plain error whose text
        // is the CLI's own "Not logged in · Please run /login" (verified on
        // 2.1.266 and pinned by the CLI contract test); an EXPIRED login whose
        // refresh failed sent no request at all, so only the tag on the
        // turn's failure message says so. All are the sign-in panel, not a
        // red banner nobody can act on.
        if (isSignInRefusalResult(event, state.turnAuthFailed)) {
          next.authRequired = true;
          // The CLI's own wording ("Not logged in · Please run /login") tells a
          // user to type a command they cannot see and do not need — the whole
          // point of this surface is that they never touch a terminal. The
          // panel's headline and Sign in button say it properly, so the raw
          // text is dropped rather than echoed under them.
          // Nor is it a banner: the panel IS the error, and once a sign-in
          // opens the gate there is nothing left to report.
          next.authMessage = isSignInRequiredResult(text) ? null : next.error;
          next.error = null;
        }
      }
      return next;
    }

    case 'prompt_suggestion': {
      // Arrives after the turn's `result`; one that lands after something
      // else has started (a message sent in the gap) is about a turn that is
      // no longer the last, and is dropped.
      const suggestion = typeof event.suggestion === 'string' ? event.suggestion.trim() : '';
      if (!suggestion || state.thinking || state.exited || state.kind !== 'process') return state;
      return suggestion === state.suggestion ? state : { ...state, suggestion };
    }

    case 'runhq:ask': {
      // A turn is blocked on a question until this surface answers it. The
      // question is already on screen (the `tool_use` block arrived first);
      // this only makes it answerable.
      // An approval carries its whole card (`approval`).
      const toolUseId = typeof event.toolUseId === 'string' ? event.toolUseId : null;
      if (!toolUseId || state.openAsks.includes(toolUseId)) return state;
      const approval = parseApproval(toolUseId, event.toolName, event.approval);
      const agentId = typeof event.agentId === 'string' && event.agentId ? event.agentId : approval?.agentId ?? null;
      return {
        ...state,
        // A background subagent asking does not set the main thread working.
        thinking: state.thinking || !agentId || !state.backgroundTasks.some((t) => t.id === agentId),
        openAsks: [...state.openAsks, toolUseId],
        ...(approval ? { approvals: { ...state.approvals, [toolUseId]: approval } } : {}),
        ...(agentId ? { askAgents: { ...state.askAgents, [toolUseId]: agentId } } : {}),
      };
    }

    case 'runhq:ask_resolved': {
      const toolUseId = typeof event.toolUseId === 'string' ? event.toolUseId : null;
      if (!toolUseId || !state.openAsks.includes(toolUseId)) return state;
      return { ...state, openAsks: state.openAsks.filter((id) => id !== toolUseId) };
    }

    case CLAUDE_GOAL_STATUS_EVENT: {
      const record = claudeGoalStatusRecord(event.goal);
      if (!record) return state;
      return { ...state, goal: foldClaudeGoalStatus(state.goal, record, typeof event.at === 'number' ? event.at : null) };
    }

    case 'active_goal': {
      // Declared by the SDK; not sent on stream-json by 2.1.337, read for a
      // CLI that does. Absolute, so it simply replaces what was folded.
      const goal = claudeGoalFromActiveGoal(state.goal, event.value);
      return goal === state.goal ? state : { ...state, goal };
    }

    case 'runhq:auth_required':
      return {
        ...state,
        authRequired: true,
        authMessage: typeof event.message === 'string' ? event.message : null,
        thinking: false,
      };

    case 'runhq:usage_held': {
      const held = typeof event.held === 'number' ? event.held : 0;
      const limit = event.limit && typeof event.limit === 'object' ? (event.limit as ClaudeUsageLimitHit) : null;
      const message = typeof event.message === 'string' && event.message ? event.message : null;
      return { ...state, thinking: false, error: null, usageLimit: { hit: limit ?? state.usageLimit?.hit ?? null, held, ...(message && { message }) } };
    }

    case 'runhq:usage_released':
      return state.usageLimit ? { ...state, usageLimit: null } : state;

    case 'runhq:auth_ok':
      // The refusal's error (a 401 banner) is about a turn that is now being
      // run again, not a failure to leave on screen above its answer.
      return { ...state, authRequired: false, authMessage: null, error: null };

    case 'runhq:error':
      return { ...state, error: typeof event.message === 'string' ? event.message : 'Claude Code error', thinking: false };

    case 'runhq:exited':
      return {
        ...state,
        exited: true,
        exitCode: typeof event.code === 'number' ? event.code : null,
        thinking: false,
        retry: null,
        backgroundTasks: [],
        // Nothing can answer a call, or a question, whose process is gone.
        turns: interruptUnansweredTools(dropStreaming(state.turns)),
        openAsks: [],
      };

    case 'runhq:history':
      // Everything before this marker is the conversation as it stood when this
      // surface attached. For a process nothing is in flight at that boundary —
      // a turn that completed in a terminal must not leave a spinner up here.
      // A mirror opened mid-turn says `inFlight`, and the terminal's turn is
      // genuinely still running. Not in flight, a call still waiting for its
      // result is one the turn was cut off in — a process killed mid-command
      // leaves exactly that on file, and resuming it does not run it again.
      return {
        ...state,
        turns: event.inFlight === true ? state.turns : interruptUnansweredTools(state.turns),
        thinking: event.inFlight === true,
        retry: null,
        trimmed: state.trimmed || event.trimmed === true,
      };

    case 'runhq:trimmed':
      return { ...state, trimmed: true };

    case 'runhq:settings': {
      const e = event as { model?: unknown; permissionMode?: unknown; effort?: unknown; models?: unknown; modelsNeedRestart?: unknown };
      return {
        ...state,
        model: typeof e.model === 'string' ? e.model : state.model,
        settings: {
          model: typeof e.model === 'string' ? e.model : null,
          permissionMode: typeof e.permissionMode === 'string' ? e.permissionMode : null,
          effort: (typeof e.effort === 'string' ? e.effort : null) as ClaudeSessionSettings['effort'],
          models: Array.isArray(e.models) ? (e.models as ClaudeSessionSettings['models']) : state.settings.models,
          ...(e.modelsNeedRestart === true ? { modelsNeedRestart: true } : {}),
        },
      };
    }

    default:
      return state;
  }
}

function parseCapabilities(value: unknown): ClaudeSessionCapabilities | null {
  if (!value || typeof value !== 'object') return null;
  const c = value as Record<string, unknown>;
  return { branches: c.branches === true, rewindCode: c.rewindCode === true, sideQuestions: c.sideQuestions === true };
}

/** The open ask `toolUseId` was raised by a subagent still running in the background. */
function heldByBackgroundAgent(state: ClaudeRenderState, toolUseId: string): boolean {
  const agentId = state.askAgents[toolUseId];
  return !!agentId && state.backgroundTasks.some((t) => t.id === agentId);
}

/**
 * The background tasks waiting on the person — each one's open asks — for a
 * row in the background-work list to say so: a subagent blocked on an
 * approval has no other sign of it, and reads as still working.
 */
export function waitingBackgroundTasks(state: Pick<ClaudeRenderState, 'openAsks' | 'askAgents'>): Set<string> {
  const ids = new Set<string>();
  for (const id of state.openAsks) {
    const agentId = state.askAgents[id];
    if (agentId) ids.add(agentId);
  }
  return ids;
}

function parseApproval(toolUseId: string, toolName: unknown, value: unknown): ClaudeApproval | null {
  if (!value || typeof value !== 'object') return null;
  const a = value as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const name = str(a.toolName) ?? str(toolName);
  if (!name) return null;
  return {
    toolUseId,
    toolName: name,
    input: a.input && typeof a.input === 'object' && !Array.isArray(a.input) ? (a.input as Record<string, unknown>) : {},
    inputTruncated: a.inputTruncated === true,
    description: str(a.description),
    title: str(a.title),
    reason: str(a.reason),
    blockedPath: str(a.blockedPath),
    alwaysAllow: Array.isArray(a.alwaysAllow) && a.alwaysAllow.length > 0 ? (a.alwaysAllow as Record<string, unknown>[]) : null,
    // Missing flags read as the cautious choice.
    oneTap: a.oneTap === true,
    defaultToNo: a.defaultToNo !== false,
    agentId: str(a.agentId),
  };
}

export function reduceClaudeEvents(
  events: ClaudeStreamEvent[],
  from: ClaudeRenderState = initialClaudeState,
): ClaudeRenderState {
  return events.reduce(reduceClaudeEvent, from);
}

