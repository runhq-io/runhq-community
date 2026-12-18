/**
 * Data migration: stop telling a member's own job that a customer is reading it.
 *
 * The autonomous coder templates used to ship one fixed policy for talking to
 * the ticket's people: narrate in `runhq say`, post `runhq milestone`s, and
 * "every say and milestone is shown to the customer and is screened". That is
 * true for a widget ticket and false for a member's own — yet a workspace runs
 * one agent for both. On a member's ticket the coder dutifully `say`d detailed
 * replies, the leak screen blocked them, and the coder rewrote them and told the
 * member its replies had been filtered. The policy is now `{{$job.liveChatInstructions}}`, chosen per job
 * from its ticket (templates.ts, LIVE_CHAT_INSTRUCTIONS).
 *
 * Workflow definitions are SNAPSHOTTED — per agent at creation, per job at fork
 * — so the template change reaches nobody who already has a graph. This rewrite
 * gives those graphs the same text a fresh autonomous coder ships with.
 *
 * Scope, deliberately exact: only the policy text exactly as the templates
 * shipped it (one wording ever, f9fc6c142) is rewritten, in a Terminal node's
 * command, `liveCoder.chatPrompt` or agentic `instructions`. A user who edited
 * it wrote their own policy and keeps it — `/say` still screens only what a
 * customer can read, whatever the prompt says. The text has no `'`, so it is the
 * same characters inside the command's single-quoted shell fragment.
 *
 * Pure (JSON string in → JSON string out, null when nothing changed) so it is
 * unit-testable without a database; db/index.ts applies it to every
 * `agent_workflows` / `job_workflows` row exactly once (PRAGMA user_version).
 */

/** The ask-permission sentence the old text put before the finish-up steps. */
const SHIPPED_ASK =
  'You MAY ask the user a SHORT clarifying question (via `runhq say`) when you are genuinely blocked or a decision would materially change the outcome — otherwise make a reasonable assumption and keep going.\n';

/** The two-channel policy the old text ended with. */
const SHIPPED_CHANNELS =
  'Keep people informed using TWO channels, each with its own cadence:\n' +
  '• `runhq say "<text>"` — the LIVE CHAT where the user is working with you. Post FREQUENT, SHORT (one or two sentence) updates here, and ASK any clarifying questions here. This is the back-and-forth conversation; keep it light and plain so a non-technical user can follow along.\n' +
  '• `runhq milestone "<text>"` — the customer ACTIVITY FEED. Post ONLY at a real status change — when you reproduce the issue, when you find the cause, when you start implementing, and a final note when it is ready for review — each as ONE short plain sentence summarizing that milestone.\n' +
  'Every `say` and `milestone` is shown to the customer and is screened: NEVER include file contents, code, file paths, commands, URLs, internal identifiers (job/branch/PR ids), or secrets — a rejected update must be rewritten in plain language before it will post.';

const SHIPPED_STEPS =
  'When you have finished implementing the change above:\n' +
  '1. Commit your work with a clear, descriptive message.\n' +
  '2. Push the current branch: `git push -u origin HEAD`.\n' +
  '3. Mark the job ready for review: `runhq ready-for-review --summary "Implemented <brief summary>"`.\n' +
  'Do NOT open or merge a pull request yourself — RunHQ opens the pull request automatically when you push your branch; `runhq ready-for-review` only marks it ready for review.\n';

const SHIPPED_INTRO =
  '\n\n---\n' +
  'You are an autonomous coder working on an isolated branch. Work the task end to end. ';

/** The autonomous finish-up exactly as the templates shipped it before the policy depended on the ticket. */
export const SHIPPED_AUTONOMOUS_FINISH = SHIPPED_INTRO + SHIPPED_ASK + SHIPPED_STEPS + SHIPPED_CHANNELS;

/** What it becomes: the same finish-up, its policy chosen per job. */
export const AUDIENCE_AWARE_AUTONOMOUS_FINISH = SHIPPED_INTRO + SHIPPED_STEPS + '{{$job.liveChatInstructions}}';

interface LooseNode { type?: unknown; data?: Record<string, unknown> }

const rewrite = (value: unknown): string | null =>
  typeof value === 'string' && value.includes(SHIPPED_AUTONOMOUS_FINISH)
    ? value.split(SHIPPED_AUTONOMOUS_FINISH).join(AUDIENCE_AWARE_AUTONOMOUS_FINISH)
    : null;

export function makeLiveChatInstructionsAudienceAware(definitionJson: string): string | null {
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
    if (node?.type !== 'terminal' || !node.data || typeof node.data !== 'object') continue;
    for (const key of ['command', 'instructions'] as const) {
      const next = rewrite(node.data[key]);
      if (next !== null) {
        node.data[key] = next;
        changed = true;
      }
    }
    const liveCoder = node.data.liveCoder as Record<string, unknown> | undefined;
    if (liveCoder && typeof liveCoder === 'object') {
      const next = rewrite(liveCoder.chatPrompt);
      if (next !== null) {
        liveCoder.chatPrompt = next;
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(def) : null;
}
