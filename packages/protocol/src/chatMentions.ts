/**
 * @mentions inside chat message content.
 *
 * A mention of a server member is stored as `<@userId>` — Discord's shape —
 * rather than as the member's name. The id is what survives: a rename never
 * breaks an old mention, the workspace server can find the recipients without
 * a name table, and the client renders `@username` from whatever the member
 * directory says today. `userId`s are the cloud's ids (`[A-Za-z0-9_-]`).
 *
 * Shared by the workspace server (who to notify), the web client (composer +
 * rendering) and mobile, so the token is defined exactly once.
 */

/** The mention token. Global so `matchAll`/`replace` see every occurrence. */
export const CHAT_MENTION_RE = /<@([A-Za-z0-9_-]+)>/g;

/** Wrap a user id as a mention token. */
export function mentionToken(userId: string): string {
  return `<@${userId}>`;
}

/**
 * Every user id mentioned in `content`, deduplicated, in first-occurrence
 * order. Empty when there are none.
 */
export function extractMentionedUserIds(content: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of content.matchAll(CHAT_MENTION_RE)) {
    const id = match[1];
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Replace every mention token with a human label — `@username` when the
 * resolver knows the id, `@user` when it does not. For plain-text surfaces
 * (notification previews, agent transcripts) that cannot render pills.
 */
export function renderMentionsAsText(content: string, resolve: (userId: string) => string | undefined): string {
  return content.replace(CHAT_MENTION_RE, (_m, id: string) => `@${resolve(id) ?? 'user'}`);
}
