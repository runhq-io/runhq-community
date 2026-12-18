/**
 * Typed decisions from the server's model: the same question map the Jev
 * classifier takes (`jevClassifier.ts`: choice / noul / score), answered by
 * one structured call instead.
 *
 * Jev lives behind RunHQ's metered proxy, so a workspace whose plan has no
 * RunHQ AI cannot ask it. This asks whatever the router routes to — there, the
 * coder CLI the owner signed in. The answers are plain decisions (a label, a
 * yes/no, a level): a general model reports no calibrated distribution, so
 * none is invented — callers that need Jev's probabilities ask Jev.
 */
import type { ClaudeCallContext } from '@runhq/server-runtime';
import type { JevQuestion, JevQuestions, JevText } from '../jevClassifier.js';
import type { ServerModel } from './ModelProvider.js';

/** What one question decides: a choice's label, a noul's yes/no, a score's level (0 = lowest). */
export type DecisionFor<Q> =
  Q extends { type: 'choice'; criteria: Record<infer O, unknown> } ? O :
  Q extends { type: 'noul' } ? boolean :
  Q extends { type: 'score' } ? number :
  never;

export type Decisions<Qs extends JevQuestions> = { [K in keyof Qs]: DecisionFor<NonNullable<Qs[K]>> };

const DECISION_TIMEOUT_MS = 15_000;

const asText = (value: JevText | null | undefined): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** The JSON Schema property that holds `question`'s answer; its description is the question. */
function propertyFor(question: JevQuestion): Record<string, unknown> {
  const instructions = asText(question.instructions);
  if (question.type === 'choice') {
    const options = Object.entries(question.criteria as Record<string, JevText | null>);
    const meanings = options.map(([label, meaning]) => (meaning === null ? `- ${label}` : `- ${label}: ${asText(meaning)}`)).join('\n');
    return { type: 'string', enum: options.map(([label]) => label), description: `${instructions}\nOptions:\n${meanings}` };
  }
  if (question.type === 'noul') {
    const criteria = [
      question.criteria?.true !== undefined ? `true: ${asText(question.criteria.true)}` : null,
      question.criteria?.false !== undefined ? `false: ${asText(question.criteria.false)}` : null,
    ].filter(Boolean).join('\n');
    return { type: 'boolean', description: criteria ? `${instructions}\n${criteria}` : instructions };
  }
  const levels = question.criteria.map((level, i) => `${i}: ${asText(level)}`).join('\n');
  return { type: 'integer', minimum: 0, maximum: question.criteria.length - 1, description: `${instructions}\nLevels, lowest first:\n${levels}` };
}

/** Whether `value` is an answer `question` allows. The model was held to the schema; checked anyway. */
function isAnswerTo(question: JevQuestion, value: unknown): boolean {
  if (question.type === 'choice') return typeof value === 'string' && Object.hasOwn(question.criteria, value);
  if (question.type === 'noul') return typeof value === 'boolean';
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < question.criteria.length;
}

/**
 * Ask the model the given questions about `state`. Null — after the router
 * logged why — when there was no usable answer to every question asked: the
 * same contract as `classifyWithJev`, for the same fast-path callers.
 */
export async function decideWithModel<Qs extends JevQuestions>(
  state: JevText,
  questions: Qs,
  model: ServerModel,
  context?: ClaudeCallContext,
): Promise<Decisions<Qs> | null> {
  const asked = Object.entries(questions).filter((entry): entry is [string, JevQuestion] => entry[1] !== undefined);
  if (asked.length === 0) return {} as Decisions<Qs>;
  let answer: Record<string, unknown>;
  try {
    answer = await model.structured({
      role: 'routing',
      caller: 'Decision',
      system: 'You make routing decisions about the given state. Answer every question by calling submit_decisions, choosing only among the options each question gives.',
      user: asText(state),
      tool: {
        name: 'submit_decisions',
        description: 'Submit the answer to every question.',
        input_schema: {
          type: 'object',
          required: asked.map(([id]) => id),
          properties: Object.fromEntries(asked.map(([id, question]) => [id, propertyFor(question)])),
        },
      },
      maxTokens: 512,
      timeoutMs: DECISION_TIMEOUT_MS,
      ...(context ? { context } : {}),
    });
  } catch {
    return null;
  }
  for (const [id, question] of asked) {
    if (!isAnswerTo(question, answer[id])) {
      console.warn(`[decideWithModel] the answer lacks a valid ${question.type} for "${id}"`);
      return null;
    }
  }
  return answer as Decisions<Qs>;
}
