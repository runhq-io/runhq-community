/**
 * The `/agent` chat command.
 *
 * Typed at the start of a chat message — `/agent <what to do>` or the short
 * form `/a <what to do>` — it summons the RunHQ assistant into the room. The
 * message itself is still an ordinary chat message everyone sees; this only
 * decides whether the assistant is asked to act on it.
 *
 * A bare `/agent` (no text) is a valid command: "look at this room and tell
 * us what to do next". `/agents`, `/ask`, `/agentx` are NOT commands — the
 * keyword must be followed by whitespace or the end of the message.
 */
export interface AssistantCommand {
  /** Everything after the keyword, trimmed. Empty for a bare `/agent`. */
  instruction: string;
}

const COMMAND_RE = /^\/(?:agent|a)(?=\s|$)\s*([\s\S]*)$/i;

/** Parse a chat message; null when it is not an assistant command. */
export function parseAssistantCommand(content: string): AssistantCommand | null {
  const match = COMMAND_RE.exec(content.trim());
  if (!match) return null;
  return { instruction: match[1].trim() };
}

/**
 * An AGENT CHAT room: a channel born from the pane's "Agent Chat" — the
 * user's first message created it — where the RunHQ assistant answers every
 * human message, no `/agent` needed. Marked by the `assistant` channel
 * feature; every other room only hears the assistant on `/agent`.
 */
export const AGENT_CHAT_FEATURES: readonly ('chat' | 'assistant')[] = ['chat', 'assistant'];

export function isAgentChatRoom(channel: { enabledFeatures: readonly string[] | null }): boolean {
  return channel.enabledFeatures?.includes('assistant') ?? false;
}

/** The longest name an agent chat takes (the channel-name limit). */
export const AGENT_CHAT_NAME_MAX = 32;

/**
 * The words a channel name can keep from `text`, in order: lowercased, with
 * everything the channel-name rule cannot hold (`a-z`, `0-9`, `-`) dropped.
 * Text in a script the rule cannot keep ("배포 상태 알려줘") yields no words.
 *
 * A hyphen separates words as a space does — in a channel name it IS the
 * space, so `missing-sdk-activity-logging` (how the namer writes a name, and
 * how anyone writing one by hand would) is four words, and a cut between
 * them lands on a word boundary rather than mid-word.
 */
export function agentChatNameWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter(Boolean);
}

/**
 * `text` reduced to an agent chat's name: its words hyphenated like every
 * other channel name, cut at a word boundary within `AGENT_CHAT_NAME_MAX`.
 * Null when no word survives the channel-name rule.
 *
 * Two callers, both on the server (`POST …/agent-chats`):
 *   - the SEED, from the message that started the chat — what the room is
 *     called for the second it takes the namer to answer;
 *   - the NAME, from what the namer (Claude Haiku) called the conversation.
 * A message that yields no seed is numbered (`chat`, `chat-2`, …) until the
 * namer answers.
 */
export function agentChatNameFromText(text: string): string | null {
  const words = agentChatNameWords(text);
  let name = '';
  for (const word of words) {
    const next = name ? `${name}-${word}` : word;
    if (next.length > AGENT_CHAT_NAME_MAX) break;
    name = next;
  }
  if (!name && words[0]) name = words[0].slice(0, AGENT_CHAT_NAME_MAX);
  return name || null;
}

/**
 * Does `text` fit in a channel name whole? When it does, the seed IS the
 * message and no namer can do better; when it does not, the seed is a
 * truncation ("so-why-are-we-still-not-seeing") and the chat is worth naming.
 */
export function agentChatNameHoldsAllOf(text: string): boolean {
  const words = agentChatNameWords(text);
  return words.length > 0 && words.join('-').length <= AGENT_CHAT_NAME_MAX;
}
