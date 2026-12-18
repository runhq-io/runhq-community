/**
 * The `claude` CLI's own registry of running processes.
 *
 * Every interactive `claude` (a TUI in a terminal, or a stream-json process)
 * writes `<home>/.claude/sessions/<pid>.json` shortly after it starts and
 * removes it on exit (verified against claude 2.1.209 and 2.1.263). The record
 * names the conversation the process is on:
 *
 *   { "pid": 4250, "sessionId": "4a6a7713-…", "cwd": "/app/data/home/worktrees/x",
 *     "procStart": "832316", "name": "task:ee1ece1e-…", "status": "idle", … }
 *
 * This is the exact answer to "which conversation is that terminal's `claude`
 * having?" — the one thing a terminal → chat handoff cannot guess at. It
 * covers a bare `claude` with no `--session-id` in its argv, and it is written
 * by the process itself, so it cannot disagree with reality the way a
 * newest-file heuristic can.
 *
 * `procStart` is the process's `/proc/<pid>/stat` start time in clock ticks.
 * A pid is recycled; a pid plus start time is not, so a record is only
 * trusted when it matches the live process it names.
 *
 * The transcript is NOT held open by the CLI (its open fds are ptys and
 * sockets — checked), so `/proc/<pid>/fd` would have found nothing.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isValidSessionId } from './transcriptPaths.js';

export interface ClaudeProcessRecord {
  pid: number;
  sessionId: string;
  cwd: string | null;
  /** The CLI's display name for the session (`--name`, or one it derived). */
  name: string | null;
  /** `idle` between turns; anything else means a turn is in flight. Null on older CLIs. */
  status: string | null;
  /** `/proc` start time the CLI recorded for itself, for pid-reuse defence. */
  procStart: string | null;
  startedAt: number | null;
}

const warned = new Set<number>();
function warnOnce(pid: number, message: string): void {
  if (warned.has(pid)) return;
  warned.add(pid);
  console.warn(message);
}

/** Directory the CLI keeps its per-process records in. */
export function claudeSessionsRegistryDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.claude', 'sessions');
}

/**
 * The registry record for `pid`, or null when the CLI has not written one (a
 * process that has not finished starting, one at the folder-trust prompt, an
 * older CLI) or when it is unreadable.
 */
export function readClaudeProcessRecord(pid: number, homeDir: string = os.homedir()): ClaudeProcessRecord | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(claudeSessionsRegistryDir(homeDir), `${pid}.json`), 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnOnce(pid, `[ClaudeCode] ${pid}.json in the CLI's session registry is not JSON — the registry format may have changed (see claudeCliContract.ts)`);
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (!isValidSessionId(record.sessionId)) {
    // The file is there but does not say what we read from it: that is a
    // format change, not "no session", and it must not pass as the latter.
    warnOnce(pid, `[ClaudeCode] ${pid}.json in the CLI's session registry has no sessionId (keys: ${Object.keys(record).join(',')}) — the registry format may have changed (see claudeCliContract.ts)`);
    return null;
  }
  const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
  return {
    pid,
    sessionId: record.sessionId,
    cwd: str(record.cwd),
    name: str(record.name),
    status: str(record.status),
    procStart: typeof record.procStart === 'string' ? record.procStart : typeof record.procStart === 'number' ? String(record.procStart) : null,
    startedAt: typeof record.startedAt === 'number' ? record.startedAt : null,
  };
}
