import { describe, it, expect } from 'vitest';
import { addCoderFinishUpToDefinition } from './migrateCoderFinishUp.js';
import { getTemplate, WORKTREE_AWARE_FINISH_INSTRUCTIONS } from './templates.js';
import { promptFromClaudeKickoff } from '../services/claudeSessions/jobClaudeLaunchSpec.js';
import { promptFromCodexKickoff } from './codexKickoff.js';
import { wrapCodexCommandWithResume } from './migrateCodexResume.js';

/** The claude kickoff a pre-2026-06-24 coder carries after migrations 7 and 9 (pinned id, start-or-resume). */
const MIGRATED_MAY_CLAUDE =
  'if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; then echo "claude session already active for task {{$job.taskId}}"; ' +
  "elif [ -n '{{$coder.sessionId}}' ]; then claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} --dangerously-skip-permissions; " +
  'else claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}} --name task:{{$job.taskId}} --dangerously-skip-permissions; fi';

type Node = { type: string; data: Record<string, unknown> };
const graph = (nodes: Node[]) => JSON.stringify({ nodes: nodes.map((n, i) => ({ id: `n${i}`, position: { x: 0, y: 0 }, ...n })), edges: [] });
const terminal = (command: string, extra: Record<string, unknown> = {}): Node => ({ type: 'terminal', data: { terminalId: 'terminal_1', command, ...extra } });
const terminalOf = (json: string) => (JSON.parse(json) as { nodes: Node[] }).nodes.find((n) => n.type === 'terminal')!.data;

describe('addCoderFinishUpToDefinition', () => {
  it('puts the finish-up into the prompt argument of a claude kickoff that has none', () => {
    const out = addCoderFinishUpToDefinition(graph([terminal(MIGRATED_MAY_CLAUDE)]));
    expect(out).not.toBeNull();
    expect(promptFromClaudeKickoff(terminalOf(out!).command as string)).toBe('{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS);
  });

  it('reaches the codex start branch inside the start-or-resume shell migration 6 wrapped it in', () => {
    // `S=…; if [ -n "$S" ]; then codex resume "$S" …; else codex … {{$job.allTaskDetails}}\nfi` —
    // the start launch sits behind `else`, so this pins that it is still found.
    const wrapped = wrapCodexCommandWithResume('codex --sandbox danger-full-access --ask-for-approval never {{$job.allTaskDetails}}');
    const out = addCoderFinishUpToDefinition(graph([terminal(wrapped, { liveCoder: { kind: 'codex' } })]));
    expect(out).not.toBeNull();
    const command = terminalOf(out!).command as string;
    expect(promptFromCodexKickoff(command)).toBe('{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS);
    expect(command).toContain('codex resume "$S"'); // the resume branch is untouched
  });

  it('also fixes a bare chatPrompt, which a chat launch prefers over the command', () => {
    const out = addCoderFinishUpToDefinition(graph([terminal(MIGRATED_MAY_CLAUDE, { liveCoder: { kind: 'claude', chatPrompt: '{{$job.allTaskDetails}}' } })]));
    expect((terminalOf(out!).liveCoder as { chatPrompt: string }).chatPrompt).toBe('{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS);
  });

  it('leaves every shipped coder template alone — they already say how to finish', () => {
    for (const id of ['claude-code', 'codex', 'claude-code-widget', 'codex-widget'] as const) {
      expect(addCoderFinishUpToDefinition(JSON.stringify(getTemplate(id).graph))).toBeNull();
    }
  });

  it('leaves a user-written finish-up alone', () => {
    const own = MIGRATED_MAY_CLAUDE.replace('{{$job.allTaskDetails}}', "{{$job.allTaskDetails}}' then runhq ready-for-review'");
    expect(addCoderFinishUpToDefinition(graph([terminal(own)]))).toBeNull();
  });

  it('does not touch graphs with a Worktree node (migration 3 gave those their own policy)', () => {
    expect(addCoderFinishUpToDefinition(graph([{ type: 'worktree', data: {} }, terminal(MIGRATED_MAY_CLAUDE)]))).toBeNull();
  });

  it('does not touch a terminal that is not a coder launch on the task', () => {
    expect(addCoderFinishUpToDefinition(graph([terminal('echo {{$job.allTaskDetails}} > /tmp/task.md')]))).toBeNull();
    expect(addCoderFinishUpToDefinition(graph([terminal('git commit -m "claude {{$job.allTaskDetails}}"')]))).toBeNull();
    expect(addCoderFinishUpToDefinition('not json')).toBeNull();
  });
});
