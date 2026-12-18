/**
 * The CLI's interactive questions, as the chat surfaces render them.
 *
 * `AskUserQuestion` reaches the transcript like any other tool: an assistant
 * `tool_use` block carrying the questions, and later a `tool_result` saying
 * what the person did. Everything a surface needs to draw is therefore already
 * in the reducer's block list — this module turns those two halves into one
 * render model, so web and React Native cannot disagree about what a question
 * says or what was chosen.
 *
 * The one thing NOT derivable from the blocks is whether a question is still
 * *actionable*: a live process is blocked on it, waiting for an answer. That
 * is a property of this attachment, not of the conversation, and it arrives as
 * the `runhq:ask` / `runhq:ask_resolved` pair the reducer folds into
 * `state.openAsks`. A question replayed out of an old transcript therefore
 * never presents as answerable, which is the point: the process that asked it
 * is long gone.
 *
 * ## Reading the result back
 *
 * The CLI writes the outcome as prose, and that prose is the only durable
 * record of it — the transcript keeps the tool's ORIGINAL input, not the
 * answers, so a reload has nothing else to read. The wordings below are the
 * CLI's own, verified against 2.1.267 and pinned by the live contract test:
 *
 *   Your questions have been answered: "Q"="A", "Q2"="B,C". You can now …
 *   The user answered: "Q"="A". Read the answers carefully …
 *   The user responded: <free text>
 *   The user did not answer the questions.
 *   "Q"=(no option selected)
 *
 * A multi-select answer is the chosen labels joined with commas, so it is
 * split back against the question's own option list rather than on every
 * comma — a label may legitimately contain one.
 */

import type { ClaudeToolCall } from './reducer';

/** The CLI's interactive-question tool. */
export const CLAUDE_QUESTION_TOOL = 'AskUserQuestion';

export interface ClaudeQuestionOption {
  label: string;
  /** One line of context under the label, when the model wrote one. */
  description: string | null;
}

export interface ClaudeQuestion {
  /** The full question, as asked. */
  question: string;
  /** The model's own short label for it ("Colour"), when it gave one. */
  header: string | null;
  /** True when more than one option may be chosen. */
  multiSelect: boolean;
  options: ClaudeQuestionOption[];
}

export type ClaudeQuestionStatus =
  /** A live process is blocked on this question, waiting for this surface. */
  | 'open'
  /** The person answered — `answers` / `response` say how. */
  | 'answered'
  /** It ended without an answer: dismissed, interrupted, or never reached. */
  | 'unanswered';

export interface ClaudeQuestionCard {
  questions: ClaudeQuestion[];
  status: ClaudeQuestionStatus;
  /** Chosen labels per question text; only questions that got an answer appear. */
  answers: Record<string, string[]>;
  /** What the person typed instead of picking, when they did. */
  response: string | null;
  /** Why it ended unanswered, in a few words — null unless that is the status. */
  note: string | null;
}

function optionsFrom(raw: unknown): ClaudeQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ClaudeQuestionOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as { label?: unknown; description?: unknown };
    if (typeof o.label !== 'string' || !o.label) continue;
    out.push({
      label: o.label,
      description: typeof o.description === 'string' && o.description.trim() ? o.description : null,
    });
  }
  return out;
}

/**
 * The questions in an `AskUserQuestion` call, or null when the tool is
 * something else (or its input never arrived — a `tool_use` block streams in
 * pieces, so an empty input is "not yet", not "malformed").
 */
export function claudeQuestionsFromTool(tool: ClaudeToolCall): ClaudeQuestion[] | null {
  if (tool.name !== CLAUDE_QUESTION_TOOL) return null;
  const input = tool.input as { questions?: unknown } | null | undefined;
  if (!input || typeof input !== 'object' || !Array.isArray(input.questions)) return null;
  const out: ClaudeQuestion[] = [];
  for (const item of input.questions) {
    if (!item || typeof item !== 'object') continue;
    const q = item as { question?: unknown; header?: unknown; multiSelect?: unknown; options?: unknown };
    if (typeof q.question !== 'string' || !q.question) continue;
    out.push({
      question: q.question,
      header: typeof q.header === 'string' && q.header.trim() ? q.header : null,
      multiSelect: q.multiSelect === true,
      options: optionsFrom(q.options),
    });
  }
  return out.length > 0 ? out : null;
}

/** `"Q"="A"` / `"Q"=(no option selected)` pairs, in the CLI's own wording. */
const ANSWER_PAIR = /"([^"]*)"=(?:"([^"]*)"|\(no option selected\))/g;

/** The free-text branch: the person typed instead of picking. */
const RESPONDED = /^The user responded:\s*([\s\S]+)$/;
/** The follow-up branch also quotes what they wrote alongside their picks. */
const ALSO_WROTE = /They also wrote:\s*"([\s\S]*?)"\./;

/**
 * Split a recorded answer back into labels. A multi-select answer is the
 * chosen labels joined with `,`, so the question's own options decide where
 * the joins are rather than a blind split.
 */
function splitAnswer(recorded: string, question: ClaudeQuestion | undefined): string[] {
  const labels = question?.options.map((o) => o.label) ?? [];
  if (labels.includes(recorded)) return [recorded];
  const parts = recorded.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1 && parts.every((p) => labels.includes(p))) return parts;
  return recorded ? [recorded] : [];
}

/**
 * Read the CLI's tool_result prose back into answers. Returns null when the
 * text is not a shape this knows — better a question shown as answered with
 * no detail than an invented answer.
 */
export function claudeAnswersFromResult(
  text: string,
  questions: ClaudeQuestion[],
): { answers: Record<string, string[]>; response: string | null } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const byText = new Map(questions.map((q) => [q.question, q]));

  const responded = trimmed.match(RESPONDED);
  if (responded) return { answers: {}, response: responded[1].trim() || null };

  const answers: Record<string, string[]> = {};
  ANSWER_PAIR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSWER_PAIR.exec(trimmed)) !== null) {
    const question = match[1];
    // The "(no option selected)" branch leaves group 2 undefined — the person
    // saw the question and skipped it, which is not an answer.
    if (match[2] === undefined) continue;
    if (!byText.has(question)) continue;
    const labels = splitAnswer(match[2], byText.get(question));
    if (labels.length > 0) answers[question] = labels;
  }
  const alsoWrote = trimmed.match(ALSO_WROTE);
  const response = alsoWrote?.[1].trim() || null;
  if (Object.keys(answers).length === 0 && !response) return null;
  return { answers, response };
}

/** A few words for a question that ended without one — never the CLI's paragraph. */
function unansweredNote(result: { content: string; isError: boolean } | undefined, open: boolean): string | null {
  if (open) return null;
  if (!result) return 'left unanswered';
  if (result.isError) return 'not answered';
  if (/did not answer/i.test(result.content)) return 'skipped';
  return 'not answered';
}

/**
 * One question call, ready to draw: what was asked, whether this surface can
 * still answer it, and what was chosen if it is settled.
 *
 * `open` is the caller's answer to "is a live process blocked on this?" — see
 * `ClaudeRenderState.openAsks`. Returns null for any other tool.
 */
export function claudeQuestionCard(tool: ClaudeToolCall, open: boolean): ClaudeQuestionCard | null {
  const questions = claudeQuestionsFromTool(tool);
  if (!questions) return null;
  const result = tool.result;
  // A result settles it, whatever this surface thinks: the CLI has moved on.
  if (!result && open) {
    return { questions, status: 'open', answers: {}, response: null, note: null };
  }
  const parsed = result && !result.isError ? claudeAnswersFromResult(result.content, questions) : null;
  if (parsed) {
    return { questions, status: 'answered', answers: parsed.answers, response: parsed.response, note: null };
  }
  return { questions, status: 'unanswered', answers: {}, response: null, note: unansweredNote(result, false) };
}

/**
 * A settled question in one muted line, in the same register as every other
 * tool call: what was chosen, `·`-separated, headers where the model gave them
 * because "Colour: Blue" reads and "What is your favourite colour?: Blue" does
 * not. Null when there is nothing worth a line.
 */
export function claudeQuestionSummary(card: ClaudeQuestionCard): string | null {
  const parts: string[] = [];
  for (const question of card.questions) {
    const chosen = card.answers[question.question];
    if (!chosen || chosen.length === 0) continue;
    parts.push(`${question.header ?? question.question}: ${chosen.join(', ')}`);
  }
  if (card.response) parts.push(`you replied “${card.response}”`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** How to head the question group: the model's headers, or a count. */
export function claudeQuestionHeading(card: ClaudeQuestionCard): string {
  return card.questions.length === 1 ? 'Asked a question' : `Asked ${card.questions.length} questions`;
}
