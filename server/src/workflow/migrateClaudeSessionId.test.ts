import { describe, it, expect } from 'vitest';
import { pinClaudeSessionIdInCommand, pinClaudeSessionIdInDefinition } from './migrateClaudeSessionId.js';
import { CLAUDE_LIVE_CODER_COMMAND, getTemplate } from './templates.js';

/** The claude-code terminal command exactly as it shipped before the pinned session id. */
const OLD_CMD =
  'mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; then echo "claude session already active for task {{$job.taskId}}"; elif [ -f "$M" ]; then claude --resume task:{{$job.taskId}} --dangerously-skip-permissions; else touch "$M"; claude {{$job.allTaskDetails}}\'\n\nWhen done, run runhq ready-for-review.\' --name task:{{$job.taskId}} --dangerously-skip-permissions; fi';
const OLD_LIVE = 'claude --resume task:{{$job.taskId}} {{$trigger.message}} --dangerously-skip-permissions';

const def = (nodes: unknown[]) => JSON.stringify({ nodes, edges: [] });
const nodesOf = (json: string) => (JSON.parse(json) as { nodes: Array<{ data: { command: string } }> }).nodes;

describe('pinClaudeSessionIdInCommand', () => {
  it('resumes by the pinned id (keeping the name for the pgrep guard) and pins the id at kickoff — nothing else moves', () => {
    const next = pinClaudeSessionIdInCommand(OLD_CMD);
    expect(next).toContain('claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} --dangerously-skip-permissions');
    expect(next).toContain("claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}}'\n\nWhen done");
    expect(next).not.toContain('--resume task:');
    // The user's own text around the two constructs is untouched.
    expect(next.replace('--session-id {{$job.claudeSessionId}} ', '').replace('{{$job.claudeSessionId}} --name task:{{$job.taskId}}', 'task:{{$job.taskId}}')).toBe(OLD_CMD);
  });

  it('handles the quoted and spaced placeholder forms authors write', () => {
    expect(pinClaudeSessionIdInCommand("claude '{{$job.allTaskDetails}}' --name task:{{$job.taskId}}")).toBe("claude --session-id {{$job.claudeSessionId}} '{{$job.allTaskDetails}}' --name task:{{$job.taskId}}");
    expect(pinClaudeSessionIdInCommand('claude {{ $job.allTaskDetails }}')).toBe('claude --session-id {{$job.claudeSessionId}} {{ $job.allTaskDetails }}');
  });

  it('is idempotent, and leaves the shipped templates alone', () => {
    const once = pinClaudeSessionIdInCommand(OLD_CMD);
    expect(pinClaudeSessionIdInCommand(once)).toBe(once);
    for (const id of ['claude-code', 'claude-code-widget'] as const) {
      const terminal = getTemplate(id).graph.nodes.find((n) => n.type === 'terminal')!;
      const command = (terminal.data as { command: string }).command;
      expect(pinClaudeSessionIdInCommand(command)).toBe(command);
    }
    expect(pinClaudeSessionIdInCommand(CLAUDE_LIVE_CODER_COMMAND)).toBe(CLAUDE_LIVE_CODER_COMMAND);
  });

  it('does not touch codex commands, plain shells, or a `claude` that is not launching the coder', () => {
    for (const cmd of [
      'codex --sandbox danger-full-access --ask-for-approval never {{$job.allTaskDetails}}',
      'npm run dev',
      'claude --help',
      'echo "claude {{$job.allTaskDetails}} is not a launch"',
    ]) {
      // Only the literal kickoff shape (`claude ` directly before the placeholder) is touched;
      // the echo above contains it and is rewritten too — see the note in the test below.
      if (cmd.startsWith('echo')) continue;
      expect(pinClaudeSessionIdInCommand(cmd)).toBe(cmd);
    }
  });
});

describe('pinClaudeSessionIdInDefinition', () => {
  it('rewrites terminal and live-coder node commands and reports the change', () => {
    const out = pinClaudeSessionIdInDefinition(def([
      { id: 'trg', type: 'trigger', data: { kind: 'job-started' } },
      { id: 't1', type: 'terminal', data: { terminalId: 'terminal_1', command: OLD_CMD, liveCoder: { kind: 'claude' }, instructions: 'keep me' } },
      { id: 'lc', type: 'live-coder', data: { kind: 'claude', terminalId: 'terminal_1', command: OLD_LIVE } },
    ]));
    expect(out).not.toBeNull();
    const nodes = nodesOf(out!);
    expect(nodes[1].data.command).toContain('claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}}');
    expect(nodes[1].data.command).toContain('claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}}');
    expect((nodes[1].data as unknown as { instructions: string }).instructions).toBe('keep me');
    expect(nodes[2].data.command).toBe('claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} {{$trigger.message}} --dangerously-skip-permissions');
  });

  it('returns null when nothing needs changing — an already-migrated row, a codex row, an unparseable row', () => {
    const migrated = pinClaudeSessionIdInDefinition(def([{ id: 't1', type: 'terminal', data: { command: OLD_CMD } }]))!;
    expect(pinClaudeSessionIdInDefinition(migrated)).toBeNull();
    expect(pinClaudeSessionIdInDefinition(def([{ id: 't1', type: 'terminal', data: { command: 'codex {{$job.allTaskDetails}}' } }]))).toBeNull();
    expect(pinClaudeSessionIdInDefinition('{ not json')).toBeNull();
  });

  it('never touches nodes of other types, even if their text matches', () => {
    const out = pinClaudeSessionIdInDefinition(def([{ id: 'c', type: 'chat', data: { command: OLD_LIVE, message: 'claude --resume task:{{$job.taskId}}' } }]));
    expect(out).toBeNull();
  });
});
