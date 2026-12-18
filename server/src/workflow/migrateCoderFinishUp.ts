/**
 * Data migration: give the base coder graphs (claude-code / codex) that predate
 * the worktree-aware finish-up the "commit → push → `runhq ready-for-review`"
 * text their coder needs to reach merge-ready.
 *
 * Workflow definitions are SNAPSHOTTED — per agent at creation, per job at fork
 * — so a better `templates.ts` reaches nobody who already has one. The base
 * templates gained WORKTREE_AWARE_FINISH_INSTRUCTIONS later; a workspace whose coders were seeded before that still kicks off
 * `claude {{$job.allTaskDetails}} …` / `codex … {{$job.allTaskDetails}}` with
 * nothing after the task. One-time migration 3 (migrateWorktreeInstructions.ts)
 * does not reach them: it rewrites only graphs that contain a Worktree node —
 * the autonomous templates — while the base templates have none (their worktree
 * is provisioned per task, `todo.useWorktree`). Every later rewrite (5–9) keeps
 * the prompt byte-for-byte. So such a coder is put on a `ticket-` branch, does
 * the work, and — told nothing about finishing — stops at "I haven't committed
 * this; tell me if you want a commit and PR". No push, no ready-for-review, no
 * PR: the job never reaches merge-ready — such coders almost never signalled
 * ready unless asked by hand, where current coders nearly always do.
 *
 * The rewrite appends the same text a freshly created base coder ships with,
 * right after the first `{{$job.allTaskDetails}}` — the exact shape migration 3
 * and the current templates use, so the chat-owned launch
 * (`promptFromClaudeKickoff` / `promptFromCodexKickoff`) reads it back out of the
 * command as one prompt argument.
 *
 * Scope, deliberately narrow:
 *  - Terminal nodes whose command starts `claude` or `codex` on the prompt
 *    placeholder, in graphs WITHOUT a Worktree node (those are the autonomous
 *    graphs migration 3 already handled, with their own policy).
 *  - A command or chatPrompt that already mentions `ready-for-review` — the
 *    template's text, the autonomous one, or anything a user wrote — already
 *    tells its coder how to finish and is left alone.
 *  - `liveCoder.chatPrompt`, when present, wins over the command for a chat
 *    launch, so it gets the plain (unquoted) text the same way.
 *
 * Pure (JSON string in → JSON string out, null when nothing changed) so the
 * transformation is unit-testable without a database; db/index.ts applies it to
 * every `agent_workflows` / `job_workflows` row exactly once (PRAGMA
 * user_version), so a user who later deletes the text is never re-migrated.
 */

import { shellCommands } from '../services/claudeSessions/jobClaudeLaunchSpec.js';
import { WORKTREE_AWARE_FINISH_INSTRUCTIONS, WORKTREE_AWARE_FINISH_SHELL_FRAGMENT } from './templates.js';

interface LooseNode { type?: unknown; data?: Record<string, unknown> }

/** First `{{$job.allTaskDetails}}` (whitespace-tolerant, like the templating engine). */
const ALL_TASK_DETAILS_RE = /\{\{\s*\$job\.allTaskDetails\s*\}\}/;

/** The command the finish-up exists for. Any wording of it means the graph already says how to finish. */
const FINISH_MARKER = 'ready-for-review';

/** Does `command` start a claude or codex coder on the task details? Parsed as the shell would, not substring-matched. */
function launchesCoderOnTask(command: string): boolean {
  return shellCommands(command).some(
    (words) => (words[0] === 'claude' || words[0] === 'codex') && words.some((w) => ALL_TASK_DETAILS_RE.test(w)),
  );
}

export function addCoderFinishUpToDefinition(definitionJson: string): string | null {
  let def: { nodes?: unknown };
  try {
    def = JSON.parse(definitionJson) as { nodes?: unknown };
  } catch {
    return null;
  }
  const nodes = Array.isArray(def.nodes) ? (def.nodes as LooseNode[]) : null;
  if (!nodes || nodes.some((n) => n?.type === 'worktree')) return null;

  let changed = false;
  for (const node of nodes) {
    if (node?.type !== 'terminal' || !node.data || typeof node.data !== 'object') continue;
    const command = node.data.command;
    if (typeof command !== 'string' || !launchesCoderOnTask(command)) continue;

    if (!command.includes(FINISH_MARKER)) {
      node.data.command = command.replace(ALL_TASK_DETAILS_RE, (m) => m + WORKTREE_AWARE_FINISH_SHELL_FRAGMENT);
      changed = true;
    }

    const liveCoder = node.data.liveCoder as { chatPrompt?: unknown } | undefined;
    const chatPrompt = liveCoder?.chatPrompt;
    if (typeof chatPrompt === 'string' && ALL_TASK_DETAILS_RE.test(chatPrompt) && !chatPrompt.includes(FINISH_MARKER)) {
      liveCoder!.chatPrompt = chatPrompt.replace(ALL_TASK_DETAILS_RE, (m) => m + WORKTREE_AWARE_FINISH_INSTRUCTIONS);
      changed = true;
    }
  }

  return changed ? JSON.stringify(def) : null;
}
