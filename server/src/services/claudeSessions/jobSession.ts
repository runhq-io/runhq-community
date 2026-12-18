/**
 * The Claude Code session id a job's coder runs under — known before the
 * coder is launched, so the conversation can be found without asking the
 * process.
 *
 * `claude --session-id <uuid>` is a documented flag; `--name task:<id>` is
 * only a display name (a `--resume <name>` opens the interactive picker, it is
 * not an id lookup — verified on 2.1.265). Deriving the id from the task id as
 * a RFC 4122 v5 UUID means nothing has to be stored or migrated: every part
 * of the system that knows the job can recompute the id, and the launch, the
 * take-over and the listing all agree by construction.
 *
 * It names the job's FIRST conversation. A `/clear` in the terminal mints a
 * new id the CLI chooses; that case is caught by the process's own report
 * (argv or the CLI's registry), never by this.
 */

import { createHash } from 'node:crypto';

/** Namespace for RunHQ job sessions (itself a v4 UUID, fixed forever). */
const RUNHQ_JOB_SESSION_NAMESPACE = '6f1a3c2e-8b4d-4a6e-9c1f-2d5b7e9a1c3f';

function uuidBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex');
}

/** RFC 4122 version 5 (SHA-1, name-based) UUID. */
export function uuidV5(name: string, namespace: string = RUNHQ_JOB_SESSION_NAMESPACE): string {
  const hash = createHash('sha1').update(uuidBytes(namespace)).update(Buffer.from(name, 'utf8')).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The pre-assigned session id for a job, from the task id its coder is named after. */
export function jobClaudeSessionId(taskId: string): string {
  return uuidV5(`task:${taskId}`);
}

/**
 * The chat process that IS a job's coder: a stream-json process attached to
 * the conversation named after its task (or, for a job with no ticket, after
 * the job). A conversation has one writer at a time (see terminalTakeover.ts),
 * so a live process on it is the coder however the job was launched — a
 * chat-mode launch, or a terminal-launched job whose conversation was moved
 * into the chat (the terminal's `claude` stopped first). A viewer mirroring a
 * terminal's conversation, or a process that has exited, is not the coder.
 */
export function jobCoderChatSession<S extends { claudeSessionId: string; kind: string; exited: boolean }>(
  job: { id: string; todoId?: string | null },
  sessions: S[],
): S | null {
  const conversation = jobClaudeSessionId(job.todoId ?? job.id);
  return sessions.find((s) => s.kind === 'process' && !s.exited && s.claudeSessionId === conversation) ?? null;
}

/** Is this the conversation a chat-mode job's coder was launched under? (Says nothing about whether a process is still attached.) */
export function isJobCoderConversation(
  job: { id: string; todoId?: string | null; coderLaunchMode?: string | null },
  session: { claudeSessionId: string },
): boolean {
  return job.coderLaunchMode === 'chat' && session.claudeSessionId === jobClaudeSessionId(job.todoId ?? job.id);
}
