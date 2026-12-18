import { describe, it, expect } from 'vitest';
import { addBrowserNoteToLaunches } from './migrateBrowserNote.js';
import { appendFinishInstructionsToDefinition } from './migrateWorktreeInstructions.js';
import { addCodexResumeToDefinition } from './migrateCodexResume.js';
import {
  AUTONOMOUS_FINISH_INSTRUCTIONS,
  AUTONOMOUS_FINISH_SENTINEL,
  AUTONOMOUS_FINISH_SHELL_FRAGMENT,
  getTemplate,
} from './templates.js';

/** The pre-migration "Claude Code (Autonomous)" terminal command, verbatim. */
const OLD_CLAUDE_CMD =
  'mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; then echo "claude session already active for task {{$job.taskId}}"; elif [ -f "$M" ]; then claude --resume task:{{$job.taskId}} --dangerously-skip-permissions; else touch "$M"; claude {{$job.allTaskDetails}} --name task:{{$job.taskId}} --dangerously-skip-permissions; fi';

/** The pre-migration "Codex (Autonomous)" terminal command, verbatim. */
const OLD_CODEX_CMD = 'codex --sandbox danger-full-access --ask-for-approval never {{$job.allTaskDetails}}';

function makeDefinition(opts: { worktree?: boolean; command?: string; instructions?: string }): string {
  const nodes: unknown[] = [
    { id: 'trg_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
  ];
  if (opts.worktree !== false) {
    nodes.push({ id: 'wt_1', type: 'worktree', position: { x: 1, y: 0 }, data: { label: 'Branch + worktree' } });
  }
  const data: Record<string, unknown> = { terminalId: 'terminal_1' };
  if (opts.command !== undefined) data.command = opts.command;
  if (opts.instructions !== undefined) data.instructions = opts.instructions;
  nodes.push({ id: 'term_1', type: 'terminal', position: { x: 2, y: 0 }, data });
  return JSON.stringify({
    nodes,
    edges: [
      { id: 'e_1', source: 'trg_1', target: 'wt_1' },
      { id: 'e_2', source: 'wt_1', target: 'term_1' },
    ],
  });
}

function terminalData(json: string): { command?: string; instructions?: string } {
  const def = JSON.parse(json) as { nodes: Array<{ type: string; data: Record<string, unknown> }> };
  return def.nodes.find(n => n.type === 'terminal')!.data as { command?: string; instructions?: string };
}

describe('appendFinishInstructionsToDefinition', () => {
  it('rewrites the old claude autonomous command to include the finish-up instructions', () => {
    const out = appendFinishInstructionsToDefinition(makeDefinition({ command: OLD_CLAUDE_CMD }));
    expect(out).not.toBeNull();
    const cmd = terminalData(out!).command!;
    // Finish-up instructions should be appended after the task-details placeholder
    expect(cmd).toContain(AUTONOMOUS_FINISH_SENTINEL);
    expect(cmd).toContain('runhq ready-for-review');
    // The command should contain the placeholder + shell fragment adjacently
    expect(cmd).toContain(`{{$job.allTaskDetails}}${AUTONOMOUS_FINISH_SHELL_FRAGMENT}`);
  });

  it('the full migration chain lands the old codex command on exactly the current template command', () => {
    // This migration (user_version 3) only appends the finish-up instructions;
    // the codex session-resume wrapper is added by user_version 6, and the job
    // owner's browser note by user_version 15. Composed, in the order
    // db/index.ts runs them, they must reproduce the shipped template byte for
    // byte — otherwise a pre-existing codex agent ends up with a graph that
    // quietly differs from what a new one gets.
    const withFinish = appendFinishInstructionsToDefinition(makeDefinition({ command: OLD_CODEX_CMD }));
    expect(withFinish).not.toBeNull();
    const withResume = addCodexResumeToDefinition(withFinish!);
    expect(withResume).not.toBeNull();
    const withNote = addBrowserNoteToLaunches(withResume!);
    expect(withNote).not.toBeNull();

    const currentTemplate = getTemplate('codex-widget').graph.nodes.find(n => n.type === 'terminal')!;
    expect(terminalData(withNote!).command).toBe((currentTemplate.data as { command: string }).command);
  });

  it('appends the shell fragment directly after the placeholder in a user-edited command', () => {
    const out = appendFinishInstructionsToDefinition(
      makeDefinition({ command: 'my-agent --prompt {{$job.allTaskDetails}} --verbose' }),
    );
    expect(terminalData(out!).command).toBe(
      `my-agent --prompt {{$job.allTaskDetails}}${AUTONOMOUS_FINISH_SHELL_FRAGMENT} --verbose`,
    );
  });

  it('appends plain (non-shell-quoted) text to agentic instructions', () => {
    const out = appendFinishInstructionsToDefinition(
      makeDefinition({ instructions: 'Implement this:\n\n{{$job.allTaskDetails}}' }),
    );
    expect(terminalData(out!).instructions).toBe(
      `Implement this:\n\n{{$job.allTaskDetails}}${AUTONOMOUS_FINISH_INSTRUCTIONS}`,
    );
    expect(terminalData(out!).instructions).not.toContain("'");
  });

  it('tolerates whitespace inside the placeholder, like the templating engine', () => {
    const out = appendFinishInstructionsToDefinition(
      makeDefinition({ command: 'run {{ $job.allTaskDetails }}' }),
    );
    expect(terminalData(out!).command).toBe(`run {{ $job.allTaskDetails }}${AUTONOMOUS_FINISH_SHELL_FRAGMENT}`);
  });

  it('appends after the FIRST placeholder occurrence only', () => {
    const out = appendFinishInstructionsToDefinition(
      makeDefinition({ command: 'a {{$job.allTaskDetails}} b {{$job.allTaskDetails}}' }),
    );
    const cmd = terminalData(out!).command!;
    expect(cmd.split(AUTONOMOUS_FINISH_SENTINEL)).toHaveLength(2);
    expect(cmd.startsWith(`a {{$job.allTaskDetails}}${AUTONOMOUS_FINISH_SHELL_FRAGMENT} b `)).toBe(true);
  });

  it('is a no-op when the command already contains the instructions (current templates)', () => {
    const current = getTemplate('claude-code-widget').graph.nodes.find(n => n.type === 'terminal')!;
    const out = appendFinishInstructionsToDefinition(
      makeDefinition({ command: (current.data as { command: string }).command }),
    );
    expect(out).toBeNull();
  });

  it('is a no-op for graphs without a worktree node (interactive coders)', () => {
    const out = appendFinishInstructionsToDefinition(
      makeDefinition({ worktree: false, command: OLD_CLAUDE_CMD }),
    );
    expect(out).toBeNull();
  });

  it('is a no-op for terminal commands that never consume the task details', () => {
    const out = appendFinishInstructionsToDefinition(makeDefinition({ command: 'npm test' }));
    expect(out).toBeNull();
  });

  it('is a no-op on unparseable or shapeless definitions', () => {
    expect(appendFinishInstructionsToDefinition('not json')).toBeNull();
    expect(appendFinishInstructionsToDefinition('{"nodes": 7}')).toBeNull();
    expect(appendFinishInstructionsToDefinition('{}')).toBeNull();
  });

  it('preserves every other field of the definition verbatim', () => {
    const input = makeDefinition({ command: OLD_CODEX_CMD });
    const out = appendFinishInstructionsToDefinition(input)!;
    const before = JSON.parse(input);
    const after = JSON.parse(out);
    // Revert the one expected change; the rest must be deep-equal.
    const term = (after.nodes as Array<{ type: string; data: { command?: string } }>).find(n => n.type === 'terminal')!;
    term.data.command = OLD_CODEX_CMD;
    expect(after).toEqual(before);
  });
});
