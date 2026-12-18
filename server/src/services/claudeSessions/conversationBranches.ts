import type { Database } from 'better-sqlite3';
import * as fs from 'node:fs';
import { parseTranscriptLines, type TranscriptRecord } from './transcriptRecords.js';

/**
 * Conversations that are to continue from somewhere other than where their
 * transcript ends — a rewind, or a fork — until the CLI has written that
 * continuation into the transcript itself.
 *
 * ## Why this has to be remembered (verified against claude 2.1.337)
 *
 * Both are spawn-time flags on a `--print` process:
 *
 *   rewind  `--resume <id> --resume-session-at=<uuid>`
 *   fork    `--resume <source> --fork-session --session-id <new>`
 *           (+ `--resume-session-at=<uuid>` to fork from a point)
 *
 * and neither writes anything until the next user message: a process
 * started with them and closed before a message leaves the transcript as
 * it was (no entry), and a fork leaves no transcript at all — `--resume
 * <new>` then fails "No conversation found". The first message is what
 * makes them real: it is filed as a child of `<uuid>` (rewind; the CLI then
 * reads that branch and only that branch on a plain `--resume`) or into the
 * new id's own transcript, which starts with the history up to the point
 * (fork). Until then the branch exists only here — and the relaunches that
 * happen in that window (a restart, an effort change, Continue after the
 * process died) must take it up again rather than quietly undo it.
 *
 * Persisted, because a server restart is exactly when a relaunch happens.
 * Forgotten once the conversation's process has taken up a message.
 */
export interface ConversationBranch {
  /** The conversation whose transcript the history is read from — the conversation itself for a rewind. */
  source: string;
  /** The entry the conversation continues after (`--resume-session-at`); null for the whole of `source`. */
  at: string | null;
  /**
   * A fork's own name (`--name`): a fork copies the source's records,
   * custom title included, and a job's conversation is recognised by that
   * title — so a fork is named, or it would pass for the job's own.
   */
  name?: string | null;
}

export interface ConversationBranchLedger {
  get(claudeSessionId: string): ConversationBranch | null;
  record(claudeSessionId: string, branch: ConversationBranch): void;
  forget(claudeSessionId: string): void;
}

/** A pending branch is a fork when its history comes from another conversation. */
export function isFork(claudeSessionId: string, branch: ConversationBranch): boolean {
  return branch.source !== claudeSessionId;
}

/**
 * The CLI flags that take a branch up, for the conversation `claudeSessionId`
 * — in place of `--resume <id>` / `--session-id <id>`. A fork keeps its id
 * by `--session-id` (allowed with `--resume` only alongside `--fork-session`),
 * so the id RunHQ announces is the one the CLI files the fork under.
 */
export function branchArgs(claudeSessionId: string, branch: ConversationBranch): string[] {
  const args = ['--resume', branch.source];
  if (isFork(claudeSessionId, branch)) args.push('--fork-session', '--session-id', claudeSessionId);
  // The CLI parses this one only in its `=` form (the Agent SDK passes it so).
  if (branch.at) args.push(`--resume-session-at=${branch.at}`);
  return args;
}

export class SqliteConversationBranchLedger implements ConversationBranchLedger {
  constructor(private readonly sqlite: Database) {}

  get(claudeSessionId: string): ConversationBranch | null {
    const row = this.sqlite
      .prepare('SELECT source_session_id, resume_at, name FROM claude_conversation_branches WHERE claude_session_id = ?')
      .get(claudeSessionId) as { source_session_id: string; resume_at: string | null; name: string | null } | undefined;
    return row ? { source: row.source_session_id, at: row.resume_at, name: row.name } : null;
  }

  record(claudeSessionId: string, branch: ConversationBranch): void {
    this.sqlite
      .prepare(
        `INSERT INTO claude_conversation_branches (claude_session_id, source_session_id, resume_at, name, set_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(claude_session_id) DO UPDATE SET source_session_id = excluded.source_session_id, resume_at = excluded.resume_at, name = excluded.name, set_at = excluded.set_at`,
      )
      .run(claudeSessionId, branch.source, branch.at, branch.name ?? null, Date.now());
  }

  forget(claudeSessionId: string): void {
    this.sqlite.prepare('DELETE FROM claude_conversation_branches WHERE claude_session_id = ?').run(claudeSessionId);
  }
}

/** The ledger without a database — tests, and a manager built without one. */
export class MemoryConversationBranchLedger implements ConversationBranchLedger {
  private readonly branches = new Map<string, ConversationBranch>();
  get(claudeSessionId: string): ConversationBranch | null {
    return this.branches.get(claudeSessionId) ?? null;
  }
  record(claudeSessionId: string, branch: ConversationBranch): void {
    this.branches.set(claudeSessionId, { ...branch });
  }
  forget(claudeSessionId: string): void {
    this.branches.delete(claudeSessionId);
  }
}

/** Most of a transcript read to find a branch point or seed a branch — the replay's own cap. */
const MAX_BRANCH_READ_BYTES = 8 * 1024 * 1024;

/**
 * The newest records of a transcript, read synchronously (a rewind or fork is
 * a rare, explicit act and the spawn it feeds is synchronous). Bounded like
 * the replay read; `truncated` when the start was cut off. Null when the
 * file cannot be read.
 */
export function readTranscriptTail(file: string, maxBytes = MAX_BRANCH_READ_BYTES): { records: TranscriptRecord[]; truncated: boolean } | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    // A cut start is a partial first line, which the parser drops as malformed.
    return { records: parseTranscriptLines(buffer.toString('utf8')), truncated: length < size };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
