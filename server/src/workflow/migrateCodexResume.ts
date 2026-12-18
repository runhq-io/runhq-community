/**
 * One-time data-migration helper: give existing codex graphs the start-or-resume
 * kickoff the codex templates now ship with.
 *
 * Agent graphs are SNAPSHOTTED at creation (AgentEntityService.create →
 * saveForAgent), so shipping a better template does nothing for the codex agents
 * people already have. Theirs still launch `codex … {{$job.allTaskDetails}}` flat:
 * every restart of the job hands codex the ticket again and it starts the work
 * over, having forgotten everything it did — the exact gap this migration closes,
 * and the one claude-code never had (it resumes by named session).
 *
 * The rewrite keeps the user's own command as the fresh-start branch — whatever
 * they edited into it — and only wraps it:
 *
 *   S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S" <flags>; else <their command>; fi
 *
 * `{{$coder.sessionId}}` is supplied by the engine only for terminal nodes tagged
 * `liveCoder.kind`, so the tag is added where a codex command lacks it — without
 * it the rewritten command would die with UnresolvedReferenceError at launch.
 *
 * Pure function (JSON string in → JSON string out) so the transformation is
 * unit-testable without a database; db/index.ts applies it to every
 * `agent_workflows` / `job_workflows` row exactly once (PRAGMA user_version).
 */

import { CODEX_FLAGS, CODEX_LIVE_CODER_COMMAND } from './templates.js';

interface LooseNode { type?: string; data?: Record<string, unknown> }

/** The live-coder resume command as it shipped BEFORE the flags were added to the resume branch. */
const LEGACY_CODEX_LIVE_CODER_COMMAND =
  'S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S" {{$trigger.message}}; ' +
  'else codex --sandbox danger-full-access --ask-for-approval never {{$trigger.message}}; fi';

/** Already a start-or-resume — the presence of the session reference is the marker. */
const CODER_SESSION_REF = '{{$coder.sessionId}}';

/**
 * Does this command launch codex — i.e. is its FIRST TOKEN exactly `codex`?
 *
 * `\b` is not enough: it treats `codex-wrapper --help` and `codex.beta run` as codex,
 * because `-` and `.` are word boundaries. Wrapping those would rewrite a stored command
 * that has nothing to do with the codex CLI. The token must END at whitespace or at the
 * end of the string.
 */
function launchesCodex(command: string): boolean {
  return /^codex(\s|$)/.test(command.trim());
}

/**
 * NOTE — why there is no "does this command launch codex?" sniffer here.
 *
 * A previous version tried to answer that for a command that ALREADY referenced
 * `{{$coder.sessionId}}` but carried no `liveCoder` tag, using a regex for "codex in
 * command position". It is not answerable with a regex: it false-positives on quoted
 * text (`echo "; codex"`) and false-negatives on real invocations (`env DEBUG=1 codex`,
 * `nohup codex`, `command codex`, `if codex --version; then …`). Shell-parsing a stored
 * string to guess intent is the kind of heuristic that quietly does the wrong thing.
 *
 * So this migration only tags what it can be SURE of: a command whose first token is
 * `codex`, which it is wrapping itself. Everything else is left exactly as the user
 * wrote it. Nothing breaks — the engine supplies `$coder` to every terminal node, so an
 * untagged command referencing it resolves to '' rather than throwing — and a user who
 * hand-wrote a resume command can now say so with the Terminal inspector's Coder field.
 */

/**
 * Wrap a fresh-start codex command in the session-resume branch, keeping the user's
 * own command verbatim as the else-branch.
 *
 * `fi` goes on its OWN LINE. These are stored commands people have edited, and
 * `… ; fi` on one line is a live footgun for two of them:
 *
 *   codex … {{$job.allTaskDetails}} # keep this   → `# keep this; fi` — the comment
 *                                                   eats the `fi`, and bash reports
 *                                                   "unexpected end of file"
 *   codex … {{$job.allTaskDetails}} &             → `&; fi` — syntax error
 *
 * A newline terminates the command in both cases. (Verified with `bash -n`; see the
 * tests.) The PTY writer maps the newline to a CR, so the shell reads a continuation
 * line and the compound command parses.
 */
export function wrapCodexCommandWithResume(command: string): string {
  return (
    `S=${CODER_SESSION_REF}; ` +
    `if [ -n "$S" ]; then codex resume "$S" ${CODEX_FLAGS}; ` +
    `else ${command.trim()}\nfi`
  );
}

/**
 * Rewrite a stored WorkflowDefinition JSON string so its codex nodes resume:
 *
 *  - Terminal nodes whose command launches codex get wrapped in the start-or-resume
 *    branch, and tagged `liveCoder.kind = 'codex'` if they weren't already (the tag
 *    is what makes the engine resolve `{{$coder.sessionId}}` for the node).
 *  - Live Coder nodes still carrying the exact old default command are refreshed to
 *    the current one, which restates the non-interactive flags on resume so a woken
 *    session can't come back up sitting on an approval prompt. Only an EXACT match
 *    is touched — a user-edited command is theirs.
 *
 * Idempotent: a command that already references `{{$coder.sessionId}}` is left alone.
 * Returns the rewritten JSON, or null when nothing changed.
 */
export function addCodexResumeToDefinition(definitionJson: string): string | null {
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
    if (!node?.data || typeof node.data !== 'object') continue;

    if (node.type === 'terminal') {
      const command = node.data.command;
      if (typeof command !== 'string') continue;

      // Already resuming (ours, or hand-written) — leave it completely alone. See the
      // note above on why we do not try to infer whether it launches codex.
      if (command.includes(CODER_SESSION_REF)) continue;
      // The only thing we act on: a command whose FIRST TOKEN is codex. That is
      // unambiguous — `git commit -m "switch to codex"` cannot match it.
      if (!launchesCodex(command)) continue;

      node.data.command = wrapCodexCommandWithResume(command);
      node.data.liveCoder = { kind: 'codex' };
      changed = true;
      continue;
    }

    if (node.type === 'live-coder' && node.data.kind === 'codex') {
      if (node.data.command === LEGACY_CODEX_LIVE_CODER_COMMAND) {
        node.data.command = CODEX_LIVE_CODER_COMMAND;
        changed = true;
      }
    }
  }

  return changed ? JSON.stringify(def) : null;
}
