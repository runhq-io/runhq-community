/**
 * The things a chat message can NAME, found in its text.
 *
 * Agents write about the workspace in the workspace's own identifiers — "the
 * job assigned to ticket `e0000037`", "`job_ExampleJob000006`", "PR #666" —
 * and every one of those is a place in the app the reader then has to go find
 * by hand. This module is the first half of turning them into links: a PURE
 * scanner from text to references. It knows syntax only; whether a reference
 * points at anything (and where) is {@link ../EntityLink}'s job, so the same
 * scan serves the markdown path (a rehype plugin, where ids arrive inside
 * `code` spans) and the plain-text path (a person's message in a room).
 *
 * What is recognised, and why each shape is safe to claim:
 *
 *  - `job_…`, `todo_…`, `proj_…`/`tank_…` — a prefixed workspace id
 *    (`@runhq/server-shared`'s `generateId`: prefix + 16 alphanumerics). The
 *    prefix names the entity type outright.
 *  - a task UUID, and the `ticket-<8hex>` branch slug minted from its first
 *    eight characters (`strictCoderWorktreeSlug`) — both explicit enough to
 *    trust on sight, including with the `-suffix` a follow-up branch carries.
 *  - a BARE eight-hex word — the short ticket id people paste. Indistinguishable
 *    from an abbreviated commit sha, so it gets its own kind (`taskShort`,
 *    against the branch slug's `taskBranch`) and the resolver links it only
 *    when a real task answers to it. Nothing is guessed from nearby words.
 *  - `#123` — a pull request. Linked only when the room's project has a
 *    GitHub repo to resolve it against, so a bare `#1` in prose about
 *    something else stays plain text.
 *
 * Deliberately NOT recognised: commit shas and file paths. A sha is
 * indistinguishable from a short ticket id, and a path is only navigable
 * relative to a project checkout — linking either would mean guessing, and a
 * link that guesses wrong is worse than plain text.
 */

/** What kind of thing a reference names. */
export type ChatEntityKind = 'job' | 'task' | 'taskBranch' | 'taskShort' | 'project' | 'pullRequest';

/**
 * One thing a message names: its kind and the identifier itself — the task
 * id, the eight-hex short id, the PR number as written. Two primitives, so a
 * reference survives the trip through a hast property and back.
 */
export interface ChatEntityRef {
  kind: ChatEntityKind;
  value: string;
}

const CHAT_ENTITY_KINDS: ReadonlySet<string> = new Set<ChatEntityKind>([
  'job', 'task', 'taskBranch', 'taskShort', 'project', 'pullRequest',
]);

/** Narrow a value that has been through a DOM attribute back to a kind. */
export function isChatEntityKind(value: unknown): value is ChatEntityKind {
  return typeof value === 'string' && CHAT_ENTITY_KINDS.has(value);
}

/** A reference found in a string, with the exact span it occupies. */
export interface ChatEntityMatch extends ChatEntityRef {
  /** Index of the first character of the matched text. */
  start: number;
  /** Index just past the last character. */
  end: number;
  /** The matched text, verbatim — what the link renders as. */
  text: string;
}

/** A workspace id: `<prefix>_<16 alphanumerics>`. See `generateId`. */
const ID_BODY = '[A-Za-z0-9]{16}';

/**
 * Every shape, in one pass, so matches come out in document order and can
 * never overlap. Order inside the alternation is precedence: the explicit
 * forms are tried before the bare eight-hex word, so `ticket-e0000037` is a
 * ticket branch rather than the word `ticket` beside a loose hex token.
 *
 * Boundaries are hand-written rather than left to `\b`: `_` and `-` are word
 * characters to a regex, so `\b` would happily match inside `some_job_id` or
 * mid-way through a hyphenated slug.
 */
const ENTITY_RE = new RegExp(
  [
    `(?<jobId>job_${ID_BODY})`,
    `(?<taskId>todo_${ID_BODY})`,
    `(?<projectId>(?:proj|tank)_${ID_BODY})`,
    '(?<taskUuid>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})',
    // The branch slug, with the optional suffix a follow-up branch carries
    // (`ticket-e0000037-tabs`). The whole slug is the link's text; the short
    // id inside it is what resolves.
    '(?:ticket-(?<ticketBranch>[0-9a-f]{8})(?:-[A-Za-z0-9._-]+)?)',
    '(?<shortId>[0-9a-f]{8})',
    '#(?<prNumber>[1-9][0-9]{0,6})',
  ].join('|'),
  'g',
);

/** Characters that may sit directly beside a match — anything but an identifier character. */
const BOUNDARY_OK = /[^A-Za-z0-9_-]/;

/**
 * A match is only a reference when it is a WHOLE token: `e0000037` inside
 * `xa56d85df9` or `deadbeef-cafe` is part of something else. The `-` in the
 * boundary set is what keeps a UUID or a `ticket-…` slug from being chopped
 * into pieces that each look like a short id.
 */
function isWholeToken(text: string, start: number, end: number): boolean {
  if (start > 0 && !BOUNDARY_OK.test(text[start - 1])) return false;
  if (end < text.length && !BOUNDARY_OK.test(text[end])) return false;
  return true;
}

/** Which named group fired, as a `ChatEntityRef`. */
function refOf(groups: Record<string, string | undefined>): ChatEntityRef | null {
  if (groups.jobId) return { kind: 'job', value: groups.jobId };
  if (groups.taskId) return { kind: 'task', value: groups.taskId };
  if (groups.projectId) return { kind: 'project', value: groups.projectId };
  if (groups.taskUuid) return { kind: 'task', value: groups.taskUuid };
  if (groups.ticketBranch) return { kind: 'taskBranch', value: groups.ticketBranch };
  if (groups.shortId) return { kind: 'taskShort', value: groups.shortId };
  if (groups.prNumber) return { kind: 'pullRequest', value: groups.prNumber };
  return null;
}

/**
 * Every reference in `text`, in document order and non-overlapping.
 *
 * Pure: it neither reads a store nor decides whether a reference resolves.
 */
export function scanChatEntities(text: string): ChatEntityMatch[] {
  if (!text) return [];
  const out: ChatEntityMatch[] = [];
  ENTITY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENTITY_RE.exec(text)) !== null) {
    const whole = match[0];
    const start = match.index;
    const end = start + whole.length;
    if (!isWholeToken(text, start, end)) continue;
    const ref = refOf(match.groups ?? {});
    if (ref) out.push({ ...ref, start, end, text: whole });
  }
  return out;
}

/** A run of `text` with the reference it carries, or none. */
export type ChatTextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'entity'; text: string; ref: ChatEntityRef };

/**
 * `text` cut into plain runs and reference runs, in order — the shape both
 * renderers consume. Text with no reference comes back as a single run, so a
 * caller can cheaply tell "nothing to link" from the result alone.
 */
export function splitChatEntities(text: string): ChatTextSegment[] {
  const matches = scanChatEntities(text);
  if (matches.length === 0) return text ? [{ kind: 'text', text }] : [];
  const out: ChatTextSegment[] = [];
  let last = 0;
  for (const m of matches) {
    if (m.start > last) out.push({ kind: 'text', text: text.slice(last, m.start) });
    out.push({ kind: 'entity', text: m.text, ref: { kind: m.kind, value: m.value } });
    last = m.end;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}
