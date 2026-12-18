/**
 * Presentation helpers for the Claude Code chat surfaces.
 *
 * Web and React Native draw different widgets but must describe the same
 * conversation identically — the same tool-card label, the same "2h ago", the
 * same resume command. Anything that turns data into a string lives here so the
 * two surfaces cannot drift.
 */

import { claudeToolPhrase, humanizeToolName, truncateToolText, type ClaudeToolSubjectStyle } from '@runhq/server-protocol';
import { deployRelativeTime } from '../deploy/deployFormat';
import type { ClaudeToolCall, ClaudeTurn } from './reducer';

/**
 * One Claude Code conversation as the server's session catalog describes it.
 * Mirrors `ClaudeSessionSummary` in `server/src/services/claudeSessions`.
 */
export interface ClaudeSessionSummary {
  sessionId: string;
  title: string;
  lastPrompt: string | null;
  createdAt: number | null;
  updatedAt: number;
  sizeBytes: number;
  cwd: string | null;
  gitBranch: string | null;
  model: string | null;
  /** The CLI's own name for the session (`--name` / `/rename`), or null. */
  name?: string | null;
  /** The chat process currently attached to this conversation, if any. */
  liveInstanceId?: string | null;
  /** The terminal whose `claude` is currently driving this conversation, if any. */
  liveTerminalId?: string | null;
  /** The job's own conversation — the one its coder was launched as `--name task:<id>`. */
  isJobConversation?: boolean;
}

/**
 * The most useful argument of a tool call, for the collapsed card header — the
 * command for Bash, the path for a file tool, the pattern for a search.
 */
export function claudeToolSummary(tool: ClaudeToolCall): string {
  const input = (tool.input ?? {}) as Record<string, unknown>;
  const pick = (key: string): string | null => (typeof input[key] === 'string' ? (input[key] as string) : null);

  switch (tool.name) {
    case 'Bash':
      return pick('command') ?? '';
    case 'Edit':
    case 'Write':
    case 'Read':
    case 'NotebookEdit':
      return pick('file_path') ?? '';
    case 'Glob':
    case 'Grep':
      return pick('pattern') ?? '';
    case 'Task':
      return pick('description') ?? '';
    case 'WebFetch':
      return pick('url') ?? '';
    case 'TodoWrite':
      return Array.isArray(input.todos) ? `${input.todos.length} items` : '';
    default: {
      try {
        const serialized = JSON.stringify(input);
        if (!serialized || serialized === '{}') return '';
        return serialized.length > 80 ? serialized.slice(0, 80) + '…' : serialized;
      } catch {
        return '';
      }
    }
  }
}

/**
 * One quiet line per tool call, in the spirit of the Claude Code terminal:
 * an action and its subject — "Read `src/foo.ts`", "Searched for "pattern"",
 * "Ran `pnpm test`" — and, when a result is worth a word, a terse note. Never
 * JSON, never an argument dump: the audience is a person reading prose on a
 * phone, and the call is a beat between paragraphs, not a widget.
 */
export interface ClaudeToolLine {
  /** The action, past tense, e.g. "Read", "Searched for". */
  verb: string;
  /** What it acted on, or null when the call had nothing identifying. */
  subject: string | null;
  /** How to set the subject: a path/command, a search term, or plain words. */
  subjectStyle: ClaudeToolSubjectStyle;
  /** A terse trailing note — "3 results", "not found" — or null. */
  note: string | null;
  /**
   * `interrupted`: the call's turn ended without its result (see
   * `ClaudeToolCall.interrupted`) — it is not running, and whether it took
   * effect is unknown. Only `pending` may be drawn as work in progress.
   */
  status: 'pending' | 'done' | 'failed' | 'interrupted';
}

const MAX_NOTE_CHARS = 48;

/**
 * `ToolSearch` → "Tool search". The tool phrasing itself (verb + subject) lives
 * in @runhq/server-protocol (`claudeToolPhrase`) so the workspace server, which
 * mirrors a ticket coder's steps to the widget, says it in the same words.
 */
export { humanizeToolName };

/** The result's worth-a-word summary, or null when it says nothing a reader needs. */
function resultNote(tool: ClaudeToolCall): string | null {
  const result = tool.result;
  if (!result) return tool.interrupted ? 'interrupted' : null;
  const text = result.content.trim();
  if (result.isError) {
    const first = text.split('\n')[0]?.trim();
    return first ? truncateToolText(first, MAX_NOTE_CHARS) : 'failed';
  }
  if (tool.name === 'Grep' || tool.name === 'Glob') {
    if (!text || /^no (files|matches)/i.test(text)) return 'no matches';
    const count = text.split('\n').filter((line) => line.trim()).length;
    return count === 1 ? '1 result' : `${count} results`;
  }
  // A one-line result short enough to read is the note itself ("Task not found").
  if (text && !text.includes('\n') && text.length <= MAX_NOTE_CHARS && !/[{}\[\]]/.test(text)) return text;
  return null;
}

export function claudeToolStatus(tool: ClaudeToolCall): ClaudeToolLine['status'] {
  if (tool.result) return tool.result.isError ? 'failed' : 'done';
  return tool.interrupted ? 'interrupted' : 'pending';
}

export function claudeToolLine(tool: ClaudeToolCall): ClaudeToolLine {
  const { verb, subject, subjectStyle } = claudeToolPhrase(tool.name, tool.input);
  return {
    verb,
    subject,
    subjectStyle,
    note: resultNote(tool),
    status: claudeToolStatus(tool),
  };
}

/** How long ago a conversation was last written to. */
export function formatClaudeSessionAge(updatedAt: number, now: number = Date.now()): string {
  return deployRelativeTime(updatedAt, now);
}

/**
 * The command that picks a conversation up in a terminal. This is the whole
 * handoff: the chat surface and a PTY are two ways to attach to one durable
 * session, so moving between them is a matter of running this.
 */
export function claudeResumeCommand(claudeSessionId: string): string {
  return `claude --resume ${claudeSessionId}`;
}

/** Short form of a session id for headers, where the full UUID is noise. */
export function shortSessionId(claudeSessionId: string): string {
  return claudeSessionId.slice(0, 8);
}

/** How long something has been running, the way the terminal's task line says it: `4s`, `1m 5s`, `1h 2m`. */
export function formatClaudeElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/**
 * The turns as messages: each person's turn and each notice on its own, and
 * every run of consecutive assistant turns — one reply, one turn per API
 * round trip — together. A notice between two assistant turns ends the run:
 * it is the CLI speaking between them, drawn in its own row.
 */
export function groupReplies(turns: readonly ClaudeTurn[]): ClaudeTurn[][] {
  const out: ClaudeTurn[][] = [];
  for (const turn of turns) {
    const last = out[out.length - 1];
    if (turn.role === 'assistant' && last && last[0].role === 'assistant') last.push(turn);
    else out.push([turn]);
  }
  return out;
}

/**
 * When a message was said: a person's message when it was sent, a reply when
 * its last step was written (a reply's turns span the whole of its work, and
 * what it ends on is what was answered). Undefined when none of its turns
 * carries a time.
 */
export function messageTime(turns: readonly ClaudeTurn[]): number | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const at = turns[i].at;
    if (at !== undefined) return at;
  }
  return undefined;
}

/**
 * What Copy puts on the clipboard for a message: its words, as written
 * (Markdown, which is what the coder wrote and what pastes back into a
 * prompt). Tool lines and pictures are the work, not the message; a reply's
 * paragraphs across its turns are joined as paragraphs.
 */
export function messageCopyText(turns: readonly ClaudeTurn[]): string {
  return turns
    .flatMap((turn) => turn.blocks)
    .flatMap((block) => (block.kind === 'text' && block.text.trim() ? [block.text.trim()] : []))
    .join('\n\n');
}

// Built once: a formatter per call is a multi-millisecond construction, and
// every message of a long conversation formats its time.
const TIME_OF_DAY = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const DAY_AND_TIME = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const DATE_AND_TIME = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const FULL_DATE_TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'medium' });

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * A message's time under it: the time of day today ("6:48 PM"), the day too
 * before today ("Dec 12, 6:48 PM"), and the year too before this year.
 */
export function formatMessageTime(at: number, now: number = Date.now()): string {
  const when = new Date(at);
  const today = new Date(now);
  if (sameDay(when, today)) return TIME_OF_DAY.format(when);
  if (when.getFullYear() === today.getFullYear()) return DAY_AND_TIME.format(when);
  return DATE_AND_TIME.format(when);
}

/** The whole moment, for the time's tooltip. */
export function formatMessageTimeFull(at: number): string {
  return FULL_DATE_TIME.format(new Date(at));
}
