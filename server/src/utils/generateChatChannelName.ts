/**
 * Name an AGENT CHAT after what it is ABOUT.
 *
 * A chat room is born from its first message (`POST …/agent-chats`), and for
 * the second it takes to ask a model, it wears a SEED: that message's first
 * words, hyphenated, cut at 32 characters. A seed is a truncation, not a
 * name — "so why are we still not seeing any user activity logged?"
 * seeds `so-why-are-we-still-not-seeing`, which says nothing about the
 * conversation, yet it is what everyone on the server reads in the sidebar. This asks Claude Haiku for the actual subject, the
 * way a person naming a channel would: `missing-sdk-activity-logging`.
 *
 * The answer is held to the channel-name rule (`a-z`, `0-9`, `-`, ≤32) by
 * `agentChatNameFromText`, the same reduction the seed goes through, so
 * nothing the model says can produce a name the server would not accept.
 * Null means "no name" — the caller keeps the seed.
 */
import { agentChatNameFromText } from '@runhq/server-protocol';
import { callLabelingModel, looksConversational, type LabelingModelDeps } from './labelingModel.js';

/**
 * How much of the first message the namer reads. A chat can open with a
 * pasted stack trace; the subject is in its opening lines, and the rest is
 * tokens spent to learn nothing.
 */
const MAX_INPUT_CHARS = 1000;
const MAX_TOKENS = 24;

/**
 * Channel names can hold only `a-z`, `0-9` and `-`, so a name is asked for in
 * English even when the message is not: a romanization of "배포 상태 알려줘"
 * would be a name no one recognises, and the alternative — dropping every
 * character the rule cannot keep — is the numbered `chat-2` this replaces.
 */
const SYSTEM_PROMPT =
  'You name chat channels. Given the first message of a conversation, output the name of the channel it belongs in.\n' +
  'Rules:\n' +
  '- Name the SUBJECT of the conversation, not the mood, the greeting or the question form.\n' +
  '- 2 to 4 words, lowercase, joined by hyphens, at most 32 characters.\n' +
  '- English ASCII letters and digits only, whatever language the message is in.\n' +
  '- No profanity, no filler ("please", "hey", "quick question"), no punctuation, no quotes.\n' +
  '- Output the name alone. Do not answer the message, do not explain.\n\n' +
  'Examples:\n' +
  'Message: "hey, the export button has been broken since friday and nobody has looked at it yet"\n' +
  'Name: broken-export-button\n\n' +
  'Message: "How do I add users to this project?"\n' +
  'Name: adding-project-users\n\n' +
  'Message: "Set up GitHub, then deploy staging once the tests pass"\n' +
  'Name: github-staging-deploy\n\n' +
  'Message: "배포 상태 알려줘"\n' +
  'Name: deploy-status';

/**
 * The name for a chat that opened with `message`, or null when no model
 * answered or its answer held no usable word.
 */
export async function generateChatChannelName(
  message: string,
  deps: LabelingModelDeps,
): Promise<string | null> {
  const trimmed = message.trim().slice(0, MAX_INPUT_CHARS);
  if (!trimmed) return null;

  const answer = await callLabelingModel(
    {
      caller: 'ChatName',
      system: SYSTEM_PROMPT,
      user: `Message: "${trimmed}"\nName:`,
      maxTokens: MAX_TOKENS,
    },
    deps,
  );
  if (!answer) return null;
  if (looksConversational(answer)) {
    console.warn('[ChatName] Namer answered the message instead of naming it, keeping the seed. Answer:', answer);
    return null;
  }
  // A model that adds a line of its own ("Name: x\nThis chat is about…") is
  // taken at its first line only.
  return agentChatNameFromText(answer.split('\n')[0]);
}
