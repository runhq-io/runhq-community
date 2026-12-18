/**
 * suggestAgentForTodo — shared AI agent-suggestion helper.
 *
 * Given a todo and a pre-filtered list of candidate agents, asks TypeSafe Jev
 * (via the cloud API proxy) to pick the best agent, the first command, and
 * whether the work needs an isolated branch — three typed decisions answered
 * in one ~300 ms pass, where the Haiku call this replaced took seconds and had
 * to be parsed out of free text. Falls back gracefully when the API is
 * unavailable.
 *
 * Jev lives behind RunHQ's metered proxy. On a workspace whose plan has no
 * RunHQ AI the same questions go to the server's model instead
 * (`modelProvider/decideQuestions.ts`): the coder the owner signed in.
 *
 * Used by:
 *   - POST /todos/:id/suggest-assignment  (user-facing, full agent list)
 *   - POST /api/internal/widget-triager-suggest  (BE→workspace, filtered list)
 */

import { CODER_KIND_LABEL, type ActivityLogEntry, type AgentEntity, type Todo } from '@runhq/server-protocol';
import { choice, classifyWithJev, noul, type JevDeps } from './jevClassifier.js';
import { decideWithModel } from './modelProvider/decideQuestions.js';
import type { ServerModel } from './modelProvider/ModelProvider.js';

export interface SuggestAgentDeps extends JevDeps {
  /**
   * The server's model (`ModelRouter`). While it does not reach RunHQ AI
   * (`usesHosted()` false) the questions are asked of it rather than of Jev.
   * Absent: Jev only, as before.
   */
  serverModel?: (ServerModel & { usesHosted(): boolean }) | null;
  /**
   * The coding agent (Claude Code / Codex) the agent's workflow launches, or
   * null when its workflow runs none. This is what tells a coder from, say, a
   * support agent: names and descriptions don't — a coder created from a
   * template has no description at all, while a support agent's describes
   * tickets and issues, which reads like a match for any bug report.
   */
  coderKindOf: (agentId: string) => 'claude' | 'codex' | null;
  /**
   * The server's `defaultTaskUseWorktree` setting. When false, the AI is never
   * asked to decide the worktree question and every suggestion comes back with
   * `useWorktree: false` — the owner has opted their workspace out of isolated
   * branches, so only an explicit human check may turn one on. Defaults to true.
   */
  worktreeSuggestionEnabled?: boolean;
}

export interface AgentSuggestion {
  agentId: string | null;
  command: string;
  /**
   * Whether this task should run on an isolated git worktree+branch. True for
   * most coding tasks (anything non-trivial that edits the repo); false only
   * for lightweight tasks (a tiny tweak, a question, a quick one-liner) where
   * an isolated branch + PR would be overkill. The client only surfaces this
   * on git-backed projects; on others it is ignored. Always false when the
   * server's `defaultTaskUseWorktree` setting is off.
   */
  useWorktree: boolean;
}

/**
 * Build the comment/activity text that provides task context for the prompt.
 * Accepts an already-resolved activity feed to keep the helper pure / testable.
 */
export function buildCommentContext(comments: ActivityLogEntry[]): string {
  if (comments.length === 0) return '(none)';
  return comments
    .map((cm) => `${cm.createdByName || 'User'}: ${cm.content}`)
    .join('\n')
    .slice(0, 1500);
}

/**
 * The command shortcuts the Assign dialog offers, verbatim — the option
 * labels of the `command` question, so the answer IS the command.
 */
const COMMAND_OPTIONS = {
  'Proceed with implementation': 'The task is ready to be built: a feature, change or fix whose cause is already understood.',
  'Test and reproduce the issue': 'A reported bug or problem that first needs investigating or reproducing before it can be fixed.',
  'Review and see if the issue has been resolved': 'Work that may already be done and needs verifying or reviewing.',
} as const;

/** An agent as Jev weighs it: who it is, and whether it can work on code. */
function describeAgent(agent: AgentEntity, coder: 'claude' | 'codex' | null) {
  return {
    name: agent.name,
    ...(agent.description ? { description: agent.description } : {}),
    runs: coder
      ? `${CODER_KIND_LABEL[coder]}, a coding agent that reads, edits, runs and tests the code`
      : 'no coding agent: it cannot change or run code',
  };
}

/**
 * Probability above which Jev's "needs an isolated branch" answer turns the
 * worktree on. The question is phrased so that isolation is the default for
 * code changes; only work Jev is more likely than not to call lightweight
 * stays on the shared checkout.
 */
const WORKTREE_THRESHOLD = 0.5;

/**
 * Ask Jev to pick the best agent for a todo, its first command, and (when
 * the server allows it) whether it needs an isolated branch.
 *
 * @param todo     The todo to assign.
 * @param agents   Candidate agents (caller is responsible for filtering).
 *                 Returns `{ agentId: null, command: '' }` when empty.
 * @param comments Activity feed entries used as additional context.
 * @param deps     Minimal I/O deps (API URL + auth token getter).
 * @returns        { agentId, command, useWorktree } — agentId is always a
 *                 member of `agents` (the first coder when Jev is unavailable).
 */
export async function suggestAgentForTodo(
  todo: Todo,
  agents: AgentEntity[],
  comments: ActivityLogEntry[],
  deps: SuggestAgentDeps,
): Promise<AgentSuggestion> {
  if (agents.length === 0) return { agentId: null, command: '', useWorktree: false };

  // When the owner has disabled the worktree default for this workspace, Jev
  // never weighs in on the isolated-branch question: it is not asked, and
  // every code path below reports `useWorktree: false`.
  const suggestWorktree = deps.worktreeSuggestionEnabled !== false;
  const coderOf = new Map(agents.map((a) => [a.id, deps.coderKindOf(a.id)]));
  // Every command the dialog offers is work on the code, so without Jev the
  // default is the first agent that can do it.
  const defaultAgentId = (agents.find((a) => coderOf.get(a.id)) ?? agents[0]).id;
  const fallback: AgentSuggestion = { agentId: defaultAgentId, command: '', useWorktree: suggestWorktree };

  const state = {
    task: {
      title: todo.title,
      description: todo.description || '(none)',
      status: todo.status,
      comments: buildCommentContext(comments),
    },
  };

  const questions = {
    // A single candidate is not a decision — don't spend a question on it.
    ...(agents.length > 1 ? {
      agent: choice(
        'Which agent should take this task? The agent works the task on its own in the project\'s code '
          + 'repository. Pick one that can do the work the task needs: only an agent that runs a coding '
          + 'agent can read, change, run or test code.',
        Object.fromEntries(agents.map((a) => [a.id, describeAgent(a, coderOf.get(a.id) ?? null)])),
      ),
    } : {}),
    command: choice('Which instruction should the agent start this task with?', COMMAND_OPTIONS),
    ...(suggestWorktree ? {
      useWorktree: noul(
        'Should this task run on its own isolated git branch (a worktree) that keeps it from conflicting '
          + 'with concurrent tasks and opens a pull request for review?',
        {
          true: 'Coding work that changes the repository — most features, fixes and refactors.',
          false: 'Genuinely lightweight work where a branch and pull request would be overkill: '
            + 'a tiny one-line tweak, a doc typo, a question, or a task that changes no code.',
        },
      ),
    } : {}),
  };

  const context = { taskId: todo.id, taskLabel: todo.title };
  // Whatever answered, the result names a real candidate and a real command:
  // checked so a misbehaving upstream can never hand the dialog an unknown one.
  const suggestion = (agentId: string, command: string, isolate: boolean): AgentSuggestion => ({
    agentId: agents.some((a) => a.id === agentId) ? agentId : defaultAgentId,
    command: Object.hasOwn(COMMAND_OPTIONS, command) ? command : '',
    useWorktree: suggestWorktree && isolate,
  });

  if (deps.serverModel && !deps.serverModel.usesHosted()) {
    const decided = await decideWithModel(state, questions, deps.serverModel, context);
    if (!decided) return fallback;
    return suggestion(decided.agent ?? defaultAgentId, decided.command, decided.useWorktree ?? true);
  }

  const result = await classifyWithJev(state, questions, deps, context);
  if (!result) return fallback;
  const { answers } = result;
  return suggestion(answers.agent?.choice ?? defaultAgentId, answers.command.choice, (answers.useWorktree?.noul ?? 1) >= WORKTREE_THRESHOLD);
}
