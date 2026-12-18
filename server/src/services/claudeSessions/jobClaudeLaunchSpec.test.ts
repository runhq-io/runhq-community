import { describe, it, expect } from 'vitest';
import { jobClaudeLaunchTemplateSpec, promptFromClaudeKickoff, renderClaudeTerminalInvocation } from './jobClaudeLaunchSpec.js';
import { buildClaudeKickoffCommand, WORKTREE_AWARE_FINISH_INSTRUCTIONS, getTemplate } from '../../workflow/templates.js';

/**
 * A Terminal node's command is the authored prompt: the task details plus
 * whatever finish-up policy the author left in the same argument. A chat
 * launch of the same node must run the coder on that text, not on a bare
 * `{{$job.allTaskDetails}}` — the policy is template content, so it lives in
 * the node, and the node is where a chat launch has to read it from.
 */
describe('promptFromClaudeKickoff', () => {
  it('recovers exactly the prompt template the kickoff command was built from', () => {
    const prompt = '{{$job.allTaskDetails}}' + WORKTREE_AWARE_FINISH_INSTRUCTIONS;
    expect(promptFromClaudeKickoff(buildClaudeKickoffCommand(prompt))).toBe(prompt);
  });

  it('reads the prompt out of the stored claude-code template', () => {
    const terminal = getTemplate('claude-code').graph.nodes.find((n) => n.type === 'terminal')!;
    const { command, liveCoder } = terminal.data as { command: string; liveCoder: { chatPrompt: string } };
    expect(promptFromClaudeKickoff(command)).toBe(liveCoder.chatPrompt);
  });

  it('reads the older spelling too — a bare placeholder with the policy quoted right after it', () => {
    // As stored in graphs authored before the prompt was quoted as one unit
    // (captured from a real job): the shell joins the two into
    // one argument, and so must this.
    const command =
      `mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; ` +
      `if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; then echo "already active"; ` +
      `elif [ -f "$M" ]; then claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} --dangerously-skip-permissions; ` +
      `else touch "$M"; claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}}'\n\n---\nWhen you have finished implementing the change above:\n1. Check your branch.' --name task:{{$job.taskId}} --dangerously-skip-permissions; fi`;
    expect(promptFromClaudeKickoff(command)).toBe(
      '{{$job.allTaskDetails}}\n\n---\nWhen you have finished implementing the change above:\n1. Check your branch.',
    );
  });

  it('unescapes a single quote inside the prompt', () => {
    const prompt = "{{$job.allTaskDetails}}\n\nDon't open a PR.";
    const command = renderClaudeTerminalInvocation(jobClaudeLaunchTemplateSpec({ prompt, cwd: '' }), { attach: 'new', includePrompt: true });
    expect(promptFromClaudeKickoff(command)).toBe(prompt);
  });

  it('is null when the command launches no fresh claude session with a prompt', () => {
    // A resume-only invocation carries no prompt; a codex command is not claude.
    const resumeOnly = renderClaudeTerminalInvocation(jobClaudeLaunchTemplateSpec({ prompt: 'x', cwd: '' }), { attach: 'resume', includePrompt: false });
    expect(promptFromClaudeKickoff(resumeOnly)).toBeNull();
    expect(promptFromClaudeKickoff('codex --full-auto {{$job.allTaskDetails}}')).toBeNull();
    expect(promptFromClaudeKickoff('')).toBeNull();
  });

  it('is null for a kickoff whose only argument is a flag value', () => {
    expect(promptFromClaudeKickoff("claude --session-id 's' --name 'task:t' --model 'opus'")).toBeNull();
  });

  // Codex review: any non-flag word used to pass for the prompt. The renderer
  // puts the prompt right after `--session-id <id>`; that position is the
  // contract, and redirections are shell syntax, not words.
  it('never mistakes another flag\'s value, or a redirection, for the prompt', () => {
    expect(promptFromClaudeKickoff("claude --permission-prompt-tool stdio --session-id s 'real prompt' --name n")).toBe('real prompt');
    expect(promptFromClaudeKickoff('claude --session-id s --name n 2>&1')).toBeNull();
    expect(promptFromClaudeKickoff('claude --session-id s --name n >/tmp/claude.log 2>&1')).toBeNull();
    expect(promptFromClaudeKickoff("claude --session-id s 'real prompt' --name n 2>&1 && echo done")).toBe('real prompt');
  });

  it('accepts a prompt that happens to start with a dash', () => {
    expect(promptFromClaudeKickoff("claude --session-id s '- do the task' --name n")).toBe('- do the task');
  });
});
