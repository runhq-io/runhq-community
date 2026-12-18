/**
 * Regression suite for the "the ticket description never reaches Claude Code"
 * bug.
 *
 * The agent's Terminal node command wrapped the prompt placeholder in the
 * author's own single quotes:
 *
 *     … else touch "$M"; claude '{{$job.allTaskDetails}}' --name task:… ; fi
 *
 * `resolveShellCommand` substituted `shellEscape(value)` — which adds ITS OWN
 * single quotes — with no regard for the quoting context the placeholder sat
 * in. The two openers collapsed into an empty string (`claude ''# Task: …`),
 * the quoted run closed immediately, the rest of the multi-line task body was
 * parsed as bare words, and the first newline terminated the command. Claude
 * Code was launched as `claude '#' Task: review app …` and took argv[1] — a
 * literal `#` — as the entire prompt.
 *
 * These tests drive REAL bash and dump the resulting argv rather than asserting
 * on the resolved string alone: the defect only becomes visible once the shell
 * word-splits, so anything less can't prove it is fixed.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveShellCommand, resolveShellCommandWithEnvSecrets } from './templating.js';
import { getTemplate, LIVE_CHAT_INSTRUCTIONS, WORKTREE_AWARE_FINISH_INSTRUCTIONS } from './templates.js';

/**
 * Run a resolved shell source through real bash and return the argv the named
 * command would have received. A shell function shadows the real binary, so
 * the coder itself is never executed.
 *
 * Two details that the coder templates make load-bearing:
 *  - The script runs from a FILE, not `bash -c`. The templates contain
 *    `pgrep -f "claude .*task:<id>"`, and under `bash -c` that pattern sits in
 *    bash's OWN command line, so pgrep matches itself and the guard
 *    short-circuits before ever reaching the launch.
 *  - HOME is redirected into a temp dir that is FRESH PER CALL. The templates
 *    `touch` a marker at `~/.claude-sessions/<taskId>` and branch on it, so a
 *    shared HOME would litter the machine and send every call after the first
 *    (they share a task id) down the `--resume` path instead of the launch path.
 */
function argvFor(shellSource: string, command: string): string[] {
  const script = `${command}() { for a in "$@"; do printf '%s\\0' "$a"; done; }\n${shellSource}`;
  const home = mkdtempSync(join(tmpdir(), 'runhq-quotectx-'));
  const file = join(home, 'run.sh');
  writeFileSync(file, script);
  const parts = execFileSync('bash', [file], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  }).split('\0');
  parts.pop(); // trailing empty after the last NUL
  return parts;
}

/** A task body of the shape that broke the quoting. */
const ALL_TASK_DETAILS = [
  '# Task: review app refactor redundancies bloat',
  '',
  '**Task ID:** 0e000025-0000-4000-8000-000000000000',
  '',
  '**Reported by:** Admin',
  '',
  '## Description',
  'review the entire app and list all the mistakes, redundancies, bloat, things that need to be refactored',
].join('\n');

const JOB_CTX = {
  $job: {
    claudeSessionId: 'aaaaaaaa-1111-5222-8333-444444444444',
    taskId: '0e000025-0000-4000-8000-000000000000',
    taskTitle: 'review app refactor redundancies bloat',
    allTaskDetails: ALL_TASK_DETAILS,
    // A widget ticket's policy: it carries double quotes and backticks, and must
    // still land inside the same single prompt argument.
    liveChatInstructions: LIVE_CHAT_INSTRUCTIONS.customer,
  },
  // No conversation to resume — the kickoff's start branch, which is the one
  // carrying the prompt these cases are about. (Supplied by the engine for every
  // terminal node; '' means "nothing to resume".)
  $coder: { sessionId: '' },
};

describe('resolveShellCommand — placeholder inside author-written quotes', () => {
  it('keeps a single-quoted prompt placeholder as ONE argv element (regression)', () => {
    // A command of the shape a stored agent graph carried.
    const command =
      'mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; ' +
      'if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; then ' +
      'echo "claude session already active for task {{$job.taskId}}"; ' +
      'elif [ -f "$M" ]; then claude --resume task:{{$job.taskId}} --dangerously-skip-permissions; ' +
      "else touch \"$M\"; claude '{{$job.allTaskDetails}}' --name task:{{$job.taskId}} " +
      '--dangerously-skip-permissions; fi';

    const resolved = resolveShellCommand(command, JOB_CTX);

    // The bug's fingerprint: the author's quote and the escaper's quote
    // colliding into an empty string right before the prompt body.
    expect(resolved).not.toContain("claude ''#");

    const argv = argvFor(resolved, 'claude');
    expect(argv[0]).toBe(ALL_TASK_DETAILS);
    expect(argv.slice(1)).toEqual([
      '--name',
      'task:0e000025-0000-4000-8000-000000000000',
      '--dangerously-skip-permissions',
    ]);
  });

  it('keeps a double-quoted placeholder as one argv element without literal quotes', () => {
    const resolved = resolveShellCommand('claude "{{$job.allTaskDetails}}" --name x', JOB_CTX);
    expect(argvFor(resolved, 'claude')).toEqual([ALL_TASK_DETAILS, '--name', 'x']);
  });

  it('preserves a value containing single quotes inside a single-quoted run', () => {
    const ctx = { $job: { taskTitle: "it's a 'quoted' title" } };
    const resolved = resolveShellCommand("echo '{{$job.taskTitle}}'", ctx);
    expect(argvFor(resolved, 'echo')).toEqual(["it's a 'quoted' title"]);
  });

  it('preserves shell metacharacters inside a double-quoted run', () => {
    const ctx = { $job: { taskTitle: 'a "b" $HOME `id` \\ c' } };
    const resolved = resolveShellCommand('echo "{{$job.taskTitle}}"', ctx);
    expect(argvFor(resolved, 'echo')).toEqual(['a "b" $HOME `id` \\ c']);
  });

  it('still escapes a bare placeholder into a single argv element (unchanged behaviour)', () => {
    const resolved = resolveShellCommand('claude {{$job.allTaskDetails}} --name x', JOB_CTX);
    expect(argvFor(resolved, 'claude')).toEqual([ALL_TASK_DETAILS, '--name', 'x']);
  });

  it('does not let a quoted value break out of its run', () => {
    // A value that tries to close the author's quote and inject a command.
    const ctx = { $job: { taskTitle: "'; touch /tmp/pwned-runhq; echo '" } };
    const resolved = resolveShellCommand("echo '{{$job.taskTitle}}'", ctx);
    expect(argvFor(resolved, 'echo')).toEqual(["'; touch /tmp/pwned-runhq; echo '"]);
  });

  it('writes a value literally inside an unquoted heredoc body', () => {
    const ctx = { $job: { taskTitle: 'plain value' } };
    const resolved = resolveShellCommand('cat <<EOF\nTITLE={{$job.taskTitle}}\nEOF', ctx);
    const out = execFileSync('bash', ['-c', resolved], { encoding: 'utf8' });
    expect(out).toBe('TITLE=plain value\n');
  });

  it('does not expand a value that looks like a shell expansion inside a heredoc', () => {
    const ctx = { $job: { taskTitle: '$HOME and `id`' } };
    const resolved = resolveShellCommand('cat <<EOF\nTITLE={{$job.taskTitle}}\nEOF', ctx);
    const out = execFileSync('bash', ['-c', resolved], { encoding: 'utf8' });
    expect(out).toBe('TITLE=$HOME and `id`\n');
  });

  it('writes a value verbatim inside a quoted heredoc body', () => {
    const ctx = { $job: { taskTitle: "$HOME 'q' \"d\"" } };
    const resolved = resolveShellCommand("cat <<'EOF'\nTITLE={{$job.taskTitle}}\nEOF", ctx);
    const out = execFileSync('bash', ['-c', resolved], { encoding: 'utf8' });
    expect(out).toBe('TITLE=$HOME \'q\' "d"\n');
  });
});

/**
 * End-to-end proof for the scanner mis-scans: a hostile value must never reach
 * the shell as code, whatever odd syntax the surrounding template uses. Each
 * case executes for real and asserts the payload's side effect never happened —
 * stdout alone cannot distinguish "printed as text" from "executed".
 */
describe('resolveShellCommand — hostile values in templates with tricky syntax', () => {
  const cases: Array<{ name: string; template: (marker: string) => string }> = [
    {
      name: 'arithmetic command containing a left shift',
      template: () => '(( n = 1 << 2 ))\necho {{$job.taskTitle}}',
    },
    {
      name: 'arithmetic expansion containing a left shift',
      template: () => 'n=$(( 1 << 2 )); echo {{$job.taskTitle}}',
    },
    {
      name: 'unterminated heredoc delimiter',
      template: () => 'echo a << NEVERCLOSED\necho {{$job.taskTitle}}',
    },
    {
      name: 'backtick run containing escaped backticks',
      template: () => 'echo "`echo \\`printf x\\`; printf \'%s\' \'{{$job.taskTitle}}\'`"',
    },
  ];

  for (const { name, template } of cases) {
    it(`does not execute an injected payload: ${name}`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'runhq-inject-'));
      const marker = join(dir, 'pwned');
      const hostile = `'; touch ${marker}; :'`;

      const resolved = resolveShellCommand(template(marker), { $job: { taskTitle: hostile } });
      const file = join(dir, 'run.sh');
      writeFileSync(file, resolved);
      // The command itself may legitimately fail (or warn: the unterminated
      // heredoc case does); only the side effect matters. 'pipe' keeps bash's
      // stderr out of the run's output.
      try {
        execFileSync('bash', [file], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, HOME: dir } });
      } catch {
        /* non-zero exit is fine */
      }
      expect(existsSync(marker)).toBe(false);
    });
  }
});

describe('resolveShellCommandWithEnvSecrets — non-secret values are quote-aware too', () => {
  it('handles a single-quoted job placeholder alongside an env-backed secret', () => {
    const resolved = resolveShellCommandWithEnvSecrets(
      "claude '{{$job.allTaskDetails}}' --token '{{secret.T}}'",
      { ...JOB_CTX, secret: { T: 's3cr3t' } },
      new Set(['T']),
    );
    // The secret still never appears literally in the command line.
    expect(resolved).not.toContain('s3cr3t');
    const argv = argvFor(`T=s3cr3t\n${resolved}`, 'claude');
    expect(argv).toEqual([ALL_TASK_DETAILS, '--token', 's3cr3t']);
  });
});

describe('shipped claude-code template still yields one prompt argument', () => {
  it('passes the full task body plus finish-up instructions as a single argv element', () => {
    const terminal = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')!;
    const command = (terminal.data as { command: string }).command;
    const resolved = resolveShellCommand(command, JOB_CTX);

    const argv = argvFor(resolved, 'claude');
    // The kickoff pins the job's session id (documented `--session-id`), then
    // the prompt as ONE argument.
    expect(argv.slice(0, 3)).toEqual(['--session-id', 'aaaaaaaa-1111-5222-8333-444444444444', ALL_TASK_DETAILS + WORKTREE_AWARE_FINISH_INSTRUCTIONS.replace('{{$job.liveChatInstructions}}', LIVE_CHAT_INSTRUCTIONS.customer)]);
    expect(argv).toContain('--dangerously-skip-permissions');

    // …and the resume branch, taken when the engine did find the conversation,
    // sends no prompt at all — the coder already has the ticket.
    const resumed = argvFor(
      resolveShellCommand(command, { ...JOB_CTX, $coder: { sessionId: 'aaaaaaaa-1111-5222-8333-444444444444' } }),
      'claude',
    );
    expect(resumed.slice(0, 2)).toEqual(['--resume', 'aaaaaaaa-1111-5222-8333-444444444444']);
    expect(resumed.join('\n')).not.toContain(ALL_TASK_DETAILS);
  });
});
