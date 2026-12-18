/**
 * Data migration: every stored coder launch passes the job owner's browser note.
 *
 * A job learns about its member's own browser from JOB_NOTE_ENV in its shell (services/coder/jobNote.ts),
 * which each `claude` / `codex` launch passes on: `claude … ${RUNHQ_BROWSER_NOTE:+--append-system-prompt …}` and
 * `codex … ${RUNHQ_BROWSER_NOTE:+-c developer_instructions=…}` (jobClaudeLaunchSpec.ts, templates.ts
 * CODEX_LAUNCH_FLAGS). Workflow definitions are SNAPSHOTTED (per agent at creation, per job at fork), so the commands
 * stored before carry neither: this gives them the same flags, so every kind of coder — autonomous, interactive, live
 * chat — hears of the browser.
 *
 * Scope, deliberately exact: in a Terminal or Live coder node's `command`, each `--dangerously-skip-permissions` (the
 * flag every job's claude launch carries) and each CODEX_FLAGS (every job's codex launch) not already followed by the
 * note gets it. A command an author wrote without either is theirs and is left alone.
 *
 * It also takes out `{{$job.browserInstructions}}`, which the first version of this feature (user_version 14, now a
 * no-op) appended after the autonomous templates' live-chat policy: that placeholder is gone, and a reference the job
 * context cannot resolve fails the command.
 *
 * Pure (JSON string in → JSON string out, null when nothing changed); db/index.ts applies it once (user_version 15).
 */
import { JOB_NOTE_CLAUDE_FLAG, JOB_NOTE_CODEX_FLAG, JOB_NOTE_ENV } from '../services/coder/jobNote.js';
import { CODEX_FLAGS } from './templates.js';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NOT_NOTED = `(?!\\s*\\$\\{${JOB_NOTE_ENV})`;
const CLAUDE = new RegExp(`(^|\\s)--dangerously-skip-permissions${NOT_NOTED}`, 'g');
const CODEX = new RegExp(`${escape(CODEX_FLAGS)}${NOT_NOTED}`, 'g');

/** The command with the note's flags after every job launch's own; null when it already had them (or has no launch). */
export function noteLaunches(command: string): string | null {
  const next = command
    .replace(CLAUDE, (_m, lead: string) => `${lead}--dangerously-skip-permissions ${JOB_NOTE_CLAUDE_FLAG}`)
    .replace(CODEX, `${CODEX_FLAGS} ${JOB_NOTE_CODEX_FLAG}`);
  return next === command ? null : next;
}

/** The placeholder the first version of this feature put in prompts (see above). */
export const RETIRED_BROWSER_PLACEHOLDER = '{{$job.browserInstructions}}';

const withoutRetired = (value: unknown): string | null =>
  typeof value === 'string' && value.includes(RETIRED_BROWSER_PLACEHOLDER) ? value.split(RETIRED_BROWSER_PLACEHOLDER).join('') : null;

interface LooseNode { type?: unknown; data?: Record<string, unknown> }

export function addBrowserNoteToLaunches(definitionJson: string): string | null {
  let def: { nodes?: unknown };
  try {
    def = JSON.parse(definitionJson) as { nodes?: unknown };
  } catch {
    return null;
  }
  const nodes = Array.isArray(def.nodes) ? (def.nodes as LooseNode[]) : null;
  if (!nodes) return null;
  let changed = false;
  for (const node of nodes) {
    if ((node?.type !== 'terminal' && node?.type !== 'live-coder') || !node.data) continue;
    for (const key of ['command', 'instructions'] as const) {
      const cleared = withoutRetired(node.data[key]);
      if (cleared !== null) {
        node.data[key] = cleared;
        changed = true;
      }
    }
    const liveCoder = node.data.liveCoder as Record<string, unknown> | undefined;
    const clearedPrompt = liveCoder && typeof liveCoder === 'object' ? withoutRetired(liveCoder.chatPrompt) : null;
    if (liveCoder && clearedPrompt !== null) {
      liveCoder.chatPrompt = clearedPrompt;
      changed = true;
    }
    if (typeof node.data.command !== 'string') continue;
    const next = noteLaunches(node.data.command);
    if (next !== null) {
      node.data.command = next;
      changed = true;
    }
  }
  return changed ? JSON.stringify(def) : null;
}
