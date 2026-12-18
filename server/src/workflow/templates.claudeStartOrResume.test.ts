/**
 * The claude coder templates must be START-OR-RESUME, and must decide which
 * from whether the conversation ACTUALLY EXISTS.
 *
 * They used to decide from a marker file (`~/.claude-sessions/<taskId>`) that
 * the kickoff `touch`ed BEFORE launching claude. The marker outlives everything:
 * a claude that exits before its first model turn writes no transcript, the CLI
 * prunes transcripts on its own schedule, and a conversation started before the
 * pinned-id scheme lives under an id the CLI minted. In all three cases the
 * marker said "resume" and the CLI answered
 *
 *   No conversation found with session ID: <id>            (exit 1)
 *
 * so the Run button relaunched nothing, for good — the marker never goes away.
 * `{{$coder.sessionId}}` is the engine's answer to the real question (see
 * services/claudeSessions/claudeConversationStore.ts): the id when it is
 * resumable, '' when it is not.
 *
 * Every assertion below runs the resolved source through REAL bash with a shell
 * function shadowing `claude`, so what is checked is the argv the CLI would
 * have received — not a substring of a template.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildClaudeKickoffCommand, CLAUDE_LIVE_CODER_COMMAND, LIVE_CHAT_INSTRUCTIONS, WORKTREE_AWARE_FINISH_INSTRUCTIONS } from './templates.js';
import { resolveShellCommand } from './templating.js';
import { jobClaudeSessionId } from '../services/claudeSessions/jobSession.js';

const TASK_ID = '0e000025-0000-4000-8000-000000000000';
const SESSION_ID = jobClaudeSessionId(TASK_ID);
const TASK_DETAILS = '# Task: fix the Run button\n\nIt stopped working.\n';

/** argv the shadowed `command` receives when the resolved source runs under bash. */
function argvFor(shellSource: string, command: string): string[] {
  const script = `${command}() { for a in "$@"; do printf '%s\\0' "$a"; done; }\n${shellSource}`;
  const home = mkdtempSync(join(tmpdir(), 'runhq-startresume-'));
  const file = join(home, 'run.sh');
  writeFileSync(file, script);
  const parts = execFileSync('bash', [file], { encoding: 'utf8', env: { ...process.env, HOME: home } }).split('\0');
  parts.pop();
  return parts;
}

const ctx = (coderSessionId: string, message = 'hello coder') => ({
  $job: {
    taskId: TASK_ID,
    claudeSessionId: SESSION_ID,
    allTaskDetails: TASK_DETAILS,
    liveChatInstructions: LIVE_CHAT_INSTRUCTIONS.team,
  },
  $coder: { sessionId: coderSessionId },
  $trigger: { message },
});

const KICKOFF = buildClaudeKickoffCommand('{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS);

describe('claude kickoff template — start or resume', () => {
  it('no longer branches on a marker file', () => {
    expect(KICKOFF).not.toContain('.claude-sessions');
    expect(KICKOFF).not.toContain('touch');
  });

  it('starts the session, with the task details, when there is no conversation to resume', () => {
    const argv = argvFor(resolveShellCommand(KICKOFF, ctx('')), 'claude');
    expect(argv[0]).toBe('--session-id');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv[2]).toBe(TASK_DETAILS + WORKTREE_AWARE_FINISH_INSTRUCTIONS.replace('{{$job.liveChatInstructions}}', LIVE_CHAT_INSTRUCTIONS.team));
    expect(argv).toContain('--dangerously-skip-permissions');
    expect(argv).not.toContain('--resume');
  });

  it('resumes the conversation the engine found, without re-sending the ticket', () => {
    const argv = argvFor(resolveShellCommand(KICKOFF, ctx(SESSION_ID)), 'claude');
    expect(argv[0]).toBe('--resume');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv).not.toContain('--session-id');
    expect(argv.join('\n')).not.toContain(TASK_DETAILS);
  });

  it('still no-ops when a coder for this task is already running', () => {
    expect(KICKOFF).toContain('pgrep -f "claude .*task:{{$job.taskId}}"');
  });

  it('parses as shell in both branches', () => {
    for (const sid of ['', SESSION_ID]) {
      const file = join(mkdtempSync(join(tmpdir(), 'runhq-parse-')), 'run.sh');
      writeFileSync(file, resolveShellCommand(KICKOFF, ctx(sid)));
      expect(() => execFileSync('bash', ['-n', file])).not.toThrow();
    }
  });
});

describe('claude live-coder template — start or resume', () => {
  it('resumes with the message when the conversation exists', () => {
    const argv = argvFor(resolveShellCommand(CLAUDE_LIVE_CODER_COMMAND, ctx(SESSION_ID, 'ping')), 'claude');
    expect(argv[0]).toBe('--resume');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv[2]).toBe('ping');
  });

  it('starts a session on the message instead of dying when there is nothing to resume', () => {
    const argv = argvFor(resolveShellCommand(CLAUDE_LIVE_CODER_COMMAND, ctx('', 'ping')), 'claude');
    expect(argv[0]).toBe('--session-id');
    expect(argv[1]).toBe(SESSION_ID);
    expect(argv[2]).toBe('ping');
    expect(argv).not.toContain('--resume');
  });

  it('keeps the task name on both branches — the pgrep liveness guard matches it', () => {
    for (const sid of ['', SESSION_ID]) {
      const argv = argvFor(resolveShellCommand(CLAUDE_LIVE_CODER_COMMAND, ctx(sid)), 'claude');
      expect(argv).toContain(`task:${TASK_ID}`);
    }
  });
});
