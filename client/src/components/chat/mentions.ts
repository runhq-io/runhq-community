/**
 * @mentions in the chat composer and the message renderer.
 *
 * The wire format is `<@userId>` (protocol `chatMentions`). The composer is a
 * plain textarea, so what the user TYPES is `@username`; this module is the
 * bridge in both directions:
 *
 *  - `encodeMentions` — at send time, every `@username` that names a member
 *    becomes `<@id>`. Typing a name by hand works exactly like picking it.
 *  - `splitMentions` — at render time, content is cut into text and mention
 *    segments so a mention renders as a pill with the member's CURRENT name.
 *  - `mentionQueryAt` — what the picker should search for, given the caret:
 *    the `@word` the caret is inside, or null.
 *
 * Members come from the server-member directory the panel already fetches
 * (`id`, `username`, `name`). Usernames are unique on the cloud, so a typed
 * `@username` resolves to at most one id; display names are not unique and
 * are never resolved from text.
 */
import { CHAT_MENTION_RE } from '@runhq/server-protocol';

export interface MentionableMember {
  id: string;
  username: string | null;
  name: string | null;
  avatarUrl?: string | null;
}

/** `@` + a username: letters, digits, `_`, `.`, `-` (the cloud's username charset). */
const TYPED_MENTION_RE = /(^|[^\w<@])@([A-Za-z0-9_.-]+)/g;

/** Replace typed `@username`s that name a member with `<@id>` tokens. */
export function encodeMentions(content: string, members: readonly MentionableMember[]): string {
  if (!content.includes('@')) return content;
  const byUsername = new Map<string, string>();
  for (const m of members) {
    if (m.username) byUsername.set(m.username.toLowerCase(), m.id);
  }
  if (byUsername.size === 0) return content;
  return content.replace(TYPED_MENTION_RE, (whole, lead: string, username: string) => {
    // A trailing dot/dash is punctuation, not part of the name: "@ada." → "@ada" + ".".
    const trimmed = username.replace(/[.-]+$/, '');
    const trailing = username.slice(trimmed.length);
    const id = byUsername.get(trimmed.toLowerCase());
    return id ? `${lead}<@${id}>${trailing}` : whole;
  });
}

export type MentionSegment =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; userId: string };

/** Cut content into text and mention segments, in order. */
export function splitMentions(content: string): MentionSegment[] {
  const out: MentionSegment[] = [];
  let last = 0;
  for (const match of content.matchAll(CHAT_MENTION_RE)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ kind: 'text', text: content.slice(last, index) });
    out.push({ kind: 'mention', userId: match[1] });
    last = index + match[0].length;
  }
  if (last < content.length) out.push({ kind: 'text', text: content.slice(last) });
  return out;
}

/** True when `content` mentions `userId`. */
export function mentionsUser(content: string, userId: string | null | undefined): boolean {
  if (!userId) return false;
  return splitMentions(content).some((s) => s.kind === 'mention' && s.userId === userId);
}

export interface MentionQuery {
  /** The text after `@`, possibly empty. */
  query: string;
  /** Index of the `@` in the value. */
  start: number;
  /** Index just past the query (the caret). */
  end: number;
}

/**
 * The `@query` the caret sits in, or null. Only an `@` at the start of the
 * value or after whitespace counts — `a@example.com` is not a mention.
 */
export function mentionQueryAt(value: string, caret: number): MentionQuery | null {
  const before = value.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (/[\s@]/.test(query)) return null;
  if (query.length > 40) return null;
  return { query, start: at, end: caret };
}

/** Members matching a picker query (empty query lists everyone), best first. */
export function filterMentionCandidates(members: readonly MentionableMember[], query: string, limit = 8): MentionableMember[] {
  const q = query.toLowerCase();
  const scored: Array<{ m: MentionableMember; score: number }> = [];
  for (const m of members) {
    if (!m.username && !m.name) continue;
    const username = (m.username ?? '').toLowerCase();
    const name = (m.name ?? '').toLowerCase();
    let score = -1;
    if (!q) score = 0;
    else if (username.startsWith(q)) score = 3;
    else if (name.startsWith(q)) score = 2;
    else if (username.includes(q) || name.includes(q)) score = 1;
    if (score >= 0) scored.push({ m, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || (a.m.username ?? a.m.name ?? '').localeCompare(b.m.username ?? b.m.name ?? ''))
    .slice(0, limit)
    .map((s) => s.m);
}

/** Insert `@username ` over the query the caret is in; returns the new value and caret. */
export function applyMentionPick(value: string, query: MentionQuery, member: MentionableMember): { value: string; caret: number } {
  const handle = member.username ?? member.name ?? member.id;
  const inserted = `@${handle} `;
  const next = value.slice(0, query.start) + inserted + value.slice(query.end);
  return { value: next, caret: query.start + inserted.length };
}
