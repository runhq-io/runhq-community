import { describe, expect, it } from 'vitest';
import { addBrowserNoteToLaunches, noteLaunches } from './migrateBrowserNote.js';
import { CLAUDE_LIVE_CODER_COMMAND, CODEX_FLAGS, CODEX_LIVE_CODER_COMMAND, buildClaudeKickoffCommand, buildCodexKickoffCommand } from './templates.js';
import { JOB_NOTE_CLAUDE_FLAG, JOB_NOTE_CODEX_FLAG } from '../services/coder/jobNote.js';

/** A command as stored before the note: today's launch with the note taken back out. */
const stored = (cmd: string) => cmd.split(` ${JOB_NOTE_CLAUDE_FLAG}`).join('').split(` ${JOB_NOTE_CODEX_FLAG}`).join('');

describe('addBrowserNoteToLaunches', () => {
  it('gives stored claude and codex launches exactly what today’s templates launch with', () => {
    for (const today of [buildClaudeKickoffCommand('{{$job.allTaskDetails}}'), CLAUDE_LIVE_CODER_COMMAND, CODEX_LIVE_CODER_COMMAND, buildCodexKickoffCommand("'finish'")]) {
      const before = stored(today);
      expect(before).not.toBe(today);
      expect(noteLaunches(before)).toBe(today);
      expect(noteLaunches(today)).toBeNull();
    }
  });

  it('rewrites Terminal and Live coder nodes only, and leaves an author’s own command alone', () => {
    const graph = JSON.stringify({
      nodes: [
        { id: 't', type: 'terminal', data: { command: `claude --session-id x --dangerously-skip-permissions` } },
        { id: 'l', type: 'live-coder', data: { command: `codex ${CODEX_FLAGS} hi` } },
        { id: 'h', type: 'http', data: { command: '--dangerously-skip-permissions' } },
        { id: 'o', type: 'terminal', data: { command: 'npm test --allow-dangerously-skip-permissions' } },
      ],
    });
    const out = JSON.parse(addBrowserNoteToLaunches(graph)!);
    expect(out.nodes[0].data.command).toBe(`claude --session-id x --dangerously-skip-permissions ${JOB_NOTE_CLAUDE_FLAG}`);
    expect(out.nodes[1].data.command).toBe(`codex ${CODEX_FLAGS} ${JOB_NOTE_CODEX_FLAG} hi`);
    expect(out.nodes[2].data.command).toBe('--dangerously-skip-permissions');
    expect(out.nodes[3].data.command).toBe('npm test --allow-dangerously-skip-permissions');
    expect(addBrowserNoteToLaunches(JSON.stringify(out))).toBeNull();
    expect(addBrowserNoteToLaunches('not json')).toBeNull();
  });

  it('takes out the placeholder the first version put after the live-chat policy (wherever 14 ran)', () => {
    const graph = JSON.stringify({
      nodes: [
        { id: 't', type: 'terminal', data: { command: "codex --x 'do it{{$job.liveChatInstructions}}{{$job.browserInstructions}}'", liveCoder: { chatPrompt: 'p{{$job.browserInstructions}}' } } },
      ],
    });
    const out = JSON.parse(addBrowserNoteToLaunches(graph)!);
    expect(out.nodes[0].data.command).toBe("codex --x 'do it{{$job.liveChatInstructions}}'");
    expect(out.nodes[0].data.liveCoder.chatPrompt).toBe('p');
  });
});

describe('the browser note never reads as a prompt', () => {
  it('codex and claude kickoffs still yield their authored prompt with the note in them', async () => {
    const { promptFromCodexKickoff } = await import('./codexKickoff.js');
    const { promptFromClaudeKickoff, shellCommands } = await import('../services/claudeSessions/jobClaudeLaunchSpec.js');
    expect(promptFromCodexKickoff(buildCodexKickoffCommand("'finish'"))).toBe('{{$job.allTaskDetails}}finish');
    expect(promptFromClaudeKickoff(buildClaudeKickoffCommand('{{$job.allTaskDetails}} do it'))).toBe('{{$job.allTaskDetails}} do it');
    // The expansion is one word, quotes and spaces inside it kept as written.
    expect(shellCommands(`codex ${JOB_NOTE_CODEX_FLAG} 'hi'`)).toEqual([['codex', JOB_NOTE_CODEX_FLAG, 'hi']]);
  });
});
