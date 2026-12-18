/**
 * One-time data-migration helper for moving the autonomous finish-up
 * instructions out of the Worktree node's runtime injection and into the
 * graph itself as visible Terminal-node text.
 *
 * History: the Worktree node executor (and the job-context resolver for
 * worktree-backed jobs) used to invisibly append the "commit → push →
 * `runhq ready-for-review`, don't ask questions" instructions to
 * `$job.allTaskDetails` at run time. That injection was removed — prompt
 * content now lives visibly in the Terminal command (see
 * AUTONOMOUS_FINISH_INSTRUCTIONS in templates.ts). Agent graphs are
 * SNAPSHOTTED at creation (AgentEntityService.create → saveForAgent), so
 * existing autonomous agents still carry commands that relied on the
 * injection; without rewriting them, their agents would finish a task and
 * never push or signal ready — the job would hang. This module performs the
 * equivalent rewrite on stored definitions: graphs that contain a Worktree
 * node get the instructions appended, as text, where the injection used to
 * land.
 *
 * Pure function (JSON string in → JSON string out) so the transformation is
 * unit-testable without a database; db/index.ts applies it to every
 * `agent_workflows` / `job_workflows` row exactly once (PRAGMA user_version).
 */

import {
  AUTONOMOUS_FINISH_INSTRUCTIONS,
  AUTONOMOUS_FINISH_SENTINEL,
  AUTONOMOUS_FINISH_SHELL_FRAGMENT,
} from './templates.js';

/**
 * First `{{$job.allTaskDetails}}` placeholder (whitespace-tolerant, like the
 * templating engine's PLACEHOLDER regex). Non-global: we append after the
 * first occurrence only — the placeholder is the prompt argument and appears
 * once in practice; appending to every occurrence would duplicate the text
 * within a single prompt.
 */
const ALL_TASK_DETAILS_RE = /\{\{\s*\$job\.allTaskDetails\s*\}\}/;

interface LooseNode {
  type?: unknown;
  data?: Record<string, unknown>;
}

/**
 * Rewrite a stored WorkflowDefinition JSON string so the autonomous finish-up
 * instructions appear as visible text in its Terminal nodes:
 *
 *  - Only graphs containing a Worktree node are touched (those are the graphs
 *    that previously received the runtime injection).
 *  - `data.command` (PTY mode) gets the single-quoted shell fragment
 *    concatenated directly after the `{{$job.allTaskDetails}}` placeholder —
 *    the same shape the current templates ship with.
 *  - `data.instructions` (agentic mode) is prompt text, not shell, so it gets
 *    the plain instructions appended after the placeholder.
 *  - Idempotent per field via the sentinel: a command/instructions string that
 *    already contains the instructions (template-new or user-edited) is left
 *    alone.
 *
 * Returns the rewritten JSON string, or null when nothing changed (unparseable
 * input, no worktree node, no eligible terminal fields).
 */
export function appendFinishInstructionsToDefinition(definitionJson: string): string | null {
  let def: { nodes?: unknown };
  try {
    def = JSON.parse(definitionJson) as { nodes?: unknown };
  } catch {
    return null;
  }
  const nodes = Array.isArray(def.nodes) ? (def.nodes as LooseNode[]) : null;
  if (!nodes || !nodes.some(n => n?.type === 'worktree')) return null;

  let changed = false;
  for (const node of nodes) {
    if (node?.type !== 'terminal' || !node.data || typeof node.data !== 'object') continue;

    const command = node.data.command;
    if (
      typeof command === 'string' &&
      ALL_TASK_DETAILS_RE.test(command) &&
      !command.includes(AUTONOMOUS_FINISH_SENTINEL)
    ) {
      node.data.command = command.replace(ALL_TASK_DETAILS_RE, m => m + AUTONOMOUS_FINISH_SHELL_FRAGMENT);
      changed = true;
    }

    const instructions = node.data.instructions;
    if (
      typeof instructions === 'string' &&
      ALL_TASK_DETAILS_RE.test(instructions) &&
      !instructions.includes(AUTONOMOUS_FINISH_SENTINEL)
    ) {
      node.data.instructions = instructions.replace(ALL_TASK_DETAILS_RE, m => m + AUTONOMOUS_FINISH_INSTRUCTIONS);
      changed = true;
    }
  }

  return changed ? JSON.stringify(def) : null;
}
