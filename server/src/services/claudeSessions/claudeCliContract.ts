/**
 * What the chat surface assumes about the `claude` CLI, and against which
 * versions those assumptions were last verified.
 *
 * The chat drives the CLI the way the Agent SDK does — it spawns the binary
 * with `--output-format stream-json --input-format stream-json` and speaks
 * the same control requests the SDK's own `sdk.mjs` sends (`initialize`,
 * `interrupt`, `set_permission_mode`, `set_model`; checked against
 * @anthropic-ai/claude-agent-sdk 0.3.266). Two things it reads are CLI
 * internals with no SDK equivalent, and are the ones a release can break:
 *
 *   - the per-process registry `~/.claude/sessions/<pid>.json` (which
 *     conversation a running TUI is on; a fallback since RunHQ now launches
 *     a job's coder with a pre-assigned `--session-id`);
 *   - the transcript record shapes in `~/.claude/projects/<slug>/<id>.jsonl`
 *     (history replay, the permission mode a re-attach inherits — the
 *     `permission-mode` record, or the stamp on each user turn — and the
 *     background agents a terminal coder is still waiting on).
 *
 * `claudeCliContract.live.test.ts` exercises every assumption below against
 * the INSTALLED binary, so a CLI upgrade fails a test instead of surfacing as
 * a wrong chat. At runtime the server compares the installed version with
 * the last verified one and says so, loudly, when it is newer.
 */

import { execFile } from 'node:child_process';

/** CLI versions the live contract test has passed against, newest last. */
export const VALIDATED_CLAUDE_VERSIONS = ['2.1.263', '2.1.265', '2.1.266', '2.1.267', '2.1.268', '2.1.273', '2.1.274', '2.1.322'] as const;

/** Each assumption, named — the live test asserts them one by one. */
export const CLAUDE_CLI_ASSUMPTIONS = [
  'flags: --print --verbose --output-format --input-format --include-partial-messages --replay-user-messages --session-id --resume --permission-mode --model --effort --dangerously-skip-permissions --allow-dangerously-skip-permissions --name --permission-prompt-tool',
  'questions: AskUserQuestion is NOT offered in --print mode unless a permission-prompt host is declared; `--permission-prompt-tool stdio` enables it and routes every permission decision to us as an inbound control_request { subtype:"can_use_tool", tool_name, tool_use_id, input, requires_user_interaction }. The question reaches the stream first as a normal assistant tool_use block ({ questions:[{question,header,multiSelect,options:[{label,description}]}] }); the ask is answered with a control_response { behavior:"allow", updatedInput:{ ...input, answers, response? } }, answers keyed by question TEXT (an array for multiSelect). An unanswered ask blocks the turn forever (askUserQuestionTimeout defaults to never) and an interrupt is the escape hatch. The transcript keeps the ORIGINAL input, so the tool_result prose is the only record of the answers: `Your questions have been answered: "Q"="A", …` / `The user answered: …` / `The user responded: <text>` / `"Q"=(no option selected)` / `The user did not answer the questions.`',
  'permission modes: default acceptEdits plan auto manual dontAsk bypassPermissions',
  'stream-json: system/init carries session_id, model, permissionMode; assistant messages carry message.model and stop_reason; user turns are echoed with --replay-user-messages',
  'control: initialize → { models[], current_permission_mode }; set_permission_mode and set_model succeed live; interrupt is answered',
  'bypass: a live set_permission_mode → bypassPermissions is refused ("Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions") unless the launch passed --allow-dangerously-skip-permissions, which allows the switch without starting in it (verified 2.1.292)',
  'control: set_effort is NOT a subtype; the chat changes effort by re-attaching with --effort (2.1.268 also accepts apply_flag_settings { settings: { effortLevel } } live — not relied upon)',
  'control: get_settings → { applied: { model, effort } } is the effort the session RUNS at — the --effort flag, else the CLI\'s own resolution (settings.json effortLevel, else the model default) that neither initialize nor system/init carries; null for a model without effort levels (Haiku 4.5 — the `haiku` alias is Haiku 5.5, which has them, verified 2.1.322); it changes with set_model',
  'registry: ~/.claude/sessions/<pid>.json with pid, sessionId, cwd, procStart (= /proc starttime), startedAt (epoch ms)',
  'background agents (transcriptBackgroundAgents.ts): an Agent launched with run_in_background is recorded as a user record with toolUseResult { status:"async_launched", agentId }; its end as a <task-notification> naming <task-id>agentId</task-id>, delivered as a queue-operation enqueue (content), a queued_command attachment (prompt) or a user message — any of them, none on every notification (surveyed 2.1.287)',
  'transcript: <home>/.claude/projects/<cwd with [^A-Za-z0-9] → ->/<sessionId>.jsonl; user/assistant records wrap message{role,content}; cwd field present; permission-mode records (the TUI\'s; a stream-json run writes none) and a permissionMode stamp on every user turn (both transports); custom-title from --name; local-command wrappers for slash commands',
  'resume: --resume <uuid> restores the conversation; a model set LIVE (set_model) is remembered by the session, a --model flag and the permission mode are per-invocation; --session-id and --name coexist. NOT relied upon: --resume <name> (a picker search; exits 1 for task:<id> names in print mode — verified 2.1.266)',
  'resume needs a conversation to exist: a --session-id run that ends before its first model turn writes no transcript, and --resume at an id with no transcript exits 1 with "No conversation found with session ID: <id>" — which is why a relaunch asks the store first (claudeConversationStore.ts) and starts the session instead when the answer is no. A transcript IS found from another cwd (the lookup is by id, not by project dir)',
  'start needs a conversation NOT to exist: --session-id <id> at an id whose transcript sits under the cwd\'s project dir exits 1 with "Session ID <id> is already in use." — and from a cwd whose project dir does not hold it, starts a SECOND conversation under the same id with none of the first one\'s context (the uniqueness check is per project dir; verified 2.1.274). Either way the message that came with the launch is lost to the coder, which is why the chat relaunch (JobClaudeSessionService.ts) never passes --session-id for an id the store finds anywhere',
  'user content: base64 image blocks are accepted in a user turn',
  'batched echo: messages still queued when a turn ends run as ONE turn — each but the last is echoed alone under its uuid, the last is echoed (and recorded in the transcript) with the whole batch as content, earlier texts suffixed "\\n" (2.1.318); ClaudeCodeSessionManager shows each echo as what was sent under it',
  'sign-in: `claude auth status --json` reports loggedIn/authMethod/apiProvider (+ email/subscriptionType for a claude.ai login, apiKeySource when an API key is in use — "/login managed key" after a Console login), and exits 1 when logged out, JSON still printed; `claude auth login` prints an https://claude.com/…/oauth/authorize link then "Paste code here" and answers a bad code with "Invalid code"; a turn with no login at all results in is_error with "Not logged in · Please run /login" (an expired login is a 401)',
  'sign-in accounts: `claude auth login --help` lists --claudeai (Claude subscription, the default) and --console (Anthropic Console, API usage billing); `--console` is the same paste-a-code flow behind an https://platform.claude.com/oauth/authorize link',
] as const;

export interface ClaudeCliVersionCheck {
  installed: string | null;
  validated: string;
  /** True when the installed CLI is newer than anything the contract test has passed against. */
  newerThanValidated: boolean;
}

export function parseClaudeVersion(output: string): string | null {
  const match = output.match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match[0] : null;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

export function latestValidatedVersion(): string {
  return VALIDATED_CLAUDE_VERSIONS[VALIDATED_CLAUDE_VERSIONS.length - 1];
}

/** Run `claude --version` and compare with the last validated version. */
export function checkClaudeCliVersion(claudeBin = 'claude'): Promise<ClaudeCliVersionCheck> {
  const validated = latestValidatedVersion();
  return new Promise((resolve) => {
    execFile(claudeBin, ['--version'], { timeout: 15_000 }, (err, stdout) => {
      const installed = err ? null : parseClaudeVersion(String(stdout));
      resolve({ installed, validated, newerThanValidated: installed !== null && compareVersions(installed, validated) > 0 });
    });
  });
}

/** One line for the log when the installed CLI is ahead of what was verified. */
export function describeVersionDrift(check: ClaudeCliVersionCheck): string | null {
  if (!check.installed) return `[ClaudeCode] could not read the claude CLI version; the chat's assumptions were last verified against ${check.validated}`;
  if (!check.newerThanValidated) return null;
  return (
    `[ClaudeCode] claude ${check.installed} is newer than ${check.validated}, the last version the chat's ` +
    `CLI assumptions were verified against. Run claudeCliContract.live.test.ts and, if it passes, add ${check.installed} ` +
    `to VALIDATED_CLAUDE_VERSIONS. Assumptions at risk: ${CLAUDE_CLI_ASSUMPTIONS.length} (see claudeCliContract.ts).`
  );
}
