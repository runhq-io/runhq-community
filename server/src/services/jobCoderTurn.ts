/**
 * Is this job's coder in the middle of a turn — right now?
 *
 * Every AUTOMATIC archive is a judgement about a job at rest, and until this
 * existed "at rest" was read off `jobs.status` alone (`JobService.archive`
 * refuses anything but `completed`/`idle`). That column is a cache, and one of
 * its writers says something narrower than "the coder stopped":
 * `runhq ready-for-review` marks the job `completed` from INSIDE a turn — it
 * is the agent announcing its deliverable, and nothing stops the same turn
 * from carrying on. The monitor then deliberately holds that `completed`
 * against the coder's own output (see JobActivityMonitor's authoritative
 * terminal state), so the row can read `completed` for as long as the turn
 * runs.
 *
 * Regression: a person asked a follow-up; the coder ran ready-for-review
 * twenty seconds later and worked on for another sixteen minutes; a deploy
 * four minutes in promoted the task and archived the job — mid-turn, with
 * "Claude is working…" on screen.
 *
 * The coder itself is the authority on whether it is working, and each kind
 * says so outright:
 *
 *   - a chat-process coder (Claude stream-json, or Codex) through its session
 *     manager's `activity()`: a turn in flight, subagents still running, or a
 *     question it is blocked on;
 *   - a terminal `claude` through the CLI's own process registry, which the
 *     CLI flips between `idle` and `busy` around every turn — probed per
 *     terminal by TerminalSessionManager (see terminalClaudeSession.ts) —
 *     and, because that reads `idle` while the coder waits on agents it sent
 *     off in the background, through its transcript's record of those agents
 *     (see transcriptBackgroundAgents.ts). Regression: two agents launched,
 *     the turn ended a minute later, a deploy archived the job two minutes
 *     after that, and the agents committed the round 10 and 15 minutes on.
 *
 * Only a positive statement counts. An unknown (no registry status, no live
 * process) is not taken as work, so a job whose coder is gone is archived
 * exactly as before.
 */

import type { CoderChatActivity } from './JobActivityMonitor.js';
import type { TerminalClaudeState, TerminalProbedActivity } from './terminalStateProbe.js';

export interface JobCoderTurnDeps {
  /** The job's chat-process coder, when it has one — the same lookup the activity monitor makes. */
  coderChatForJob(jobId: string): CoderChatActivity | null;
  /**
   * The job's terminals, each with its last probed activity (null before the
   * first probe) and the HOME its `claude` keeps its registry and transcripts
   * under.
   */
  terminalsForJob(jobId: string): Array<{ activity: TerminalProbedActivity | null; claudeHomeDir: string }>;
  /** Background agents a terminal's `claude` launched and is still waiting on (`terminalClaudeOpenAgents`). */
  terminalClaudeOpenAgents(claude: TerminalClaudeState, homeDir: string): string[];
}

/**
 * Why the job's coder is mid-turn, or null when nothing says it is. The
 * reason is for the log line of the archive that was refused.
 */
export type JobCoderMidTurn = (jobId: string) => string | null;

export function createJobCoderMidTurn(deps: JobCoderTurnDeps): JobCoderMidTurn {
  return (jobId) => {
    const chat = deps.coderChatForJob(jobId);
    if (chat) {
      if (chat.inFlight) return "the coder's chat turn is in flight";
      if (chat.backgroundAgents > 0) return `${chat.backgroundAgents} subagent(s) the coder launched are still running`;
      if (chat.openQuestions.length > 0) return 'the coder is waiting on a question it asked';
    }
    for (const terminal of deps.terminalsForJob(jobId)) {
      const claude = terminal.activity?.claude;
      if (!claude) continue;
      if (claude.activity === 'working') return 'the Claude Code in its terminal is mid-turn';
      // Read only when the registry has not already answered: the transcript
      // is the costlier source, and a busy turn needs no second opinion.
      const open = deps.terminalClaudeOpenAgents(claude, terminal.claudeHomeDir);
      if (open.length > 0) return `${open.length} background agent(s) the Claude Code in its terminal launched are still running`;
    }
    return null;
  };
}
