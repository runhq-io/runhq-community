import type { ComposerCommand } from './composerCompletion';

/**
 * `/btw <question>` — the terminal's side question: asked of a throwaway
 * fork that knows the conversation, answered beside it, never added to it.
 * Returns the question, or null when the text is not one. A bare `/btw`
 * opens the side panel empty ('').
 */
export function sideQuestionOf(text: string): string | null {
  const match = /^\/btw(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? (match[1] ?? '').trim() : null;
}

/**
 * `/btw` as a `/` menu row. The CLI's own command list leaves it out (the
 * terminal answers it in its UI), so the chat offers it wherever it answers
 * side questions itself.
 */
export const SIDE_QUESTION_COMMAND: ComposerCommand = {
  name: 'btw',
  description: 'Ask a side question without adding it to this conversation',
  argumentHint: '<question>',
  aliases: [],
  builtin: true,
  source: null,
  local: true,
};
