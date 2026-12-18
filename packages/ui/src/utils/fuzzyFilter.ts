/**
 * fuzzyFilter — subsequence scoring for pickers: the review editor's Cmd/Ctrl+P
 * file switcher and the chat composer's `/` and `@` menus.
 *
 * Subsequence matching (VS Code's model): every query character must appear in
 * order, not necessarily adjacently, so `revtabs` finds `reviewEditor/ReviewTabs`.
 * Scoring favours matches a person would consider "the obvious one":
 *
 *  - characters in the basename beat characters in the directory
 *  - consecutive characters beat scattered ones
 *  - a character at a word boundary (`/`, `-`, `_`, `.`, camelCase hump) beats
 *    one mid-word
 *
 * The placement is chosen by a dynamic program, not by taking the first
 * occurrence of each character. Greedy leftmost matching can't see past its own
 * nose: for `rE` against `reviewEditor.ts` it would bind `e` to the `e` in
 * "review" and never reach the hump, scoring the file no better than an
 * unrelated one. The DP is O(len(query) × len(path)) over short strings.
 *
 * Pure and dependency-free so the ranking can be tested directly.
 */

export interface FuzzyResult<T> {
  item: T;
  score: number;
  /** Indices into the candidate string that matched, for highlighting. */
  matched: number[];
}

const BOUNDARY_BEFORE = /[/\\\-_. ]/;

/** Bonus for the first character of a path segment, word, or camelCase hump. */
const BOUNDARY_BONUS = 3;
/** Bonus for a character inside the basename rather than the directory part. */
const BASENAME_BONUS = 4;
/** Bonus for a character immediately after the previous match. */
const ADJACENCY_BONUS = 5;
/** Bonus for matching the query's own case exactly. */
const CASE_BONUS = 1;
/**
 * Extra bonus when an UPPERCASE query character lands on an uppercase text
 * character. Typing a capital is deliberate — `rE` means the hump in
 * `reviewEditor`, not the `e` two characters in — so this has to outweigh the
 * adjacency bonus the earlier lowercase `e` would otherwise collect.
 */
const UPPERCASE_INTENT_BONUS = 3;
/** Per-character penalty on the candidate's length, to prefer shorter paths. */
const LENGTH_PENALTY = 0.01;

const NO_MATCH = Number.NEGATIVE_INFINITY;

function isBoundary(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1];
  if (BOUNDARY_BEFORE.test(prev)) return true;
  // camelCase hump: lower/digit followed by upper.
  return /[a-z0-9]/.test(prev) && /[A-Z]/.test(text[i]);
}

/**
 * Score `text` against `query`. Returns null when the query is not a
 * subsequence of the text. An empty query matches everything with score 0.
 */
export function fuzzyScore(text: string, query: string): { score: number; matched: number[] } | null {
  if (query.length === 0) return { score: 0, matched: [] };
  if (query.length > text.length) return null;

  const n = text.length;
  const m = query.length;
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  // Everything after the last separator is the basename — matches there matter
  // more, because that is what people type.
  const baseStart = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\')) + 1;

  const caseScore = (ti: number, qi: number): number => {
    if (text[ti] !== query[qi]) return 0;
    return /[A-Z]/.test(query[qi]) ? CASE_BONUS + UPPERCASE_INTENT_BONUS : CASE_BONUS;
  };

  // Position-only part of a character's score (everything but adjacency).
  const base = (ti: number, qi: number): number =>
    1 +
    (ti >= baseStart ? BASENAME_BONUS : 0) +
    (isBoundary(text, ti) ? BOUNDARY_BONUS : 0) +
    caseScore(ti, qi);

  // best[qi][ti]  — best score for matching query[0..qi] with query[qi] AT ti.
  // prefix[qi][ti] — running max of best[qi][0..ti], so the next row can ask
  //                  "best way to have placed the previous character at or
  //                  before ti" in O(1).
  // from[qi][ti]   — the position the previous character took, for backtracking.
  let best = new Float64Array(n).fill(NO_MATCH);
  let prefix = new Float64Array(n).fill(NO_MATCH);
  const from: Int32Array[] = Array.from({ length: m }, () => new Int32Array(n).fill(-1));

  for (let qi = 0; qi < m; qi++) {
    const next = new Float64Array(n).fill(NO_MATCH);
    for (let ti = qi; ti < n; ti++) {
      if (lowerText[ti] !== lowerQuery[qi]) continue;
      if (qi === 0) {
        next[ti] = base(ti, qi);
        continue;
      }
      if (ti === 0) continue; // no room for a preceding character
      // Either the previous character sat immediately before us (adjacency
      // bonus), or anywhere earlier (best prefix). `prefix` already includes
      // best[qi-1][ti-1], so comparing against it covers both placements.
      const adjacent = best[ti - 1] === NO_MATCH ? NO_MATCH : best[ti - 1] + ADJACENCY_BONUS;
      const anywhere = prefix[ti - 1];
      if (adjacent === NO_MATCH && anywhere === NO_MATCH) continue;
      if (adjacent >= anywhere) {
        next[ti] = adjacent + base(ti, qi);
        from[qi][ti] = ti - 1;
      } else {
        next[ti] = anywhere + base(ti, qi);
        // Recover which position achieved the prefix max (walk back from ti-1).
        let at = ti - 1;
        while (at >= 0 && best[at] !== anywhere) at--;
        from[qi][ti] = at;
      }
    }
    best = next;
    prefix = new Float64Array(n);
    let run = NO_MATCH;
    for (let ti = 0; ti < n; ti++) {
      if (best[ti] > run) run = best[ti];
      prefix[ti] = run;
    }
    // The query cannot be placed at all — not a subsequence.
    if (run === NO_MATCH) return null;
  }

  // Best final placement of the last query character.
  let endAt = -1;
  let score = NO_MATCH;
  for (let ti = 0; ti < n; ti++) {
    if (best[ti] > score) {
      score = best[ti];
      endAt = ti;
    }
  }
  if (endAt === -1) return null;

  const matched: number[] = new Array(m);
  let at = endAt;
  for (let qi = m - 1; qi >= 0; qi--) {
    matched[qi] = at;
    at = from[qi][at];
  }

  // Prefer shorter candidates when the matched characters score the same — a
  // deep path that happens to contain the letters shouldn't outrank the file
  // actually named that.
  return { score: score - text.length * LENGTH_PENALTY, matched };
}

/**
 * Rank `items` against `query`, dropping non-matches. Ties keep the input order,
 * which for a changed-files list is the diff's own order.
 */
export function fuzzyFilter<T>(items: T[], query: string, key: (item: T) => string): FuzzyResult<T>[] {
  const out: FuzzyResult<T>[] = [];
  items.forEach((item) => {
    const hit = fuzzyScore(key(item), query);
    if (hit) out.push({ item, score: hit.score, matched: hit.matched });
  });
  // Stable sort (Array#sort is stable in every engine we target), so equal
  // scores preserve the original ordering.
  return out.sort((a, b) => b.score - a.score);
}
