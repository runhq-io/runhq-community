/**
 * Which background agents has a terminal `claude` launched that have not
 * finished yet — read from its transcript?
 *
 * A chat-process coder is told outright: the stream carries
 * `background_tasks_changed` (see ClaudeCodeSessionManager). A coder running in
 * a TERMINAL emits no stream we read, and the CLI's process registry only
 * says `idle`/`busy` for the main turn — which reads `idle` the moment the
 * coder ends its turn to wait on the agents it launched. In that window a
 * deploy once archived a job: two agents launched, the coder's turn ended a
 * minute later, the deploy archived the job two minutes after that, and the
 * agents committed their work 10 and 15 minutes on.
 *
 * The transcript records both ends of an agent's life:
 *
 *   - the launch: the `user` record carrying the Agent tool's result, with
 *     `toolUseResult: { status: 'async_launched', agentId }`;
 *   - the end: a `<task-notification>` naming that id in `<task-id>`,
 *     written for every way the agent stops
 *     (`<status>completed|failed|killed</status>`). It is delivered in one of
 *     several records, depending on whether the coder was mid-turn: a
 *     `queue-operation` enqueue (`content`), a `queued_command` attachment
 *     (`prompt`), or a `user` message (a string, or text blocks). No one of
 *     them is written for every notification (surveyed across 1,277 on a
 *     production workspace, claude 2.1.287), so any of them counts. Copies
 *     that merely MENTION one — a `prompt_snapshot`, an assistant quoting it,
 *     a tool result — do not.
 *
 * Only agents count — the same rule as the chat coder's: a backgrounded shell
 * command (a dev server, a Monitor) is launched without `async_launched` and
 * runs for as long as it likes without being the coder's work.
 *
 * Agents die with the process that launched them and leave no notification
 * behind, so only records written since the CURRENT process started are
 * read. The file is read backwards from its end and the scan stops at the
 * first record older than that, which also bounds the read: a long-lived
 * job's transcript runs to tens of megabytes, this process's part of it is
 * usually a small tail.
 */

import * as fs from 'node:fs';
import { readClaudeProcessRecord } from './claudeProcessRegistry.js';
import { transcriptPath } from './transcriptPaths.js';

/** Bytes read per step while walking the file backwards. */
const CHUNK_BYTES = 256 * 1024;

const TASK_ID = /<task-notification>[\s\S]*?<task-id>([^<\s]+)<\/task-id>/g;

/** The text of a `user` record's message, whether a string or text blocks. */
function messageText(record: Record<string, unknown>): string {
  const message = record.message as { content?: unknown } | undefined;
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : ''))
    .join('\n');
}

/** The notification text a record DELIVERS, or '' for any other record. */
function deliveredText(record: Record<string, unknown>): string {
  if (record.type === 'queue-operation' && record.operation === 'enqueue') {
    return typeof record.content === 'string' ? record.content : '';
  }
  const attachment = record.attachment as { type?: unknown; prompt?: unknown } | undefined;
  if (attachment?.type === 'queued_command') {
    return typeof attachment.prompt === 'string' ? attachment.prompt : '';
  }
  if (record.type === 'user') return messageText(record);
  return '';
}

/** Feed one transcript record into the launched/finished sets. */
function observe(record: Record<string, unknown>, launched: Set<string>, finished: Set<string>): void {
  const result = record.type === 'user' ? (record.toolUseResult as { status?: unknown; agentId?: unknown } | undefined) : undefined;
  if (result && result.status === 'async_launched' && typeof result.agentId === 'string' && result.agentId) {
    launched.add(result.agentId);
  }
  const text = deliveredText(record);
  if (!text.includes('<task-notification>')) return;
  for (const match of text.matchAll(TASK_ID)) finished.add(match[1]);
}

/** Epoch ms of a record, or null when it carries no readable timestamp. */
function recordTime(record: Record<string, unknown>): number | null {
  if (typeof record.timestamp !== 'string') return null;
  const ms = Date.parse(record.timestamp);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The ids of background agents launched at or after `since` (epoch ms — the
 * process's start) that the transcript has no completion for. Empty when the
 * file is missing or unreadable: only a positive record counts as work.
 */
export function openBackgroundAgents(transcriptFile: string, since: number): string[] {
  let fd: number;
  try {
    fd = fs.openSync(transcriptFile, 'r');
  } catch {
    return [];
  }
  const launched = new Set<string>();
  const finished = new Set<string>();
  try {
    let position = fs.fstatSync(fd).size;
    // Bytes of a line cut by the chunk boundary, carried to the next step.
    let carry = Buffer.alloc(0);
    let reachedOlder = false;
    while (position > 0 && !reachedOlder) {
      const size = Math.min(CHUNK_BYTES, position);
      position -= size;
      const chunk = Buffer.alloc(size);
      fs.readSync(fd, chunk, 0, size, position);
      const buffer = Buffer.concat([chunk, carry]);
      // Everything before the first newline may be the tail of an earlier
      // line; it is only whole once the start of the file is reached.
      let start = 0;
      if (position > 0) {
        const firstNewline = buffer.indexOf(0x0a);
        if (firstNewline < 0) { carry = buffer; continue; }
        carry = buffer.subarray(0, firstNewline);
        start = firstNewline + 1;
      } else {
        carry = Buffer.alloc(0);
      }
      const lines = buffer.subarray(start).toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.trim()) continue;
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // a record still being written at the end of the file
        }
        const at = recordTime(record);
        if (at !== null && at < since) { reachedOlder = true; break; }
        observe(record, launched, finished);
      }
    }
  } catch {
    return [];
  } finally {
    fs.closeSync(fd);
  }
  return [...launched].filter((id) => !finished.has(id));
}

/** The terminal `claude` a question is about — what the terminal probe knows of it. */
export interface TerminalClaudeProcess {
  pid: number;
  procStart: string;
  claudeSessionId: string;
  cwd: string | null;
}

/**
 * The background agents a terminal's `claude` is still waiting on.
 *
 * The process's start comes from the CLI's own registry record, believed only
 * when it describes THIS process instance (pid + `/proc` start time — a pid is
 * recycled). Without a start to bound the read by, the transcript cannot tell
 * this process's agents from a dead one's, and the answer is none.
 */
export function terminalClaudeOpenAgents(claude: TerminalClaudeProcess, homeDir: string): string[] {
  if (!claude.cwd) return [];
  const record = readClaudeProcessRecord(claude.pid, homeDir);
  if (!record || record.startedAt == null) return [];
  if (record.procStart !== null && record.procStart !== claude.procStart) return [];
  return openBackgroundAgents(transcriptPath(claude.cwd, claude.claudeSessionId, homeDir), record.startedAt);
}
