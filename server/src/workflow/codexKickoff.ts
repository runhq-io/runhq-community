/**
 * The authored prompt inside a Codex kickoff command.
 *
 * A codex Terminal node's command is a start-or-resume shell one-liner
 * (`buildCodexKickoffCommand`): `codex <flags> <prompt>` on the start branch,
 * where the prompt is `{{$job.allTaskDetails}}` immediately followed by the
 * quoted finish-up policy. A chat-owned launch (the Formatted view) runs the
 * coder on that same prompt — not on bare task details — so a graph authored
 * before `liveCoder.chatPrompt` existed still tells its coder what its
 * command says. The claude counterpart is `promptFromClaudeKickoff`.
 */
import { isExpansionWord, shellCommands } from '../services/claudeSessions/jobClaudeLaunchSpec.js';

/** Codex flags that take a value — skipped with it when looking for the prompt. */
const VALUE_FLAGS = new Set(['--sandbox', '-s', '--ask-for-approval', '-a', '-m', '--model', '-c', '--config', '-p', '--profile', '-i', '--image', '--cd', '-C', '--enable', '--disable', '--local-provider']);

export function promptFromCodexKickoff(command: string): string | null {
  for (const words of shellCommands(command)) {
    if (words[0] !== 'codex' || words[1] === 'resume' || words[1] === 'exec') continue;
    for (let i = 1; i < words.length; i++) {
      const word = words[i];
      // The job note’s `${…}` (services/coder/jobNote.ts) is a flag the shell may add, never the prompt.
      if (isExpansionWord(word)) continue;
      if (word.startsWith('-')) {
        if (VALUE_FLAGS.has(word)) i++;
        continue;
      }
      return word;
    }
  }
  return null;
}
