/**
 * Data migration: give existing Claude Code graphs the pinned session id the
 * claude templates now ship with.
 *
 * Workflow definitions are SNAPSHOTTED — per agent at creation, per job at
 * fork — so changing `templates.ts` reaches nobody who already has one. Their
 * stored commands still relaunch the coder with `claude --resume task:<id>`,
 * which is not a lookup: `--resume <name>` opens the CLI's picker search and,
 * for a `task:` name in a non-interactive shell, exits 1 without a word
 * (verified on claude 2.1.265 and 2.1.266). Every relaunch of such a job
 * silently produced no coder.
 *
 * The rewrite is surgical — users edit these commands — and touches exactly
 * two constructs, wherever they appear in a `terminal` or `live-coder` node's
 * command, leaving everything else byte-for-byte as stored:
 *
 *   claude --resume task:{{$job.taskId}}
 *     → claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}}
 *       (resume by the job's pinned id; the name is kept, because the
 *        template's own `pgrep "claude .*task:<id>"` liveness guard matches it)
 *
 *   claude {{$job.allTaskDetails}}          (also '…' / "…" / spaced forms)
 *     → claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}}
 *       (pin the id at kickoff so the resume above has something to resume)
 *
 * `{{$job.claudeSessionId}}` is derived from the task id by the engine
 * (services/claudeSessions/jobSession.ts), so no row needs anything stored.
 * Idempotent: the rewritten forms no longer contain the patterns, and a
 * command that already pins the id is left alone. Pure (JSON in → JSON out,
 * null when nothing changed), applied once per row by db/index.ts under
 * PRAGMA user_version, like the migrations before it.
 */

interface LooseNode {
  type?: string;
  data?: Record<string, unknown>;
}

const OLD_RESUME = 'claude --resume task:{{$job.taskId}}';
const NEW_RESUME = 'claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}}';
const PINNED_KICKOFF = 'claude --session-id {{$job.claudeSessionId}} ';
/** `claude ` immediately followed by the task-details placeholder, quoted or not, spaced or not. */
const KICKOFF_RE = /\bclaude (?=['"]?\{\{\s*\$job\.allTaskDetails\s*\}\})/g;

/** Rewrite one command string; unchanged input comes back identical. */
export function pinClaudeSessionIdInCommand(command: string): string {
  let next = command;
  if (!next.includes('{{$job.claudeSessionId}} --name task:{{$job.taskId}}')) {
    next = next.split(OLD_RESUME).join(NEW_RESUME);
  }
  if (!next.includes(PINNED_KICKOFF)) {
    next = next.replace(KICKOFF_RE, PINNED_KICKOFF);
  }
  return next;
}

/**
 * Apply the rewrite to every `terminal` and `live-coder` node command in a
 * definition. Returns the new JSON, or null when nothing needed changing (or
 * the definition is not parseable — a broken row is left for a human).
 */
export function pinClaudeSessionIdInDefinition(definitionJson: string): string | null {
  let def: { nodes?: LooseNode[] };
  try {
    def = JSON.parse(definitionJson) as { nodes?: LooseNode[] };
  } catch {
    return null;
  }
  if (!def || !Array.isArray(def.nodes)) return null;
  let changed = false;
  for (const node of def.nodes) {
    if (node?.type !== 'terminal' && node?.type !== 'live-coder') continue;
    const command = node.data?.command;
    if (typeof command !== 'string') continue;
    const next = pinClaudeSessionIdInCommand(command);
    if (next !== command) {
      node.data!.command = next;
      changed = true;
    }
  }
  return changed ? JSON.stringify(def) : null;
}
