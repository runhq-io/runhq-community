/**
 * Similar-ticket ranking for the Community store: the same corpus-adaptive
 * idf-coverage ranking as the cloud's lexical arm (be embeddingCore.lexicalRank)
 * and the workspace's own fallback (widgetChatToolHandlers.searchTicketsByQuery),
 * so a query finds the same tickets in either edition.
 *
 *   - Words are lower-cased ASCII alphanumeric runs of length ≥ 2.
 *   - Each query word weighs idf = ln(1 + n / (df + 1)) over the n tickets in
 *     scope: a word in nearly every ticket weighs almost nothing, a rare one a
 *     lot. No stopword list: the corpus decides what is generic.
 *   - A ticket is kept iff the weight it covers is ≥ `minCoverage` of the
 *     query's total (0.34 — the visitor-facing precision bar), and ranked by
 *     covered weight.
 *
 * What differs is scale: the cloud ranks a bounded window of the 500 newest
 * tickets in process and reports `lexicalTruncated` when there were more.
 * Here FTS5 (`local_task_search`) finds every ticket in scope sharing at least
 * one query word, and since a ticket containing a word is necessarily such a
 * candidate, document frequencies counted over the candidates ARE the corpus
 * frequencies. The ranking therefore covers the whole scope, and is never
 * truncated.
 */

/** The cloud's precision bar for a lexical match shown to a visitor. */
export const LEXICAL_MIN_COVERAGE = 0.34;

/** Lowercase alphanumeric word tokens, length ≥ 2 (drops single-char noise). */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 2);
}

/** A ticket's indexed text: its distinct words, space-separated (what `local_task_search.terms` holds). */
export function searchTerms(title: string, description: string | null | undefined): string {
  return [...new Set(tokenize(`${title} ${description ?? ''}`))].join(' ');
}

/** An FTS5 query matching any of `words` (each a quoted [a-z0-9]+ token, so nothing in it is syntax). */
export function anyWordMatch(words: string[]): string {
  return words.map((w) => `"${w}"`).join(' OR ');
}

export interface RankCandidate {
  id: string;
  /** The ticket's indexed words (see {@link searchTerms}). */
  terms: string;
}

export interface RankedCandidate {
  id: string;
  /** Covered idf weight (rank key). */
  score: number;
  /** score / the query's total weight, in [0, 1]. */
  coverage: number;
}

/**
 * Rank `candidates` (every ticket in scope sharing a query word) against the
 * query's distinct `words`, `n` being the number of tickets in scope.
 */
export function rankByCoverage(
  candidates: RankCandidate[],
  words: string[],
  n: number,
  minCoverage: number = LEXICAL_MIN_COVERAGE,
): RankedCandidate[] {
  if (words.length === 0 || candidates.length === 0 || n <= 0) return [];
  const docs = candidates.map((c) => ({ id: c.id, words: new Set(c.terms.split(' ')) }));
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const w of words) if (doc.words.has(w)) df.set(w, (df.get(w) ?? 0) + 1);
  }
  const idf = (w: string): number => Math.log(1 + n / ((df.get(w) ?? 0) + 1));
  const queryMass = words.reduce((sum, w) => sum + idf(w), 0);
  if (queryMass <= 0) return [];
  return docs
    .map(({ id, words: docWords }) => {
      const score = words.reduce((sum, w) => (docWords.has(w) ? sum + idf(w) : sum), 0);
      return { id, score, coverage: score / queryMass };
    })
    .filter((r) => r.coverage >= minCoverage);
}
