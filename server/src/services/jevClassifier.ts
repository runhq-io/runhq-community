/**
 * jevClassifier — the workspace's client for TypeSafe Jev, a typed-decision
 * classifier reached through the cloud API's metered `/api/typesafe/systemone`
 * proxy (the workspace never holds the TypeSafe key).
 *
 * Use it in place of a Claude call whose answer is a DECISION — pick one of N,
 * yes/no, rate on a scale — rather than prose. Jev answers every question in
 * one parallel pass in ~100–400 ms, with calibrated probabilities, and cannot
 * return malformed output. It cannot write text.
 *
 *   - `choice` — pick one of up to 255 labelled options
 *   - `noul`   — probability (0..1) the statement holds
 *   - `score`  — probability-weighted value over 2–10 ordered levels
 *
 * Questions are evaluated in isolation against the same `state`: keep each
 * one a single well-scoped judgment and combine the answers in code.
 * https://docs.typesafe.ai/concepts/how-to-build-with-system-one
 */

import type { ClaudeCallContext } from '@runhq/server-runtime';
import { buildProxyHeaders } from './claudeProxyHeaders.js';
import { parseClaudeProxyError, logClaudeProxyError } from './claudeProxyErrors.js';

/** Text or structured JSON — Jev reads either. */
export type JevText = string | Record<string, unknown> | unknown[];

export interface JevChoiceQuestion<O extends string = string> {
  type: 'choice';
  instructions: JevText;
  /** Option label → what it means (null when the label says it all). */
  criteria: Record<O, JevText | null>;
}

export interface JevNoulQuestion {
  type: 'noul';
  instructions: JevText;
  criteria?: { true?: JevText; false?: JevText };
}

export interface JevScoreQuestion {
  type: 'score';
  instructions: JevText;
  /** Ordered levels, lowest first (2–10). */
  criteria: JevText[];
}

export type JevQuestion = JevChoiceQuestion | JevNoulQuestion | JevScoreQuestion;

export interface JevChoiceAnswer<O extends string = string> {
  type: 'choice';
  choice: O;
  probabilities: Record<O, number>;
  /** 0..1, from the distribution's spread — see docs.typesafe.ai/confidence. */
  confidence: number;
}
export interface JevNoulAnswer { type: 'noul'; noul: number }
export interface JevScoreAnswer { type: 'score'; score: number; probabilities: number[]; confidence: number }

/** The answer type each question produces. */
export type JevAnswerFor<Q> =
  Q extends JevChoiceQuestion<infer O> ? JevChoiceAnswer<O> :
  Q extends JevNoulQuestion ? JevNoulAnswer :
  Q extends JevScoreQuestion ? JevScoreAnswer :
  never;

/**
 * A question map. A key may be present-but-undefined so callers can include a
 * question conditionally (`...(cond ? { q } : {})`); its answer is optional.
 */
export type JevQuestions = { [id: string]: JevQuestion | undefined };

export type JevAnswers<Qs extends JevQuestions> = { [K in keyof Qs]: JevAnswerFor<NonNullable<Qs[K]>> };

export interface JevResult<Qs extends JevQuestions> {
  /** Versioned model that answered (e.g. `jev-1.13.0`). */
  model: string;
  answers: JevAnswers<Qs>;
}

export interface JevDeps {
  /** Resolved API base URL (config.apiUrl ?? config.cloudApiUrl). */
  apiEndpoint: string | undefined;
  /** Bearer for the cloud proxy (optional in local dev). */
  getAuthToken?: () => string | undefined;
}

/** Jev answers in well under a second; past this the caller's fallback wins. */
const JEV_TIMEOUT_MS = 5_000;

/** Define a choice question with its option labels typed for the answer. */
export function choice<O extends string>(instructions: JevText, criteria: Record<O, JevText | null>): JevChoiceQuestion<O> {
  return { type: 'choice', instructions, criteria };
}

export function noul(instructions: JevText, criteria?: { true?: JevText; false?: JevText }): JevNoulQuestion {
  return criteria ? { type: 'noul', instructions, criteria } : { type: 'noul', instructions };
}

export function score(instructions: JevText, criteria: JevText[]): JevScoreQuestion {
  return { type: 'score', instructions, criteria };
}

/**
 * Ask Jev the given questions about `state`.
 *
 * Returns null — after logging why — when no API is configured, the proxy
 * refuses (billing, misconfiguration, rate limit) or the call fails: every
 * caller is a fast-path decision with a sensible default, so it falls back
 * rather than throws. An answer missing or mistyped for any question asked is
 * treated as a failure, so a non-null result is complete.
 */
export async function classifyWithJev<Qs extends JevQuestions>(
  state: JevText,
  questions: Qs,
  deps: JevDeps,
  context?: ClaudeCallContext,
): Promise<JevResult<Qs> | null> {
  if (!deps.apiEndpoint) return null;

  try {
    const proxyUrl = `${deps.apiEndpoint}/api/typesafe/systemone`;
    const response = await fetch(proxyUrl, {
      method: 'POST',
      headers: buildProxyHeaders(proxyUrl, deps.getAuthToken?.(), context),
      body: JSON.stringify({ state, questions }),
      signal: AbortSignal.timeout(JEV_TIMEOUT_MS),
    });

    if (!response.ok) {
      logClaudeProxyError('Jev', await parseClaudeProxyError(response));
      return null;
    }

    const data = (await response.json()) as { model?: unknown; answers?: Record<string, { type?: unknown }> };
    for (const [id, q] of Object.entries(questions)) {
      if (q && data.answers?.[id]?.type !== q.type) {
        console.warn(`[jevClassifier] response lacks a ${q.type} answer for "${id}"`);
        return null;
      }
    }
    return { model: String(data.model ?? ''), answers: data.answers as JevAnswers<Qs> };
  } catch (err) {
    console.warn('[jevClassifier] call failed:', err);
    return null;
  }
}
