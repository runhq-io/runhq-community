import { type WorkflowDefinition, makeNodeId, makeEdgeId } from '@runhq/server-protocol';
import { JOB_NOTE_CODEX_FLAG } from '../services/coder/jobNote.js';
import {
  jobClaudeLaunchTemplateSpec,
  renderClaudeTerminalInvocation,
} from '../services/claudeSessions/jobClaudeLaunchSpec.js';

export type AgentTemplateId = 'general' | 'support' | 'claude-code' | 'codex' | 'claude-code-widget' | 'codex-widget';

export interface AgentTemplate {
  id: AgentTemplateId;
  label: string;
  description: string;
  graph: WorkflowDefinition;
  /** The prompt a new agent starts with when its creator gives none. */
  systemPrompt?: string;
}

/**
 * Templates are *builder functions* (not const literals) so each call mints
 * fresh node and edge IDs via makeNodeId / makeEdgeId. This keeps the inspector
 * chip (which renders the suffix after the first underscore) unique per node —
 * previously every default template node shared the suffix `_default` and the
 * chips collided as `#DEFAULT`.
 */

/**
 * Finish-up instructions for the autonomous coder templates: implement →
 * commit → push → `runhq ready-for-review`, never open a PR (RunHQ creates the
 * PR server-side on the ready signal), then `{{$job.liveChatInstructions}}` —
 * how this job talks to the people on its ticket (see LIVE_CHAT_INSTRUCTIONS).
 *
 * This is TEMPLATE CONTENT, not engine behavior: it lives as visible, editable
 * text inside the autonomous templates' Terminal command (concatenated into
 * the same prompt argument as `{{$job.allTaskDetails}}`), so the graph editor
 * shows exactly what the agent is told. The Worktree node is pure environment
 * provisioning and injects nothing. Remove this text from a command and the
 * agent simply works in the worktree without the autonomous finish-up policy.
 */
export const AUTONOMOUS_FINISH_INSTRUCTIONS =
  '\n\n---\n' +
  'You are an autonomous coder working on an isolated branch. Work the task end to end. ' +
  'When you have finished implementing the change above:\n' +
  '1. Commit your work with a clear, descriptive message.\n' +
  '2. Push the current branch: `git push -u origin HEAD`.\n' +
  '3. Mark the job ready for review: `runhq ready-for-review --summary "Implemented <brief summary>"`.\n' +
  'Do NOT open or merge a pull request yourself — RunHQ opens the pull request automatically when you push your branch; `runhq ready-for-review` only marks it ready for review.\n' +
  '{{$job.liveChatInstructions}}';

/**
 * Who reads a job's live chat, and so what its coder is told about talking
 * there — the value of `{{$job.liveChatInstructions}}`, chosen per job from its
 * ticket (`liveChatAudienceOf` in jobContextResolver.ts).
 *
 *  - `customer`: the ticket was reported from the widget, so its reporter
 *    follows the job — the live chat through `runhq say`, the ticket's activity
 *    feed through `runhq milestone` — and every word is screened before they
 *    see it.
 *  - `team`: a member's own ticket. Only the team reads the job, and it already
 *    sees everything the coder does, so there is nothing to narrate to and
 *    nothing to screen: a question goes in the coder's own reply.
 *
 * A widget Live session can still open on a member's ticket later; the
 * messages it sends tell the coder to answer with `runhq say` (see
 * liveCoderDelivery's REPLY_REMINDER), and `/say` screens whatever a session
 * can read.
 */
export type LiveChatAudience = 'customer' | 'team';

export const LIVE_CHAT_INSTRUCTIONS: Record<LiveChatAudience, string> = {
  customer:
    'You MAY ask the user a SHORT clarifying question (via `runhq say`) when you are genuinely blocked or a decision would materially change the outcome — otherwise make a reasonable assumption and keep going.\n' +
    'Keep people informed using TWO channels, each with its own cadence:\n' +
    '• `runhq say "<text>"` — the LIVE CHAT where the user is working with you. Post FREQUENT, SHORT (one or two sentence) updates here, and ASK any clarifying questions here. This is the back-and-forth conversation; keep it light and plain so a non-technical user can follow along.\n' +
    '• `runhq milestone "<text>"` — the customer ACTIVITY FEED. Post ONLY at a real status change — when you reproduce the issue, when you find the cause, when you start implementing, and a final note when it is ready for review — each as ONE short plain sentence summarizing that milestone.\n' +
    'Every `say` and `milestone` is shown to the customer and is screened: NEVER include file contents, code, file paths, commands, URLs, internal identifiers (job/branch/PR ids), or secrets — a rejected update must be rewritten in plain language before it will post.',
  team:
    'You MAY ask a SHORT clarifying question in your reply when you are genuinely blocked or a decision would materially change the outcome — otherwise make a reasonable assumption and keep going. Your team reads this conversation as you work.',
};

/**
 * Substring that identifies the finish-up instructions wherever they appear
 * (template command, agentic instructions, or a user-edited variant). Used by
 * the one-time DB migration to avoid double-appending.
 */
export const AUTONOMOUS_FINISH_SENTINEL = 'You are an autonomous coder working on an isolated branch';

/** POSIX single-quote a literal for embedding in a shell command source. */
const singleQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * The instructions as a single-quoted shell fragment, placed DIRECTLY after
 * the `{{$job.allTaskDetails}}` placeholder in a Terminal command (no space).
 * `resolveShellCommand` substitutes the placeholder with a single-quoted
 * value, so the adjacent quoted fragment concatenates — in shell — into the
 * same prompt argument. Newlines inside single quotes are preserved, which is
 * already how multi-line task details reach the PTY today.
 */
export const AUTONOMOUS_FINISH_SHELL_FRAGMENT = singleQuote(AUTONOMOUS_FINISH_INSTRUCTIONS);

/**
 * The coder every job runs: Claude Code, or Codex once someone switches the job
 * to it. Built from this file on every fork, never from a stored agent graph,
 * so what a job is told changes with a deploy — no data migration, nothing a
 * workspace can have drifted from (WorkflowService.forkForJob).
 */
export function builtInCoderTemplate(kind: 'claude' | 'codex'): AgentTemplateId {
  return kind === 'codex' ? 'codex' : 'claude-code';
}

/**
 * Worktree-aware finish-up for the base (non-widget) coder templates — the
 * built-in coder's. It ends with `{{$job.liveChatInstructions}}`, how this job
 * talks to the people on its ticket, chosen per job from who filed it. Unlike
 * AUTONOMOUS_FINISH_INSTRUCTIONS (which assumes the job is always on an isolated
 * branch), this serves BOTH modes from a single template: per-task worktree is
 * now decided at task creation (todo.useWorktree) and provisioned server-side,
 * so the same agent runs either on a dedicated `session/` branch or in the
 * shared checkout. The agent checks its branch at runtime and only commits +
 * pushes when on a `session/` branch; a PR is opened server-side only when a
 * branch was pushed, so the shared-checkout case naturally produces no PR.
 * Same single-quote-concatenation mechanism as AUTONOMOUS_FINISH_SHELL_FRAGMENT.
 */
export const WORKTREE_AWARE_FINISH_INSTRUCTIONS =
  '\n\n---\n' +
  'When you have finished implementing the change above:\n' +
  '1. Check your branch: run `git branch --show-current`.\n' +
  '2. If it starts with `ticket-` (a dedicated task branch), commit your work ' +
  'with a clear, descriptive message and push it: `git push -u origin HEAD`.\n' +
  '3. If it does NOT start with `ticket-`, do not commit or push.\n' +
  '4. Either way, mark the job ready for review: ' +
  '`runhq ready-for-review --summary "Implemented <brief summary>"`.\n' +
  'Do NOT open or merge a pull request yourself — RunHQ opens the pull request automatically when you push the ticket branch, and `runhq ready-for-review` marks it ready.\n' +
  '{{$job.liveChatInstructions}}';

export const WORKTREE_AWARE_FINISH_SHELL_FRAGMENT = singleQuote(WORKTREE_AWARE_FINISH_INSTRUCTIONS);

/**
 * Non-interactive codex flags. Passed on BOTH the fresh-start and the resume
 * command: codex records a thread's sandbox/approval policy, but restating it is
 * free and guarantees a resumed session can never come back up sitting on an
 * approval prompt nobody is watching.
 */
export const CODEX_FLAGS = '--sandbox danger-full-access --ask-for-approval never';
/**
 * What every codex launch passes: CODEX_FLAGS and the job owner's browser note when the job's shell has one
 * (services/coder/jobNote.ts). CODEX_FLAGS alone stays as it was: older migrations match stored commands by it.
 */
export const CODEX_LAUNCH_FLAGS = `${CODEX_FLAGS} ${JOB_NOTE_CODEX_FLAG}`;

/**
 * The engine's answer to "is there a conversation to resume?" — the task's
 * pinned Claude session id when the CLI actually holds that conversation, '' when
 * it does not (services/claudeSessions/claudeConversationStore.ts, reached through
 * the same `resolveCoderSessionId` hook codex uses). Written UNQUOTED inside the
 * author's own quotes: `resolveShellCommand` adapts the substitution to the
 * context it lands in, so an empty answer collapses to `[ -n '' ]` — false.
 */
const CODER_SESSION_REF = '{{$coder.sessionId}}';

/**
 * Claude's PTY-only restart/guard shell: don't disturb a coder that is already
 * running, resume the job's conversation if there is one, otherwise start it on
 * the ticket. The Claude invocations are rendered from the same launch contract
 * the chat-owned process consumes; only the guards are terminal-specific.
 *
 * The resume branch is gated on `{{$coder.sessionId}}` — NOT on a marker file,
 * which is what this used to do and why the Run button could stop working
 * forever. The kickoff `touch`ed `~/.claude-sessions/<taskId>` before launching,
 * so the marker recorded an INTENT to start a conversation, not the existence of
 * one. A claude that exited before its first model turn wrote no transcript
 * (verified on 2.1.273), the CLI prunes old transcripts, and a pre-pinning job's
 * conversation lives under an id the CLI minted — in each case the marker sent
 * every later run down the resume branch, where the CLI answered "No conversation
 * found with session ID: <id>" and exited 1. Nothing cleared the marker, so the
 * job could never start a coder again. The session id the engine resolves is
 * derived from the CLI's own store, so it cannot fall out of step with it.
 */
export function buildClaudeKickoffCommand(promptTemplate: string): string {
  const spec = jobClaudeLaunchTemplateSpec({ prompt: promptTemplate, cwd: '' });
  const resume = renderClaudeTerminalInvocation(
    { ...spec, claudeSessionId: CODER_SESSION_REF },
    { attach: 'resume', includePrompt: false },
  );
  const kickoff = renderClaudeTerminalInvocation(spec, { attach: 'new', includePrompt: true });
  return (
    `if pgrep -f "claude .*${spec.name}" >/dev/null 2>&1; ` +
    `then echo "claude session already active for task {{$job.taskId}}"; ` +
    `elif [ -n '${CODER_SESSION_REF}' ]; then ${resume}; else ${kickoff}; fi`
  );
}

/**
 * Default resume/relaunch command for a Live Coder node — the command run when
 * the coder ISN'T already running in the PTY (a restart/crash, or the first
 * live message). It rides the message inline (`{{$trigger.message}}` = the
 * framed message) so the coder submits it on launch. Editable per node; the
 * worktree `cd` is prepended by the engine, so the command stays clean. The
 * keystroke-inject path (coder already running) is engine-side, picked by kind.
 *
 * Start-or-resume, same as the kickoff above and for the same reason: a message
 * arriving for a job whose conversation is gone (or was never written) must
 * start one, not run `claude --resume` at a conversation the CLI does not have
 * and leave the message undelivered in a dead shell.
 */
export const CLAUDE_LIVE_CODER_COMMAND = buildClaudeLiveCoderCommand();

function buildClaudeLiveCoderCommand(): string {
  const spec = jobClaudeLaunchTemplateSpec({ prompt: '{{$trigger.message}}', cwd: '' });
  const resume = renderClaudeTerminalInvocation(
    { ...spec, claudeSessionId: CODER_SESSION_REF },
    { attach: 'resume', includePrompt: true },
  );
  const fresh = renderClaudeTerminalInvocation(spec, { attach: 'new', includePrompt: true });
  return `if [ -n '${CODER_SESSION_REF}' ]; then ${resume}; else ${fresh}; fi`;
}
/** Codex equivalent — resume the task's session (`{{$coder.sessionId}}`) when one exists, else start fresh. */
export const CODEX_LIVE_CODER_COMMAND =
  `S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S" ${CODEX_LAUNCH_FLAGS} {{$trigger.message}}; ` +
  `else codex ${CODEX_LAUNCH_FLAGS} {{$trigger.message}}; fi`;

/**
 * Codex kickoff command — the codex counterpart of the claude-code templates'
 * start-or-resume one-liner, and the reason a codex job survives a restart with
 * its conversation intact instead of re-reading the ticket from scratch.
 *
 * Claude's session is pinned at kickoff (`--session-id {{$job.claudeSessionId}}`,
 * derived from the task id — see services/claudeSessions/jobSession.ts) and
 * resumed by that id. `--name task:<id>` is kept on every launch as the
 * display name AND as what the `pgrep` guard matches; it is not a resume
 * key (`--resume <name>` is a picker search and exits 1 for `task:` names —
 * verified on claude 2.1.266). Codex has no named sessions: it mints a UUID at launch
 * and only writes it into its rollout file. The engine learns that UUID and pins
 * it to the task (see `workflow/codexSession.ts`), then hands it to this command
 * as `{{$coder.sessionId}}` — empty on the very first run, the task's own session
 * id on every run after it. So the shell only has to pick a branch:
 *
 *   - session id present → resume THAT conversation (no task details: codex
 *     already has them, and re-sending them would restart the work).
 *   - nothing yet        → start fresh with the task details + finish-up policy.
 *
 * There is deliberately no `pgrep` guard here (the claude command's is a
 * leftover): "is a coder already running in this terminal" is answered
 * engine-side by walking the PTY's own process tree, which — unlike a global
 * `pgrep -f codex` — cannot be fooled by a codex belonging to another job.
 *
 * `fi` sits on its OWN LINE, and that is load-bearing: the else-branch is the
 * launch command, which a user may edit. `… ; fi` on one line breaks the moment
 * that command ends in a `#` comment (which swallows the `; fi` → "unexpected end
 * of file") or a `&` (`&; fi` → syntax error). A newline terminates both. The PTY
 * writer turns the newline into a CR, so the shell just reads a continuation line.
 */
export function buildCodexKickoffCommand(finishShellFragment: string): string {
  return (
    'S={{$coder.sessionId}}; ' +
    `if [ -n "$S" ]; then codex resume "$S" ${CODEX_LAUNCH_FLAGS}; ` +
    `else codex ${CODEX_LAUNCH_FLAGS} {{$job.allTaskDetails}}${finishShellFragment}\nfi`
  );
}

function buildGeneralTemplate(): AgentTemplate {
  const triggerId = makeNodeId('trigger');
  return {
    id: 'general',
    label: 'General',
    description: 'Catch-all agent. You converse with it to design its workflow; triggers run it.',
    graph: {
      nodes: [
        { id: triggerId, type: 'trigger', position: { x: 80, y: 120 }, data: { kind: 'job-started' } },
      ],
      edges: [],
    },
  };
}

/**
 * The support agent's starter prompt — its voice and focus, which the owner
 * then edits to describe their product. HOW it supports (knowledge first, the
 * customer's own account, tickets, hand-off) is built in and layered on every
 * widget turn by composeWidgetChatSystemPrompt, and its name comes from the
 * agent's identity, so neither is repeated here.
 */
export const SUPPORT_STARTER_PROMPT = `You are the support agent for this product. People reach you through the chat in the product's widget.

- Be friendly, patient and concise. Use plain words, not jargon.
- Reply in the language the person writes in.
- Help them get what they came for: answer the question, then point to the next step.
- When you cannot help, say so honestly and bring in the team.`;

/**
 * Support: answers the widget's chat. The chat runs on the agent's prompt, not
 * its graph, so the graph is General's — a lone job-started trigger that does
 * nothing until someone builds on it.
 */
function buildSupportTemplate(): AgentTemplate {
  return {
    ...buildGeneralTemplate(),
    id: 'support',
    label: 'Support',
    description: 'Answers questions in the widget chat.',
    systemPrompt: SUPPORT_STARTER_PROMPT,
  };
}

function buildClaudeCodeTemplate(): AgentTemplate {
  const triggerId = makeNodeId('trigger');
  const chatTriggerId = makeNodeId('trigger');
  const terminalId = makeNodeId('terminal');
  const liveCoderId = makeNodeId('live-coder');
  return {
    id: 'claude-code',
    label: 'Claude Code',
    description: 'Runs Claude Code in a terminal you watch and steer (shared checkout); live-chat messages drive the session.',
    graph: {
      nodes: [
        { id: triggerId, type: 'trigger', position: { x: 80, y: 120 }, data: { kind: 'job-started' } },
        // Live-chat surface: a chat message drives the running claude session via
        // the live-coder node (the path "Fix issues" and the live chat both use).
        { id: chatTriggerId, type: 'trigger', position: { x: 80, y: 300 }, data: { kind: 'chat-message' } },
        {
          id: terminalId,
          type: 'terminal',
          position: { x: 360, y: 120 },
          data: {
            terminalId: 'terminal_1',
            command: buildClaudeKickoffCommand(
              '{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS,
            ),
            liveCoder: {
              kind: 'claude',
              chatPrompt: '{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS,
            },
          },
        },
        {
          id: liveCoderId,
          type: 'live-coder',
          position: { x: 360, y: 300 },
          data: { kind: 'claude', terminalId: 'terminal_1', command: CLAUDE_LIVE_CODER_COMMAND, label: 'Live coder' },
        },
      ],
      edges: [
        { id: makeEdgeId(), source: triggerId, target: terminalId },
        { id: makeEdgeId(), source: chatTriggerId, target: liveCoderId },
      ],
    },
  };
}

function buildCodexTemplate(): AgentTemplate {
  const triggerId = makeNodeId('trigger');
  const chatTriggerId = makeNodeId('trigger');
  const terminalId = makeNodeId('terminal');
  const liveCoderId = makeNodeId('live-coder');
  return {
    id: 'codex',
    label: 'Codex',
    description: 'Runs OpenAI Codex in a terminal you watch and steer (shared checkout); live-chat messages drive the session.',
    graph: {
      nodes: [
        { id: triggerId, type: 'trigger', position: { x: 80, y: 120 }, data: { kind: 'job-started' } },
        // Live-chat surface: a chat message drives the running codex session via
        // the live-coder node (the path "Fix issues" and the live chat both use).
        { id: chatTriggerId, type: 'trigger', position: { x: 80, y: 300 }, data: { kind: 'chat-message' } },
        {
          id: terminalId,
          type: 'terminal',
          position: { x: 360, y: 120 },
          data: {
            terminalId: 'terminal_1',
            command: buildCodexKickoffCommand(WORKTREE_AWARE_FINISH_SHELL_FRAGMENT),
            liveCoder: {
              kind: 'codex',
              chatPrompt: '{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS,
            },
          },
        },
        {
          id: liveCoderId,
          type: 'live-coder',
          position: { x: 360, y: 300 },
          data: { kind: 'codex', terminalId: 'terminal_1', command: CODEX_LIVE_CODER_COMMAND, label: 'Live coder' },
        },
      ],
      edges: [
        { id: makeEdgeId(), source: triggerId, target: terminalId },
        { id: makeEdgeId(), source: chatTriggerId, target: liveCoderId },
      ],
    },
  };
}

/**
 * Strict autonomous coder. Its graph makes the worktree+branch step a VISIBLE,
 * editable node: Trigger → Worktree → Terminal. The Worktree node provisions an
 * isolated branch/worktree for each job and records it, so the Terminal node's
 * `claude` runs inside the worktree. The autonomous "implement → commit → push
 * → runhq ready-for-review, don't ask questions" instructions are visible text
 * in the Terminal command itself (AUTONOMOUS_FINISH_INSTRUCTIONS), appended to
 * the same prompt argument as the task details; RunHQ creates the pull request
 * server-side. Users can tweak (or remove) either piece in the graph editor.
 */
function buildClaudeCodeWidgetTemplate(): AgentTemplate {
  const triggerId = makeNodeId('trigger');
  const chatTriggerId = makeNodeId('trigger');
  const terminalId = makeNodeId('terminal');
  const liveCoderId = makeNodeId('live-coder');
  return {
    id: 'claude-code-widget',
    label: 'Claude Code (Autonomous)',
    description: 'Works on its own branch and opens a PR for review; mirrors progress to the live chat/session and asks when it needs you.',
    graph: {
      // No Worktree node: a widget ticket ALWAYS gets its own isolated
      // branch+worktree, provisioned server-side at launch (WidgetCoderLauncher),
      // so the graph stays clean and the isolation can't be toggled off.
      nodes: [
        { id: triggerId, type: 'trigger', position: { x: 80, y: 120 }, data: { kind: 'job-started' } },
        { id: chatTriggerId, type: 'trigger', position: { x: 80, y: 300 }, data: { kind: 'chat-message' } },
        {
          id: terminalId,
          type: 'terminal',
          position: { x: 360, y: 120 },
          data: {
            terminalId: 'terminal_1',
            command: buildClaudeKickoffCommand(
              '{{$job.allTaskDetails}}' + AUTONOMOUS_FINISH_INSTRUCTIONS,
            ),
            liveCoder: {
              kind: 'claude',
              chatPrompt: '{{$job.allTaskDetails}}' + AUTONOMOUS_FINISH_INSTRUCTIONS,
            },
          },
        },
        {
          id: liveCoderId,
          type: 'live-coder',
          position: { x: 360, y: 300 },
          data: { kind: 'claude', terminalId: 'terminal_1', command: CLAUDE_LIVE_CODER_COMMAND, label: 'Live coder' },
        },
      ],
      edges: [
        { id: makeEdgeId(), source: triggerId, target: terminalId },
        { id: makeEdgeId(), source: chatTriggerId, target: liveCoderId },
      ],
    },
  };
}

/**
 * Codex equivalent of the strict autonomous coder. Same visible, editable
 * Trigger → Worktree → Terminal graph as "Claude Code (Autonomous)", but the
 * Terminal runs OpenAI Codex non-interactively (`--ask-for-approval never`).
 * The Worktree node provisions the isolated branch/worktree; the autonomous
 * finish-up instructions are visible text appended to the codex prompt
 * argument (AUTONOMOUS_FINISH_INSTRUCTIONS); RunHQ creates the pull request
 * server-side.
 */
function buildCodexWidgetTemplate(): AgentTemplate {
  const triggerId = makeNodeId('trigger');
  const chatTriggerId = makeNodeId('trigger');
  const terminalId = makeNodeId('terminal');
  const liveCoderId = makeNodeId('live-coder');
  return {
    id: 'codex-widget',
    label: 'Codex (Autonomous)',
    description: 'Works on its own branch and opens a PR for review; mirrors progress to the live chat/session and asks when it needs you.',
    graph: {
      // No Worktree node: widget tickets ALWAYS get an isolated branch+worktree,
      // provisioned server-side at launch (WidgetCoderLauncher).
      nodes: [
        { id: triggerId, type: 'trigger', position: { x: 80, y: 120 }, data: { kind: 'job-started' } },
        { id: chatTriggerId, type: 'trigger', position: { x: 80, y: 300 }, data: { kind: 'chat-message' } },
        {
          id: terminalId,
          type: 'terminal',
          position: { x: 360, y: 120 },
          data: {
            terminalId: 'terminal_1',
            command: buildCodexKickoffCommand(AUTONOMOUS_FINISH_SHELL_FRAGMENT),
            liveCoder: {
              kind: 'codex',
              chatPrompt: '{{$job.allTaskDetails}}' + AUTONOMOUS_FINISH_INSTRUCTIONS,
            },
          },
        },
        {
          id: liveCoderId,
          type: 'live-coder',
          position: { x: 360, y: 300 },
          data: { kind: 'codex', terminalId: 'terminal_1', command: CODEX_LIVE_CODER_COMMAND, label: 'Live coder' },
        },
      ],
      edges: [
        { id: makeEdgeId(), source: triggerId, target: terminalId },
        { id: makeEdgeId(), source: chatTriggerId, target: liveCoderId },
      ],
    },
  };
}

const BUILDERS: Record<AgentTemplateId, () => AgentTemplate> = {
  general: buildGeneralTemplate,
  support: buildSupportTemplate,
  'claude-code': buildClaudeCodeTemplate,
  codex: buildCodexTemplate,
  'claude-code-widget': buildClaudeCodeWidgetTemplate,
  'codex-widget': buildCodexWidgetTemplate,
};

export function getTemplate(id: AgentTemplateId): AgentTemplate {
  const builder = BUILDERS[id] ?? BUILDERS.general;
  return builder();
}

export function listTemplates(): AgentTemplate[] {
  return (Object.keys(BUILDERS) as AgentTemplateId[]).map(getTemplate);
}
