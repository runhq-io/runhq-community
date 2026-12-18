/**
 * Data migration: make existing Claude Code graphs START the conversation they
 * cannot resume, instead of dying at it.
 *
 * Workflow definitions are SNAPSHOTTED — per agent at creation, per job at fork
 * — so a better `templates.ts` reaches nobody who already has one. Their stored
 * commands decide "resume or start?" from a marker file the kickoff `touch`ed
 * BEFORE launching claude:
 *
 *   mkdir -p ~/.claude-sessions; M=~/.claude-sessions/<taskId>; …
 *   elif [ -f "$M" ]; then claude --resume <pinned id> …; else touch "$M"; claude --session-id …
 *
 * The marker records an INTENT to start a conversation, not the existence of
 * one. Claude writes no transcript if it exits before its first model turn, the
 * CLI prunes transcripts on its own schedule, and a job whose coder ran before
 * the pinned-id scheme has its conversation under an id the CLI minted. In each
 * case the marker is there and the conversation is not, so every later run took
 * the resume branch and the CLI answered
 *
 *   No conversation found with session ID: <id>            (exit 1)
 *
 * — the Run button doing nothing but print an error, permanently, because
 * nothing ever clears the marker. (Reproduced against claude 2.1.273 with the
 * stored command of a real job; the live-coder command had the same hole with no
 * guard at all, so chat messages to such a job were lost too.)
 *
 * The rewrite is surgical — users edit these commands — and only ever swaps the
 * CONDITION for the engine's real answer, `{{$coder.sessionId}}` (the task's
 * conversation id when the CLI holds it, '' when it does not; see
 * services/claudeSessions/claudeConversationStore.ts). The branches themselves,
 * including whatever finish-up prose the user edited into the prompt, are kept
 * byte-for-byte:
 *
 *   marker kickoff  → the same shell with the marker gone and the branch taken on
 *                     `[ -n '{{$coder.sessionId}}' ]`
 *   flat `claude --resume {{$job.claudeSessionId}} …`
 *                   → `if [ -n '{{$coder.sessionId}}' ]; then <their command>;
 *                      else <their command, --resume → --session-id>\nfi`
 *
 * `--resume {{$job.claudeSessionId}}` is left as written inside the guarded
 * branch: both placeholders derive the same v5 UUID from the task id, and the
 * guard is what proves the conversation exists.
 *
 * Pure (JSON string in → JSON string out, null when nothing changed) so the
 * transformation is unit-testable without a database; db/index.ts applies it to
 * every `agent_workflows` / `job_workflows` row exactly once (PRAGMA
 * user_version). Idempotent: a command that already references
 * `{{$coder.sessionId}}` is left alone.
 */

interface LooseNode { type?: string; data?: Record<string, unknown> }

/** Already start-or-resume — the presence of the engine's answer is the marker. */
const CODER_SESSION_REF = '{{$coder.sessionId}}';
/** The guard both rewritten shapes branch on. */
const GUARD = `[ -n '${CODER_SESSION_REF}' ]`;

/** `{{$job.x}}` with the spacing the templating layer tolerates. */
const ref = (path: string) => String.raw`\{\{\s*\$job\.${path}\s*\}\}`;

/** The marker prelude, the branch test, and the `touch` — the three constructs that encode "resume?". */
const MARKER_PRELUDE = new RegExp(String.raw`mkdir -p ~/\.claude-sessions;\s*M=~/\.claude-sessions/${ref('taskId')};\s*`);
const MARKER_TEST = /\[ -f "\$M" \]/;
const MARKER_TOUCH = /touch "\$M";\s*/;

/** `claude --resume {{$job.claudeSessionId}}`, quoted or bare — our own pinned-resume, and only ours. */
const PINNED_RESUME = new RegExp(String.raw`(claude\s+--resume\s+)(['"]?)(${ref('claudeSessionId')})\2`);

/** Does this command launch claude at all? First token only — `git commit -m "claude"` must not match. */
function launchesClaude(command: string): boolean {
  return /^claude(\s|$)/.test(command.trim());
}

/**
 * Rewrite the marker-file kickoff: same branches, real condition.
 *
 * All three constructs must be present and the result must mention neither the
 * marker dir nor `$M`. A command that only half-matches has been edited into
 * something this cannot reason about — rewriting the parts we recognise could
 * leave `$M` referenced but never set, which is worse than the bug. Those are
 * returned untouched.
 */
function rewriteMarkerKickoff(command: string): string | null {
  if (!MARKER_PRELUDE.test(command) || !MARKER_TEST.test(command) || !MARKER_TOUCH.test(command)) return null;
  const next = command
    .replace(MARKER_PRELUDE, '')
    .replace(MARKER_TEST, GUARD)
    .replace(MARKER_TOUCH, '');
  if (next.includes('.claude-sessions') || next.includes('$M')) return null;
  return next;
}

/**
 * Wrap a flat `claude --resume <pinned id> …` in the guard, with a start branch
 * built from the user's own command so their flags, name and message survive.
 *
 * `fi` goes on its OWN LINE. These are stored commands people edit, and `… ; fi`
 * on one line breaks the moment the command ends in a `#` comment (which
 * swallows the `; fi`) or a `&`. A newline terminates both; the PTY writer maps
 * it to a CR, so the shell just reads a continuation line.
 */
function wrapFlatResume(command: string): string | null {
  const trimmed = command.trim();
  if (!launchesClaude(trimmed) || !PINNED_RESUME.test(trimmed)) return null;
  const fresh = trimmed.replace(PINNED_RESUME, (_m, _lead, quote: string, id: string) =>
    `claude --session-id ${quote}${id}${quote}`);
  return `if ${GUARD}; then ${trimmed}; else ${fresh}\nfi`;
}

/** Rewrite one command string; anything unrecognised comes back identical. */
export function claudeStartOrResumeInCommand(command: string): string {
  if (command.includes(CODER_SESSION_REF)) return command;
  return rewriteMarkerKickoff(command) ?? wrapFlatResume(command) ?? command;
}

/**
 * Apply the rewrite to every `terminal` and `live-coder` node command in a
 * definition. A rewritten terminal node is tagged `liveCoder.kind = 'claude'`
 * when it carries no tag: the tag is what makes the engine resolve
 * `{{$coder.sessionId}}` for the node, and without it the rewritten command
 * would die with UnresolvedReferenceError at launch.
 *
 * Returns the new JSON, or null when nothing changed (or the definition is not
 * parseable — a broken row is left for a human).
 */
export function addClaudeStartOrResumeToDefinition(definitionJson: string): string | null {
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
    if (node?.type !== 'terminal' && node?.type !== 'live-coder') continue;
    const command = node.data?.command;
    if (typeof command !== 'string') continue;

    const next = claudeStartOrResumeInCommand(command);
    if (next === command) continue;

    node.data!.command = next;
    if (node.type === 'terminal' && !node.data!.liveCoder) {
      node.data!.liveCoder = { kind: 'claude' };
    }
    changed = true;
  }

  return changed ? JSON.stringify(def) : null;
}
