/**
 * Turn a "what would you like to build?" prompt into a project name + folder.
 *
 * The composer shows the result and lets the user overwrite it, so this is a
 * good-enough first guess, not an oracle — but the guess has to be good enough
 * that most people never touch it, or the field becomes one more thing standing
 * between "I have an idea" and "something is being built".
 *
 * The shape of these prompts is predictable: an optional request wrapper
 * ("can you build me…"), then a head noun phrase ("a habit tracker"), then the
 * detail ("with streaks and reminders", "that summarises standups"). The name
 * we want is the head noun phrase. So: strip the wrapper, cut at the first
 * boundary that starts the detail, title-case what's left.
 *
 * This is text normalization, not intent detection — nothing branches on the
 * words, they are only removed from the front of a label.
 */
import { slugifyFolderName } from '@runhq/server-protocol';

export interface DerivedProjectName {
  /** Human-facing project name, e.g. "Habit Tracker". */
  name: string;
  /** Filesystem slug for the project folder, e.g. "habit-tracker". */
  folderName: string;
}

/** Used when the prompt yields no usable words at all (emoji, punctuation, ""). */
export const FALLBACK_PROJECT_NAME = 'New Project';
export const FALLBACK_FOLDER_NAME = 'new-project';

/** Mirrors the 64-char cap `slugifyFolderName` applies. */
const MAX_SLUG_CHARS = 64;

/** How many words of the head noun phrase survive into the name. */
const MAX_NAME_WORDS = 5;
/** Hard cap so a run-on compound can't produce an unreadable tab label. */
const MAX_NAME_CHARS = 40;

/**
 * The request wrapper, stripped in stages rather than by one mega-pattern so
 * each stage can say what it is for — and so a verb that is ALSO a noun is
 * handled differently from one that isn't.
 *
 * Stage 1: a politeness / desire clause ("can you", "I'd like to"). Repeats,
 * because people stack them ("can you please…").
 */
const POLITENESS_RE = /^\s*(?:i(?:'d|\u2019d| would)? (?:like|want)(?: to)?|i need|i wanna|can you|could you|would you|please|help me|let'?s|lets|we need|i(?:'m|\u2019m| am) trying to)\s+/i;

/**
 * Stage 2: a verb that is essentially never the head noun of a project name.
 * Safe to strip whether or not an article follows ("make coffee tracker").
 */
const STRONG_VERB_RE = /^\s*(?:build|create|make|develop|implement|scaffold|generate|bootstrap|spin\s?up|set\s?up)\b\s*(?:me\b\s*)?/i;

/**
 * Stage 3: a verb that is ALSO a common noun — "design system" and "code
 * review tool" are things, not requests. Stripped only when an article proves
 * it is being used as a verb ("design a landing page").
 */
const WEAK_VERB_RE = /^\s*(?:design|code|write|start|produce|do)\b\s+(?=(?:a|an|the|my|some)\b)/i;

/** Stage 4: a bare leading article, incl. prompts that skip the verb entirely. */
const LEADING_ARTICLE_RE = /^\s*(?:a|an|the|my|some)\b\s*/i;

/** Strip the request wrapper from the front of a prompt, leaving the subject. */
function stripRequestWrapper(text: string): string {
  let head = text;
  // Two clauses is as deep as real prompts stack ("can you please build me…");
  // the bound also makes the loop obviously terminating.
  for (let i = 0; i < 2; i++) {
    const stripped = head.replace(POLITENESS_RE, '');
    if (stripped === head) break;
    head = stripped;
  }
  const afterStrong = head.replace(STRONG_VERB_RE, '');
  head = afterStrong === head ? head.replace(WEAK_VERB_RE, '') : afterStrong;
  return head.replace(LEADING_ARTICLE_RE, '');
}

/**
 * Where the head noun phrase ends and the detail begins. Matched as whole words
 * so "Withings dashboard" isn't cut at "With", and ordered irrelevantly — the
 * earliest match in the string wins, not the earliest in this list.
 */
const DETAIL_BOUNDARY_RE = /\b(?:that|which|where|who|with|without|for|to|using|use|in|on|so|and|but|from|like|based)\b/i;

/** Sentence/clause punctuation also ends the head noun phrase. */
const PUNCTUATION_BOUNDARY_RE = /[,;:.!?()\[\]{}"“”\/\\\n\r]/;

/**
 * Words that carry no information at the END of a name. Trimmed only while
 * something more specific survives them — "Habit Tracker" beats "Habit Tracker
 * App", but "Todo App" beats a bare "Todo", so the trim stops at two words.
 */
const TRAILING_NOISE = new Set(['app', 'application', 'site', 'website', 'project', 'thing', 'tool', 'a', 'an', 'the', 'my', 'some', 'of', 'is', 'it']);

/** Small words that stay lowercase unless they lead the name. */
const LOWERCASE_WORDS = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'vs']);

/**
 * Title-case a single word, PRESERVING words the user already capitalised
 * themselves — "Slack", "SaaS" and "iOS" are how they are because someone typed
 * them that way, and lowercasing them to re-capitalise would destroy that.
 */
function titleCaseWord(word: string, isFirst: boolean): string {
  if (/[A-Z]/.test(word)) return word;
  if (!isFirst && LOWERCASE_WORDS.has(word)) return word;
  return word.charAt(0).toUpperCase() + word.slice(1);
}

export function deriveProjectName(prompt: string): DerivedProjectName {
  // Only the first line matters: a multi-line prompt puts the summary first and
  // the requirements underneath.
  const firstLine = (prompt ?? '').split('\n')[0] ?? '';

  let head = stripRequestWrapper(firstLine);

  // Cut at whichever boundary comes first — punctuation or a detail word.
  const punctuationAt = head.search(PUNCTUATION_BOUNDARY_RE);
  const detailMatch = head.match(DETAIL_BOUNDARY_RE);
  const detailAt = detailMatch?.index ?? -1;
  const cutAt = [punctuationAt, detailAt].filter((i) => i >= 0).sort((a, b) => a - b)[0];
  if (cutAt !== undefined) head = head.slice(0, cutAt);

  let words = head
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}+#'’-]/gu, ''))
    .filter(Boolean)
    .slice(0, MAX_NAME_WORDS);

  while (words.length > 2 && TRAILING_NOISE.has(words[words.length - 1].toLowerCase())) {
    words.pop();
  }

  let name = words.map((w, i) => titleCaseWord(w, i === 0)).join(' ');
  if (name.length > MAX_NAME_CHARS) {
    // Cut on a word boundary so the name never ends mid-word.
    name = name.slice(0, MAX_NAME_CHARS).replace(/\s+\S*$/, '').trim();
  }

  if (!name) return { name: FALLBACK_PROJECT_NAME, folderName: FALLBACK_FOLDER_NAME };

  // The two halves fall back INDEPENDENTLY. `slugifyFolderName` keeps only
  // [a-z0-9_-], so any wholly non-Latin prompt — Korean, Arabic, Japanese —
  // slugifies to nothing. Discarding the name too would hand every such user
  // "New Project" even though a perfectly good name was derived; only the
  // folder, which has to be filesystem-safe, needs the ASCII fallback.
  const folderName = slugifyFolderName(name) || FALLBACK_FOLDER_NAME;
  return { name, folderName };
}

/**
 * A folder slug that no existing project has already claimed.
 *
 * `POST /tanks` joins the slug onto the projects base dir and `mkdir -p`s it —
 * so two projects that slugify the same would share ONE directory, and the
 * second build would start on top of the first one's files. Auto-derived names
 * collide far more readily than hand-typed ones ("a todo app" twice is a normal
 * thing for a person to do), so the launcher resolves the collision here rather
 * than discovering it as mixed-up source files later.
 */
export function uniqueFolderName(base: string, taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const t of taken) {
    const slug = slugifyFolderName(t);
    if (slug) used.add(slug);
  }
  const seed = slugifyFolderName(base) || FALLBACK_FOLDER_NAME;
  if (!used.has(seed)) return seed;

  // `slugifyFolderName` caps at 64 chars, so appending to a seed that is
  // ALREADY at the cap truncates the suffix straight back off and every
  // candidate collapses onto the taken seed — the loop would then hand back
  // the very directory it is trying to avoid. Trim the stem first so the
  // suffix always survives.
  const stem = (suffix: string) => slugifyFolderName(seed.slice(0, MAX_SLUG_CHARS - suffix.length - 1));
  for (let n = 2; n < 1000; n++) {
    const suffix = String(n);
    const candidate = slugifyFolderName(`${stem(suffix)}-${suffix}`);
    if (candidate && !used.has(candidate)) return candidate;
  }
  // 998 same-named projects is not a real workspace; fall back to something
  // unguessably unique rather than returning a slug we know is taken.
  const rand = Math.random().toString(36).slice(2, 8);
  return slugifyFolderName(`${stem(rand)}-${rand}`) || FALLBACK_FOLDER_NAME;
}

/** The folder-name basename of a project's `startingFolder`, for collision checks. */
export function folderSlugOf(startingFolder: string | null | undefined): string {
  if (!startingFolder) return '';
  const parts = startingFolder.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}
