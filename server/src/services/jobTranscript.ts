/**
 * A job's past conversation, read from its coder's own transcript — for a job
 * with no session to show it in.
 *
 * The chat view of a job (the Formatted view) is a live surface: a process or
 * a mirror attached to the job's coder terminal, seeded with the conversation's
 * history when it attaches. Once the job's session ends — End Session, the
 * deployed-jobs sweep, an archive — the terminal is gone, nothing can attach,
 * and the conversation was unreadable, by anyone, until someone resumed the
 * job. The conversation itself never went anywhere: the CLI's transcript (a
 * Claude `.jsonl`, a Codex rollout) stays on disk. This reads it, read-only.
 *
 * Which transcript is the job's is not looked for here: it is the conversation
 * the job's next run would resume (`jobCoderConversation`), so the past shown
 * and the conversation Resume continues are one and the same. The file is
 * found by session id among the server's own transcript roots, never from a
 * path a client supplied.
 */
import type { ClaudeArchiveCursor } from '@runhq/server-protocol';
import { ClaudeSessionCatalog } from './claudeSessions/ClaudeSessionCatalog.js';
import { readTranscriptArchive, type TranscriptArchivePage } from './claudeSessions/transcriptArchive.js';
import { conversationTurns, type ClaudeStreamEvent, type ConversationTurn } from './claudeSessions/transcriptRecords.js';
import { readCodexRolloutArchive } from './codexSessions/codexRolloutArchive.js';
import { conversationOutlines, type ConversationOutlineRead } from './conversationOutline.js';
import { replayCodexRollout } from './codexSessions/codexRolloutReplay.js';
import { conversationEndsCutOff } from './conversationCutOff.js';
import type { JobCoderConversation } from '../workflow/jobCoderDisposition.js';

/** The newest part of the conversation read on opening — the same budget a resumed chat is seeded with. */
export const JOB_TRANSCRIPT_BUDGET_BYTES = 600_000;

/**
 * How much of the conversation's end is read to tell whether its last turn
 * finished. Only the last few events decide it; the budget is what keeps one
 * huge tool output from leaving nothing of the turn's end in the window.
 */
const CUT_OFF_READ_BYTES = 200_000;

export interface JobTranscriptDeps {
  /** The conversation the job's coder holds, or null when it holds none (jobCoderConversation over its workflow). */
  conversationOf(jobId: string): JobCoderConversation | null;
  /** Where the Claude CLI filed a conversation, among every transcript root of this server; null when nowhere. */
  claudeFile(sessionId: string): string | null;
  /** Where Codex filed a thread's rollout, among every rollout root of this server; null when nowhere. */
  codexFile(threadId: string): string | null;
  catalog?: ClaudeSessionCatalog;
}

export type JobTranscript =
  /** The job's coder holds no conversation (it never ran), or its transcript is no longer on disk. */
  | { found: false }
  | {
      found: true;
      coder: JobCoderConversation['kind'];
      sessionId: string;
      /** The newest part of the conversation, closed by the `runhq:history` marker a live replay ends its history with. */
      events: ClaudeStreamEvent[];
    };

export type JobTranscriptArchive =
  | { kind: 'page'; page: TranscriptArchivePage }
  /** Nothing further back can be read: no transcript on disk, or one that does not hold the cursor. */
  | { kind: 'unavailable' };

export class JobTranscriptService {
  private readonly catalog: ClaudeSessionCatalog;

  constructor(private readonly deps: JobTranscriptDeps) {
    this.catalog = deps.catalog ?? new ClaudeSessionCatalog();
  }

  async read(jobId: string): Promise<JobTranscript> {
    const conversation = this.deps.conversationOf(jobId);
    if (!conversation) return { found: false };
    const file = this.fileOf(conversation);
    if (!file) return { found: false };

    if (conversation.kind === 'claude') {
      const replay = await this.catalog.transcriptAt(file, { maxBytes: JOB_TRANSCRIPT_BUDGET_BYTES });
      if (!replay) return { found: false };
      return { found: true, coder: 'claude', sessionId: conversation.sessionId, events: [...replay.events, historyMarker(replay.trimmed)] };
    }
    const replay = replayCodexRollout(file, { maxBytes: JOB_TRANSCRIPT_BUDGET_BYTES });
    return { found: true, coder: 'codex', sessionId: conversation.sessionId, events: [...replay.events, historyMarker(replay.trimmed)] };
  }

  /**
   * The last `limit` things the person and the coder SAID to each other —
   * prose only, no tool traffic or thinking (`conversationTurns`) — read from
   * the transcript's newest `maxBytes`. For a reader that wants to know what
   * the job is about lately without paying for its whole history: the bytes
   * on disk cost nothing to skip, and a coder's tail is mostly tool output
   * this drops. Empty when the job holds no conversation on disk.
   */
  async recentTurns(jobId: string, opts: { limit: number; maxBytes: number }): Promise<ConversationTurn[]> {
    return conversationTurns(await this.newestEvents(jobId, opts.maxBytes), opts.limit);
  }

  /**
   * Whether the job's conversation stopped in the middle of a turn — stopped,
   * killed mid-tool, a prompt left unanswered (see conversationCutOff.ts) —
   * as its coder's transcript records it. False when the job holds no
   * conversation on disk. Says nothing about whether a coder is working on it
   * right now: a turn in flight reads the same as one cut off, so the caller
   * asks the coder first.
   */
  async endsCutOff(jobId: string): Promise<boolean> {
    return conversationEndsCutOff(await this.newestEvents(jobId, CUT_OFF_READ_BYTES));
  }

  /** The conversation's newest `maxBytes` replayed as chat events; empty when the job holds none on disk. */
  private async newestEvents(jobId: string, maxBytes: number): Promise<ClaudeStreamEvent[]> {
    const conversation = this.deps.conversationOf(jobId);
    if (!conversation) return [];
    const file = this.fileOf(conversation);
    if (!file) return [];
    if (conversation.kind === 'claude') {
      return (await this.catalog.transcriptAt(file, { maxBytes }))?.events ?? [];
    }
    try {
      return replayCodexRollout(file, { maxBytes }).events;
    } catch (err) {
      // Gone between locating and reading (old rollouts are pruned).
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /**
   * The conversation before what {@link read} returned, a page at a time
   * (claudeSessions/transcriptArchive.ts, codexSessions/codexRolloutArchive.ts).
   */
  archive(jobId: string, cursor: ClaudeArchiveCursor, maxBytes: number): JobTranscriptArchive {
    const conversation = this.deps.conversationOf(jobId);
    if (!conversation) return { kind: 'unavailable' };
    const file = this.fileOf(conversation);
    if (!file) return { kind: 'unavailable' };
    let page: TranscriptArchivePage | null;
    try {
      page = conversation.kind === 'claude'
        ? readTranscriptArchive(file, cursor, { maxBytes })
        : readCodexRolloutArchive(file, cursor, { maxBytes });
    } catch (err) {
      // Gone between locating and reading (the CLI prunes old transcripts).
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'unavailable' };
      throw err;
    }
    return page ? { kind: 'page', page } : { kind: 'unavailable' };
  }

  /** The person's messages from before `cursor` — what {@link read} and {@link archive} have not sent (conversationOutline). */
  async outline(jobId: string, cursor: ClaudeArchiveCursor): Promise<ConversationOutlineRead> {
    const conversation = this.deps.conversationOf(jobId);
    if (!conversation) return { kind: 'unavailable' };
    const file = this.fileOf(conversation);
    if (!file) return { kind: 'unavailable' };
    return conversationOutlines.read(file, conversation.kind, cursor);
  }

  private fileOf(conversation: JobCoderConversation): string | null {
    return conversation.kind === 'claude'
      ? this.deps.claudeFile(conversation.sessionId)
      : this.deps.codexFile(conversation.sessionId);
  }
}

/** Where history stops — the marker a live session's replay closes its seeded history with (ClaudeCodeSessionManager). */
function historyMarker(trimmed: boolean): ClaudeStreamEvent {
  return { type: 'runhq:history', trimmed };
}
