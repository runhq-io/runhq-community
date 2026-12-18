/**
 * Pure parsing of a `claude` CLI transcript (`<sessionId>.jsonl`) into the two
 * things the chat surface needs: a **summary** for the session list, and a
 * **replayable event stream** for the conversation itself.
 *
 * The load-bearing observation: a transcript's `user` / `assistant` records are
 * structurally identical to the live `--output-format stream-json` events —
 * both wrap `message: { role, content }` with the same content blocks. So the
 * history and the live stream can flow through one client-side reducer instead
 * of two renderers that drift apart. Everything else in the file is CLI
 * bookkeeping (queue operations, hook attachments, mode latches, file-history
 * snapshots) and is dropped.
 *
 * Two record flags are honoured, and nothing else is guessed at:
 * - `isSidechain: true` — a sub-agent's private conversation. The main thread
 *   already shows the Task tool card, so these are dropped.
 * - `isMeta: true` — content the CLI injected rather than the user typing it.
 *   On the live stream the same content is flagged `isSynthetic: true`
 *   instead; {@link isCliInjectedUserEvent} reads both.
 */

import { CLAUDE_GOAL_STATUS_EVENT, claudeGoalStatusRecord, isSignInRefusalMessage, isUsageLimitMessage, localCommandRecord } from '@runhq/server-protocol';
import { sanitizeUserContent, type ClaudeUserContentBlock } from './sessionSettings.js';

export interface TranscriptRecord {
  type?: string;
  [key: string]: unknown;
}

/** A stream-json event (or a synthetic `runhq:*` one), as the client reducer consumes it. */
export interface ClaudeStreamEvent {
  type: string;
  subtype?: string;
  [key: string]: unknown;
}

export interface ClaudeSessionSummary {
  sessionId: string;
  /** Display name: the CLI's custom title, else the first thing the user asked. */
  title: string;
  /**
   * The CLI's own name for the session (`--name`, or `/rename`), verbatim, or
   * null when it has none. A job's coder is launched with `--name task:<id>`,
   * which is how the conversation that belongs to a job is recognised.
   */
  name: string | null;
  /** The most recent user prompt, for the list's second line. */
  lastPrompt: string | null;
  /** First record's timestamp (epoch ms), or null when the file has none. */
  createdAt: number | null;
  /** File mtime (epoch ms) — when the conversation was last written to. */
  updatedAt: number;
  sizeBytes: number;
  cwd: string | null;
  gitBranch: string | null;
  model: string | null;
  /**
   * The file has records, but none of the `user`/`assistant` shape the chat
   * renders — a transcript format this version of RunHQ cannot read. Surfaced
   * rather than shown as an empty conversation.
   */
  unreadable?: boolean;
}

/** Parse JSONL text into records, skipping blank and malformed lines. */
export function parseTranscriptLines(text: string): TranscriptRecord[] {
  const out: TranscriptRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed as TranscriptRecord);
    } catch {
      // A partial first/last line is expected when we read a bounded head or
      // tail slice of a large file — skipping is the correct behaviour, not an
      // error.
    }
  }
  return out;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function messageOf(record: TranscriptRecord): { role?: unknown; content?: unknown } | null {
  const message = record.message;
  return message && typeof message === 'object' ? (message as { role?: unknown; content?: unknown }) : null;
}

/** Plain text a user record carries, ignoring tool results. Empty when it is only tool traffic. */
export function userText(record: TranscriptRecord): string {
  const message = messageOf(record);
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('');
}

/** True for a record that represents something a person actually typed. */
export function isHumanPrompt(record: TranscriptRecord): boolean {
  return record.type === 'user' && !record.isSidechain && !record.isMeta && userText(record).trim().length > 0;
}

/** Collapse a prompt to a single line for list display. */
export function promptToTitle(prompt: string, maxLength = 80): string {
  const flat = prompt.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLength) return flat;
  return flat.slice(0, maxLength - 1).trimEnd() + '…';
}

function timestampOf(record: TranscriptRecord): number | null {
  const raw = record.timestamp;
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export interface SummarizeArgs {
  sessionId: string;
  /** Records parsed from the head of the file (title + first prompt live here). */
  headRecords: TranscriptRecord[];
  /** Records parsed from the tail of the file (latest prompt/title live here). */
  tailRecords: TranscriptRecord[];
  sizeBytes: number;
  updatedAt: number;
}

/**
 * Build a session summary from bounded head/tail slices. Never reads the whole
 * file: transcripts routinely reach tens of megabytes and a session list would
 * otherwise cost hundreds of megabytes of I/O.
 */
export function summarizeTranscript(args: SummarizeArgs): ClaudeSessionSummary {
  const { sessionId, headRecords, tailRecords, sizeBytes, updatedAt } = args;
  const all = [...headRecords, ...tailRecords];

  let customTitle: string | null = null;
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let model: string | null = null;
  let lastPrompt: string | null = null;

  for (const record of all) {
    if (record.type === 'custom-title') customTitle = asString(record.customTitle) ?? customTitle;
    if (record.type === 'last-prompt') lastPrompt = asString(record.lastPrompt) ?? lastPrompt;
    cwd = asString(record.cwd) ?? cwd;
    gitBranch = asString(record.gitBranch) ?? gitBranch;
    if (record.type === 'assistant') {
      const message = messageOf(record);
      if (message) model = asString((message as { model?: unknown }).model) ?? model;
    }
  }

  // The `last-prompt` record is the CLI's own pointer at the latest prompt, but
  // it is only rewritten at certain points; a human prompt found later in the
  // tail is fresher, so it wins.
  for (const record of tailRecords) {
    if (isHumanPrompt(record)) lastPrompt = userText(record);
  }

  const firstPrompt = headRecords.find(isHumanPrompt);
  const title = customTitle
    ? promptToTitle(customTitle)
    : firstPrompt
      ? promptToTitle(userText(firstPrompt))
      : lastPrompt
        ? promptToTitle(lastPrompt)
        : 'Untitled session';

  const createdAt = headRecords.map(timestampOf).find((ms): ms is number => ms != null) ?? null;

  // Records exist, yet none carries a message: the format we parse is not the
  // format on disk. Say so loudly — once per file — and flag the summary.
  const hasMessages = all.some((r) => (r.type === 'user' || r.type === 'assistant') && messageOf(r) !== null);
  const unreadable = all.length > 0 && !hasMessages;
  if (unreadable) {
    console.error(`[ClaudeCode] transcript ${sessionId} has ${all.length} records but no user/assistant messages in the shape this build reads (types: ${[...new Set(all.map((r) => String(r.type)))].join(',')}) — the CLI's transcript format may have changed; see claudeCliContract.ts`);
  }

  return {
    sessionId,
    title,
    name: customTitle,
    ...(unreadable ? { unreadable: true } : {}),
    lastPrompt: lastPrompt ? promptToTitle(lastPrompt, 160) : null,
    createdAt,
    updatedAt,
    sizeBytes,
    cwd,
    gitBranch,
    model,
  };
}

/**
 * The working directory a transcript claims. The on-disk directory name is a
 * lossy slug (`/a/b.c` and `/a/b-c` collide), so this is what callers verify
 * against before trusting a file.
 */
export function transcriptCwd(records: TranscriptRecord[]): string | null {
  for (const record of records) {
    const cwd = asString(record.cwd);
    if (cwd) return cwd;
  }
  return null;
}

/**
 * Cap on a single text / thinking / tool-result field in replayed history.
 *
 * A tool result can be enormous — reading a large file, a long test run — and
 * the byte budget below keeps at least one event no matter its size, so an
 * uncapped field would put megabytes on the wire to a phone for one turn. 32 KB
 * is far more than a collapsed card ever shows, and the elision is visible
 * rather than silent. Live output is NOT truncated: it streams as it happens
 * and the ring buffer already bounds it.
 */
const MAX_REPLAYED_FIELD_CHARS = 32 * 1024;

const TRUNCATION_NOTE = '\n… (earlier output truncated for replay)';

function truncateField(text: string): string {
  if (text.length <= MAX_REPLAYED_FIELD_CHARS) return text;
  // Keep the END: the tail of a command's output is what says whether it worked.
  return TRUNCATION_NOTE.trimStart() + '\n' + text.slice(-MAX_REPLAYED_FIELD_CHARS);
}

/**
 * Caps on the pictures a replay carries.
 *
 * An image block is base64, and the text cap above is useless against it:
 * keeping the tail of a base64 string yields garbage, not a smaller picture.
 * So an image is either replayed whole or replaced by a placeholder that says
 * one was there — never shortened.
 *
 * The composer downscales what it sends (long edge 1568px, the size the API
 * itself works at), so a real screenshot lands well under the per-image cap and
 * survives a reload intact. The caps exist for what arrives from elsewhere: a
 * full-resolution photo attached in the terminal's own TUI, where shipping
 * megabytes to a phone on every reconnect to draw a 240px thumbnail is not a
 * trade worth making.
 */
const MAX_REPLAYED_IMAGE_CHARS = 1_500_000;
/** The pictures one replay (a seed, an archive page) may carry, in base64 chars. */
export const DEFAULT_MAX_IMAGE_CHARS = 3_000_000;

/** Decoded byte size of a base64 payload, near enough for a label. */
function base64Bytes(chars: number): number {
  return Math.floor((chars * 3) / 4);
}

interface ImageBlockInfo {
  chars: number;
  mediaType: string;
  /** True for an image a tool returned (a screenshot, a `Read` of a PNG). */
  inToolResult: boolean;
}

function isImageBlock(block: unknown): block is { type: 'image'; source: { data: string; media_type?: string } } {
  if (!block || typeof block !== 'object') return false;
  const b = block as { type?: unknown; source?: unknown };
  if (b.type !== 'image') return false;
  const source = b.source as { type?: unknown; data?: unknown } | undefined;
  return !!source && typeof source === 'object' && source.type === 'base64' && typeof source.data === 'string';
}

function imageInfo(block: { source: { data: string; media_type?: string } }, inToolResult: boolean): ImageBlockInfo {
  return {
    chars: block.source.data.length,
    mediaType: typeof block.source.media_type === 'string' ? block.source.media_type : 'image/png',
    inToolResult,
  };
}

/**
 * The placeholder that stands in for a payload we chose not to replay. It is
 * deliberately NOT a valid image block — nothing downstream can mistake it for
 * one — and it names the size so the reader is told what they are missing.
 */
function elidedImage(info: ImageBlockInfo): Record<string, unknown> {
  return { type: 'image', runhqElided: { mediaType: info.mediaType, bytes: base64Bytes(info.chars) } };
}

/**
 * Rewrite every image block in an event, keeping the ones `keep` accepts and
 * replacing the rest with {@link elidedImage}. Structure is otherwise
 * untouched: a tool result still pairs with its call.
 */
export function transformImageBlocks(
  event: ClaudeStreamEvent,
  keep: (info: ImageBlockInfo) => boolean,
): ClaudeStreamEvent {
  const message = event.message;
  if (!message || typeof message !== 'object') return event;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return event;

  let changed = false;
  const mapBlock = (block: unknown, inToolResult: boolean): unknown => {
    if (isImageBlock(block)) {
      const info = imageInfo(block, inToolResult);
      if (keep(info)) return block;
      changed = true;
      return elidedImage(info);
    }
    return block;
  };

  const next = content.map((block) => {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result') {
      const inner = (block as { content?: unknown }).content;
      if (!Array.isArray(inner)) return block;
      const before = changed;
      const mapped = inner.map((c) => mapBlock(c, true));
      return changed !== before ? { ...(block as object), content: mapped } : block;
    }
    return mapBlock(block, false);
  });
  if (!changed) return event;
  return { ...event, message: { ...(message as object), content: next } };
}

/** Base64 chars of the images a reader would actually see (tool images are not drawn). */
export function replayedImageChars(event: ClaudeStreamEvent): number {
  let chars = 0;
  transformImageBlocks(event, (info) => {
    if (!info.inToolResult) chars += info.chars;
    return true;
  });
  return chars;
}

/**
 * Is this event a preview of a message still being streamed? With
 * `--include-partial-messages` the CLI narrates each reply as it arrives — a
 * `stream_event` per token, tool-input fragment, thinking fragment and
 * signature, plus a `thinking_tokens` counter per thinking fragment — and
 * then files the whole message as one `assistant` event. The preview exists
 * for a viewer watching live; it says nothing the message does not.
 */
export function isStreamPreviewEvent(event: ClaudeStreamEvent): boolean {
  return event.type === 'stream_event' || (event.type === 'system' && event.subtype === 'thinking_tokens');
}

/**
 * Does this event end the preview that came before it? The message the
 * preview was narrating (`assistant`), or the end of the turn without one —
 * the CLI's `result` (an interrupted or failed turn never files its message)
 * or the process going away. After any of these a replay reduces to the same
 * screen with the preview or without it, and a replay measured on the
 * dogfood server was 56–57 % preview by bytes (990 KB and 1.38 MB frames).
 */
export function endsStreamPreview(event: ClaudeStreamEvent): boolean {
  return event.type === 'assistant' || event.type === 'result' || event.type === 'runhq:exited';
}

/**
 * The per-event image bound, applied wherever an event is buffered for replay:
 * a tool's image is dropped outright (no surface draws one — the activity line
 * is a single line of prose), and a picture past the per-image cap is elided.
 */
export function boundReplayedImages(event: ClaudeStreamEvent): ClaudeStreamEvent {
  return transformImageBlocks(event, (info) => !info.inToolResult && info.chars <= MAX_REPLAYED_IMAGE_CHARS);
}

/**
 * Bound the size of one replayed event by shortening its long text fields.
 * Structure is untouched — a tool card still pairs with its call, it just shows
 * the tail of a huge output.
 *
 * Image payloads are deliberately NOT reachable from here: `source.data` is
 * neither `text`, `thinking` nor `tool_result` text, and keeping the tail of a
 * base64 string would produce a corrupt image rather than a smaller one.
 * {@link boundReplayedImages} bounds those instead, by elision.
 */
export function truncateReplayedContent(event: ClaudeStreamEvent): ClaudeStreamEvent {
  const message = event.message;
  if (!message || typeof message !== 'object') return event;
  const content = (message as { content?: unknown }).content;

  if (typeof content === 'string') {
    const truncated = truncateField(content);
    if (truncated === content) return event;
    return { ...event, message: { ...(message as object), content: truncated } };
  }
  if (!Array.isArray(content)) return event;

  let changed = false;
  const next = content.map((block) => {
    if (!block || typeof block !== 'object') return block;
    const b = block as Record<string, unknown>;
    for (const field of ['text', 'thinking'] as const) {
      if (typeof b[field] === 'string') {
        const truncated = truncateField(b[field] as string);
        if (truncated !== b[field]) {
          changed = true;
          return { ...b, [field]: truncated };
        }
      }
    }
    if (b.type === 'tool_result') {
      if (typeof b.content === 'string') {
        const truncated = truncateField(b.content);
        if (truncated !== b.content) {
          changed = true;
          return { ...b, content: truncated };
        }
      } else if (Array.isArray(b.content)) {
        let innerChanged = false;
        const inner = b.content.map((c) => {
          if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
            const truncated = truncateField((c as { text: string }).text);
            if (truncated !== (c as { text: string }).text) {
              innerChanged = true;
              return { ...(c as object), text: truncated };
            }
          }
          return c;
        });
        if (innerChanged) {
          changed = true;
          return { ...b, content: inner };
        }
      }
    }
    return block;
  });
  if (!changed) return event;
  return { ...event, message: { ...(message as object), content: next } };
}

/**
 * Thinking blocks carry a multi-kilobyte `signature` that is meaningless to a
 * renderer. Dropping it keeps far more real conversation inside the replay and
 * transcript byte budgets.
 */
export function stripThinkingSignatures(event: ClaudeStreamEvent): ClaudeStreamEvent {
  const message = event.message;
  if (!message || typeof message !== 'object') return event;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return event;
  let changed = false;
  const next = content.map((block) => {
    if (block && typeof block === 'object' && 'signature' in (block as object)) {
      changed = true;
      const { signature: _signature, ...rest } = block as Record<string, unknown>;
      return rest;
    }
    return block;
  });
  if (!changed) return event;
  return { ...event, message: { ...(message as object), content: next } };
}

/**
 * A tool result the CLI files as a `user` event also carries the tool's raw
 * return value beside the message, as `tool_use_result` — the CLI's own
 * record for its transcript, which no RunHQ surface reads. It duplicates the
 * result already in `message.content`, unbounded: the file a Read returned in
 * full, a screenshot's base64 a second time after {@link boundReplayedImages}
 * elided the copy the message carries (a dogfood replay held 264 KB of it in
 * 1.38 MB, one screenshot 185 KB of that). Dropped at the same point as the
 * thinking signatures, for the same reason.
 */
export function stripToolUseResult(event: ClaudeStreamEvent): ClaudeStreamEvent {
  if (!('tool_use_result' in event)) return event;
  const { tool_use_result: _toolUseResult, ...rest } = event;
  return rest;
}

/**
 * Is this `user` event content the CLI put into the conversation itself —
 * a loaded skill's body, injected context — rather than something the person
 * said or a tool result? The CLI does not show it in its own transcript view
 * either. Verified on claude 2.1.267: a `Skill` call's markdown arrives on the
 * live stream as `{ type:'user', isSynthetic:true }` and is filed in the
 * transcript as `isMeta:true`; the person's own echo (`isReplay`), tool
 * results and the interrupt marker carry neither flag.
 */
export function isCliInjectedUserEvent(event: { type?: string; isMeta?: unknown; isSynthetic?: unknown; [key: string]: unknown }): boolean {
  return event.type === 'user' && (event.isMeta === true || event.isSynthetic === true);
}

/**
 * Does this event start a tool call? Claude's stream (and the Codex trace
 * mapper, which speaks the same shape) emits each `tool_use` block in an
 * `assistant` event once, before the tool runs. Partial deltas are
 * `stream_event`s and are not counted.
 */
export function startsToolCall(event: ClaudeStreamEvent): boolean {
  if (event.type !== 'assistant') return false;
  const content = (event.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) && content.some((block) => !!block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_use');
}

export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The last `limit` turns of a conversation as a reader would list them: what
 * the person said and what Claude replied, in order. Tool traffic, thinking,
 * partial deltas and the server's own announcements are not turns. A reply
 * the CLI emits as several events under one message id is one turn.
 */
export function conversationTurns(events: ClaudeStreamEvent[], limit: number): ConversationTurn[] {
  const turns: (ConversationTurn & { messageId?: string })[] = [];
  for (const event of events) {
    if (event.type !== 'user' && event.type !== 'assistant') continue;
    const message = event.message as { id?: unknown; content?: unknown } | undefined;
    const text = spokenText(message?.content);
    if (!text) continue;
    if (event.type === 'user') {
      turns.push({ role: 'user', content: text });
      continue;
    }
    const messageId = typeof message?.id === 'string' ? message.id : undefined;
    const last = turns[turns.length - 1];
    if (last && last.role === 'assistant' && messageId && last.messageId === messageId) {
      last.content += text;
    } else {
      turns.push({ role: 'assistant', content: text, messageId });
    }
  }
  return turns.slice(-limit).map(({ role, content }) => ({ role, content }));
}

/** The text a message's content says, or '' for one that says nothing (tool traffic, thinking). */
function spokenText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      if (b.type === 'image') return '[image]';
      return '';
    })
    .join('');
}

/**
 * A `/goal` change the CLI filed (`attachment` of type `goal_status`, see
 * @runhq/server-protocol claudeGoal) as the event the server forwards live,
 * so a reloaded conversation shows the goal it left running.
 */
export function goalStatusEvent(record: TranscriptRecord): ClaudeStreamEvent | null {
  const attachment = record.attachment as { type?: unknown } | undefined;
  if (!attachment || attachment.type !== 'goal_status') return null;
  const goal = claudeGoalStatusRecord(attachment);
  if (!goal) return null;
  const at = Date.parse(asString(record.timestamp) ?? '');
  return { type: CLAUDE_GOAL_STATUS_EVENT, goal, at: Number.isFinite(at) ? at : null };
}

/**
 * What a slash command the CLI runs itself printed (`/recap`, `/goal`, …).
 * The transcript files it as `{ type:'system', subtype:'local_command',
 * content:'<local-command-stdout>…</local-command-stdout>', commandRun }`;
 * the live stream sends the same output as an assistant message from the
 * `<synthetic>` model carrying `local_command_run` (verified on 2.1.337).
 * The reload is given the live shape, so both are read one way.
 */
export function localCommandOutputEvent(record: TranscriptRecord): ClaudeStreamEvent | null {
  if (record.subtype !== 'local_command' || !record.commandRun || typeof record.commandRun !== 'object') return null;
  const content = asString(record.content);
  const output = content ? localCommandRecord(content) : null;
  if (!output || output.kind !== 'output' || !output.text) return null;
  const uuid = asString(record.uuid);
  const event: ClaudeStreamEvent = {
    type: 'assistant',
    message: { id: uuid ?? undefined, model: '<synthetic>', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: output.text }] },
    local_command_run: record.commandRun,
  };
  if (uuid) event.uuid = uuid;
  const timestamp = asString(record.timestamp);
  if (timestamp) event.timestamp = timestamp;
  return event;
}

/** Convert one transcript record to the stream event it corresponds to, or null to drop it. */
export function recordToEvent(record: TranscriptRecord): ClaudeStreamEvent | null {
  if (record.isSidechain) return null;
  return conversationRecordToEvent(record);
}

/**
 * {@link recordToEvent} for a record of whichever conversation a file holds —
 * the main thread's, or (in a subagent's own transcript, every record of which
 * is `isSidechain`) the subagent's. See subagentTranscript.ts.
 */
export function conversationRecordToEvent(record: TranscriptRecord): ClaudeStreamEvent | null {
  if (record.type === 'attachment') return goalStatusEvent(record);
  if (record.type === 'system') return localCommandOutputEvent(record);
  if (record.type !== 'user' && record.type !== 'assistant') return null;
  const message = messageOf(record);
  if (!message) return null;
  if (isCliInjectedUserEvent(record)) return null;
  const event: ClaudeStreamEvent = { type: record.type, message };
  const uuid = asString(record.uuid);
  if (uuid) event.uuid = uuid;
  const timestamp = asString(record.timestamp);
  if (timestamp) event.timestamp = timestamp;
  // The CLI's own classification of a failure it filed as a message
  // (`authentication_failed`) — on the live event and on file alike. Without
  // it a replayed sign-in refusal reads as any other error.
  const error = asString(record.error);
  if (error && record.type === 'assistant') event.error = error;
  // …and what it filed about the failure: a usage limit names the limit and
  // its reset (`apiErrorParams.rate_limit_info`). On file the keys are
  // camelCase; the live stream spells them `api_error` / `api_error_params`,
  // so the replay is given the live spelling and is read one way.
  if (record.type === 'assistant') {
    const apiError = asString(record.apiError);
    if (apiError) event.api_error = apiError;
    if (record.apiErrorParams && typeof record.apiErrorParams === 'object') event.api_error_params = record.apiErrorParams;
  }
  return boundReplayedImages(truncateReplayedContent(stripThinkingSignatures(event)));
}

/**
 * What the conversation ends asking that the CLI refused to run for want of a
 * sign-in, oldest first — what the next process to resume it must send again.
 *
 * A refused turn reached no model. The CLI files the prompt and, right after
 * it, its refusal ({@link isSignInRefusalMessage}); the conversation then
 * reads as asked and the process stays idle, so after the sign-in nothing runs
 * unless the prompt is sent again. The transcript is where this lives because
 * it is the one record that outlives the server: a deploy or restart between
 * the refusal and the sign-in loses anything held in memory, and the person
 * signs in to a chat that does nothing.
 *
 * Every kind of refusal is filed that way — never signed in, an expired login
 * whose refresh failed, and a 401 from the API alike (verified on 2.1.299,
 * pinned in claudeCliContract.live.test.ts). The live `result` that also says
 * so (`api_error_status: 401`) is never filed, so it is not what this reads.
 *
 * Read from the end: each refusal with the prompt it answered, back to the
 * first thing that is not such a pair (an answer, a tool result, a turn that
 * failed for another reason). A prompt re-sent while still signed out is
 * refused again and filed again — the same message, so it is sent once.
 * Content is the raw record's, not the replay's trimmed copy.
 */
export function refusedForSignIn(records: TranscriptRecord[]): Array<string | ClaudeUserContentBlock[]> {
  return trailingRefusedPrompts(records, isSignInRefusalMessage);
}

/**
 * What the conversation ends asking that the CLI refused because the account
 * hit a usage limit ({@link isUsageLimitMessage}) — filed exactly like a
 * sign-in refusal: the prompt, then the CLI's synthetic, tagged refusal
 * (verified on file from 2.1.30x: `error: "rate_limit"`, `apiError:
 * "usage_limit_reached"`, "You've hit your session limit · resets 9:50am").
 *
 * Unlike a sign-in refusal this is not sent the moment a process resumes the
 * conversation — the limit may well still hold. It is HELD by the process and
 * sent when the workspace's Claude account has room again (see
 * `ClaudeCodeSessionManager.retryUsageLimited`).
 */
export function refusedForUsageLimit(records: TranscriptRecord[]): Array<string | ClaudeUserContentBlock[]> {
  return trailingRefusedPrompts(records, isUsageLimitMessage, USAGE_LIMIT_CONTINUATION);
}

/**
 * What is sent to carry on a conversation whose refused turn no message of
 * ours started: one the CLI started by itself (a background task's
 * notification, `origin.kind: "task-notification"`), or one refused partway
 * through its work (after a tool result). What it was doing is already in the
 * conversation; it only needs a turn — and sending the turn's prompt again
 * would start the task over.
 */
export const USAGE_LIMIT_CONTINUATION = 'The usage limit that stopped you has reset. Carry on from where you left off.';

/** A user record the CLI wrote by itself (a task notification), not a message sent to it. */
function isCliStartedTurn(record: TranscriptRecord): boolean {
  const origin = record.origin as { kind?: unknown } | undefined;
  return !!origin && typeof origin === 'object' && origin.kind !== undefined && origin.kind !== 'human';
}

/**
 * Read from the end: each refusal with what to send to run its turn again.
 * A refusal answering a message sent to the CLI is that message. One with no
 * such message before it (a tool result, a turn the CLI started) is
 * `continuation` when the caller has one, and ends the read when not.
 */
function trailingRefusedPrompts(
  records: TranscriptRecord[],
  isRefusal: (record: TranscriptRecord) => boolean,
  continuation?: string,
): Array<string | ClaudeUserContentBlock[]> {
  const turns = records.filter((r) => !r.isSidechain && (r.type === 'user' || r.type === 'assistant') && !isCliInjectedUserEvent(r));
  const refused: Array<string | ClaudeUserContentBlock[]> = [];
  let i = turns.length - 1;
  while (i >= 1 && isRefusal(turns[i])) {
    const prompt = turns[i - 1];
    const sent = prompt.type === 'user' && !(continuation && isCliStartedTurn(prompt)) ? promptContent(prompt) : null;
    const content = sent ?? continuation ?? null;
    if (content === null) break;
    refused.push(content);
    i -= 2;
  }
  refused.reverse();
  const seen = new Set<string>();
  return refused.filter((content) => {
    const key = JSON.stringify(content);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What a person sent in a user record, in the shape a user turn is written in; null for anything else (tool results). */
function promptContent(record: TranscriptRecord): string | ClaudeUserContentBlock[] | null {
  const content = messageOf(record)?.content;
  if (typeof content === 'string') return content.trim() ? content : null;
  return sanitizeUserContent(content);
}

export interface TranscriptEvents {
  events: ClaudeStreamEvent[];
  /** True when older events were dropped to stay inside the byte budget. */
  trimmed: boolean;
  /**
   * Whether the conversation was mid-turn at the end of the records: the last
   * thing on file is a prompt, or an assistant message that stopped to use a
   * tool. A watcher opening the conversation then should show it as working;
   * one that completed its turn should not.
   */
  inFlight: boolean;
}

/**
 * The settings a conversation is currently running with, as its transcript
 * records them — verified against claude 2.1.263:
 *
 *   - the model is the one on the latest assistant message. The CLI restores
 *     it on `--resume` (a flagless resume continues on it), so this is what a
 *     re-attached process will actually use.
 *   - the permission mode is whichever of two records said it last: a
 *     `permission-mode` record, which the TUI appends when a run starts and
 *     whenever the mode changes (shift+tab, a live set_permission_mode), and
 *     the `permissionMode` the CLI stamps on every user turn — the only place
 *     a stream-json run records it, since that transport writes no
 *     `permission-mode` record at start (verified 2.1.266; seen on 2.1.280 in
 *     a chat-driven job coder launched with --dangerously-skip-permissions).
 *     It is NOT restored on resume — a resume without a flag comes back in
 *     `default` — which is why every relaunch has to pass it explicitly.
 *
 * What the transcript can NOT say is a mode changed live with no prompt after
 * it: a stream-json run's set_permission_mode writes nothing (verified
 * 2.1.280). RunHQ records the modes its own processes run in for that — see
 * conversationModes.ts — and `permissionModeAt` is how that record and this
 * one are told apart by age.
 */
export interface TranscriptSettings {
  model: string | null;
  permissionMode: string | null;
  /**
   * When `permissionMode` was recorded (epoch ms): the user turn's own
   * timestamp, or — a `permission-mode` record carries none — the latest
   * timestamp before it, the moment it cannot predate. Null when nothing
   * dated precedes it, or there is no mode on file.
   */
  permissionModeAt: number | null;
}

export function transcriptSettings(records: TranscriptRecord[]): TranscriptSettings {
  let model: string | null = null;
  let permissionMode: string | null = null;
  let permissionModeAt: number | null = null;
  let lastAt: number | null = null;
  for (const record of records) {
    lastAt = timestampOf(record) ?? lastAt;
    if (record.type === 'assistant') {
      const message = messageOf(record);
      const m = message ? asString((message as { model?: unknown }).model) : null;
      // `<synthetic>` marks an error the CLI reported in message clothing, not a model.
      if (m && !m.startsWith('<')) model = m;
    } else if (record.type === 'permission-mode' || record.type === 'user') {
      const mode = asString(record.permissionMode);
      if (mode) {
        permissionMode = mode;
        permissionModeAt = lastAt;
      }
    }
  }
  return { model, permissionMode, permissionModeAt };
}

/** See {@link TranscriptEvents.inFlight}. */
export function transcriptInFlight(events: ClaudeStreamEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === 'assistant') {
      const stop = (event.message as { stop_reason?: unknown } | undefined)?.stop_reason;
      return stop === 'tool_use' || stop == null;
    }
    if (event.type === 'user') return true;
  }
  return false;
}

const DEFAULT_TRANSCRIPT_BUDGET_BYTES = 1_500_000;

/**
 * The records of the conversation's CURRENT branch, by uuid — or null when
 * the records carry no chain to follow (a fixture, a format without
 * `parentUuid`), in which case every record is the conversation.
 *
 * A transcript is a tree, not a list: every entry names its `parentUuid`,
 * and resuming at an earlier entry (`--resume-session-at`, the terminal's
 * /rewind) makes the next message a sibling of what came after it. The CLI
 * reads the conversation by walking back from its newest entry (verified on
 * 2.1.337: after a rewind and a new message, a plain `--resume` knows only
 * the new branch), so the abandoned turns stay in the file but are not the
 * conversation any more — reading the file top to bottom would show both.
 *
 * `leaf` names the entry to walk back from; default the newest one in the
 * file. A compaction boundary has no `parentUuid` but keeps the entry it
 * summarised as `logicalParentUuid`, so the walk continues through it and
 * what was said before a compaction is still shown.
 *
 * A leaf that is not among `records` (older than a bounded read) yields an
 * empty chain: nothing of a branch that cannot be found is shown, rather
 * than the wrong one.
 */
export function activeChain(records: TranscriptRecord[], leaf?: string | null): Set<string> | null {
  const byUuid = new Map<string, TranscriptRecord>();
  let newest: string | null = null;
  let chained = false;
  for (const record of records) {
    if (record.isSidechain) continue;
    const uuid = asString(record.uuid);
    if (!uuid) continue;
    if ('parentUuid' in record || 'logicalParentUuid' in record) chained = true;
    byUuid.set(uuid, record);
    newest = uuid;
  }
  if (!chained) return null;
  const start = leaf ?? newest;
  const chain = new Set<string>();
  let current: string | null = start;
  while (current && !chain.has(current)) {
    const record = byUuid.get(current);
    if (!record) break;
    chain.add(current);
    current = asString(record.parentUuid) ?? asString(record.logicalParentUuid);
  }
  return chain;
}

/**
 * Where a conversation resumes so that the person's message `uuid` and
 * everything after it are gone: the entry the message was written after
 * (its `parentUuid`) — what `--resume-session-at` takes. `{ at: null }` when
 * the message is the conversation's very first entry (nothing precedes it);
 * null when no message of the person's has that uuid.
 */
export function branchPointBefore(records: TranscriptRecord[], uuid: string): { at: string | null } | null {
  for (const record of records) {
    if (record.isSidechain || record.type !== 'user' || asString(record.uuid) !== uuid) continue;
    // Something the person said — not tool results flowing back, not the CLI's own context.
    if (record.isMeta || promptContent(record) === null) return null;
    return { at: asString(record.parentUuid) };
  }
  return null;
}

/**
 * Fold records into a replayable event stream, newest-first-truncated: when the
 * conversation exceeds the budget the **oldest** events are dropped and the
 * result is flagged `trimmed`, so the user always lands on the recent context
 * rather than a truncated beginning.
 */
export function transcriptToEvents(
  records: TranscriptRecord[],
  options: { maxBytes?: number; maxImageChars?: number; leaf?: string | null } = {},
): TranscriptEvents {
  const maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_BUDGET_BYTES;
  const maxImageChars = options.maxImageChars ?? DEFAULT_MAX_IMAGE_CHARS;
  const events: ClaudeStreamEvent[] = [];
  let bytes = 0;
  let imageChars = 0;
  let trimmed = false;
  // Only the current branch is the conversation (see activeChain).
  const chain = activeChain(records, options.leaf);

  for (let i = records.length - 1; i >= 0; i--) {
    if (chain) {
      const uuid = asString(records[i].uuid);
      if (uuid && !chain.has(uuid)) continue;
    }
    const raw = recordToEvent(records[i]);
    if (!raw) continue;
    // Pictures have their own allowance, and the newest ones get it. Charging
    // them to the conversation budget instead would let one screenshot evict
    // every message before it; elided ones keep their turn, just not their
    // bytes.
    const event = transformImageBlocks(raw, (info) => {
      if (imageChars + info.chars > maxImageChars) return false;
      imageChars += info.chars;
      return true;
    });
    let size: number;
    try {
      size = JSON.stringify(event).length - replayedImageChars(event);
    } catch {
      size = 512;
    }
    if (events.length > 0 && bytes + size > maxBytes) {
      trimmed = true;
      break;
    }
    bytes += size;
    events.push(event);
  }

  events.reverse();
  return { events, trimmed, inFlight: transcriptInFlight(events) };
}
