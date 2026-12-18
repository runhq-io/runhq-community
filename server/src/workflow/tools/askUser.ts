/**
 * ask_user — agent's primitive for blocking clarifying questions.
 *
 * Reuses chatPoster.post + activeLoop.awaitNextUserMessage — the same
 * pause/resume pattern modifyWorkflowTool.ts uses for destructive-op
 * confirmation. Simpler though: no token-issue/resume dance, single
 * blocking call.
 *
 * Flow:
 *   1. Post the question to the job's chat channel.
 *   2. Await the next user message via activeLoop.awaitNextUserMessage.
 *   3. Return { userReply, question } on reply.
 *   4. Return { error } on timeout, missing chat surface, or empty input.
 *
 * Tool description explicitly scopes usage: ONE focused question per
 * call (or a structured `questions[]` batch), NOT for
 * permission/confirmation (modify_workflow handles destructive-op
 * approval), NOT when the answer is in the workflow_topology block
 * (read first, ask second).
 */

import { randomBytes } from 'crypto';

const MAX_QUESTION_LEN = 2000;

/** One entry in a structured multi-question batch. */
export interface AskUserQuestion {
  /** Stable identifier for the question; generated server-side if absent. */
  id?: string;
  /** The question text shown to the user. */
  text: string;
  /**
   * When present, the wizard renders these as clickable pills (single-select
   * by default, or multi-select when `multiSelect` is true).
   */
  options?: string[];
  /** When true, multiple pills can be selected before advancing. */
  multiSelect?: boolean;
}

export interface AskUserInput {
  question: string;
  /**
   * Optional supporting reason for the question — surfaced under the
   * posted question as an italic paragraph so the user has the why
   * alongside the what. Kept separate from `question` so the question
   * itself stays a focused one-liner.
   *
   * Name matches the runtime tool schema in
   * packages/runtime/src/tools.ts (`reason`), which is what the LLM
   * actually emits. Previously this field was named `context` and was
   * silently always undefined in production.
   */
  reason?: string;
  /**
   * Optional set of suggested replies. When present, the posted chat
   * message carries a `choiceRequest` metadata blob that the chat UI
   * renders as clickable option buttons (the same path the legacy
   * ask_choice tool uses). The user can still type a custom reply; the
   * loop resumes on whichever message arrives first.
   */
  options?: string[];
  /**
   * Optional structured batch of multiple questions. When present, the
   * chat renders a one-at-a-time wizard (Back / Next / Submit) instead
   * of the single-question choice UI. The user submits all answers in
   * one message; the agent receives them as bulleted text.
   *
   * Cap of 6 questions enforced server-side to prevent runaway prompts.
   * When absent, the existing single-question / options path applies.
   */
  questions?: AskUserQuestion[];
}

export interface AskUserCtx {
  jobId: string;
  runId: string;
  agentId: string | null;
  /**
   * Posts the question into the job's backing chat channel. When the job
   * has no chat surface (headless cron/webhook without a channelId), this
   * is undefined and the handler returns an error before any side effects.
   *
   * Optional `metadata` arg lets the question carry a `choiceRequest` blob
   * (rendered as clickable option buttons in chat) when the agent provides
   * `options`.
   */
  chatPoster?: { post(args: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }): boolean };
  /**
   * Active-loop handle from the workflow engine. `awaitNextUserMessage`
   * is the same primitive `modifyWorkflowTool` uses for destructive-op
   * confirmation — it resolves with the next chat message the user posts
   * to this job, or rejects only when the run is aborted. There is no
   * silent timeout: a question to the user blocks until the user
   * actually answers, or until the user explicitly stops the run.
   */
  activeLoop?: { awaitNextUserMessage(jobId: string): Promise<string> };
}

/**
 * Tool metadata for the workflow-context `ask_user` tool. Kept colocated
 * with the handler so the LLM-visible contract and the server-side
 * binding live in one file — Option B registration in ServerToolExecutor
 * dispatches by name, not by re-importing this object, so this is
 * primarily for documentation + unit-test introspection.
 */
export const askUserTool = {
  name: 'ask_user',
  description:
    'Ask the user one focused clarifying question and wait for their reply. ' +
    'Use when the request is genuinely ambiguous in a way that branches the work, ' +
    'or when the next action is irreversible. ALWAYS provide `options` when you can ' +
    'enumerate the plausible answers — clickable buttons in chat beat free-form typing. ' +
    'ONE question per call — do not stack multiple questions into `question`. ' +
    'When you have multiple consequential uncertainties, pass them ALL via the ' +
    'structured `questions` array on a single `ask_user` call (one question per ' +
    'array entry, with `options` when the choice is enumerable) — the chat renders ' +
    'these as a one-at-a-time wizard. Do NOT concatenate multiple questions into ' +
    'the prose `question` field. ' +
    'The call blocks until the user replies in chat; you receive { userReply } back. ' +
    'Do NOT use this for permission/confirmation (modify_workflow handles that for ' +
    'destructive ops). Do NOT use this when the answer is already visible in the ' +
    'workflow_topology block — read first, ask second.',
  inputSchema: {
    type: 'object' as const,
    required: ['question'],
    properties: {
      question: { type: 'string', minLength: 1, maxLength: 500 },
      options: { type: 'array', items: { type: 'string' }, maxItems: 5 },
      reason: { type: 'string', maxLength: 1500 },
      questions: {
        type: 'array',
        description:
          'Structured batch of multiple questions rendered as a one-at-a-time wizard in chat. ' +
          'Use instead of concatenating sub-questions into the prose `question` field. ' +
          'Max 6 entries.',
        minItems: 1,
        maxItems: 6,
        items: {
          type: 'object',
          required: ['text'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 64, description: 'Optional stable identifier; generated if absent.' },
            text: { type: 'string', minLength: 1, maxLength: 500, description: 'The question to show the user.' },
            options: {
              type: 'array',
              items: { type: 'string', minLength: 1, maxLength: 120 },
              maxItems: 8,
              description: 'Clickable pill options. Provide whenever the answer is enumerable.',
            },
            multiSelect: { type: 'boolean', description: 'When true, multiple options can be selected before advancing.' },
          },
        },
      },
    },
  },
};

export async function handleAskUser(input: AskUserInput, ctx: AskUserCtx): Promise<unknown> {
  const question = (input.question ?? '').trim();
  if (!question) return { error: 'question is empty or missing' };

  if (!ctx.chatPoster || !ctx.activeLoop?.awaitNextUserMessage) {
    return { error: 'no active loop / no chat surface — this job cannot accept clarifying questions' };
  }

  // ── Structural enforcement: reject prose with multiple questions ──────────
  // When the model writes multiple distinct questions into the prose `question`
  // field instead of using the `questions[]` array, reject immediately so the
  // model retries with the wizard contract.
  //
  // Heuristic but conservative — only fires when the prose clearly has more
  // than one question (>=2 `?` marks), OR when a numbered-list pattern is
  // present alongside at least one `?` (catches "1. X? 2. Y?" forms). A
  // single focused question with a trailing `?` is always accepted.
  //
  // Only applies when no structured `questions[]` was provided — if the model
  // used the batch path correctly we never reach this check.
  if (!input.questions || input.questions.length === 0) {
    const q = question; // already trimmed above
    const qmarks = (q.match(/\?/g) ?? []).length;
    const numbered = /(?:^|\n|\s)[1-9]\.\s/.test(q);
    if (qmarks >= 2 || (numbered && qmarks >= 1)) {
      return {
        success: false,
        error:
          'ask_user prose contains multiple questions. Use the structured `questions` ' +
          'array (one entry per question) instead — the chat renders it as a one-at-a-time ' +
          'wizard. Keep the prose `question` as a brief intro (one sentence, no list, no `?`).',
      };
    }
  }

  // Build the visible question message + render metadata (options →
  // choiceRequest, questions[] → questionsBatch wizard). Shared with the
  // legacy ServerToolExecutor fallback (buildAskUserMessage) so BOTH ask_user
  // transports render the identical question UI — the engine-less design loop
  // (post + await) and the legacy run-incapable runner (post + waitingForUser
  // pause). Before this was shared, the legacy path posted nothing at all.
  const built = buildAskUserMessage(input);
  if ('error' in built) return { error: built.error };

  const posted = ctx.chatPoster.post({
    jobId: ctx.jobId,
    agentId: ctx.agentId,
    message: built.message,
    ...(built.metadata ? { metadata: built.metadata } : {}),
  });
  // chatPoster.post returns false when the job has no backing channel
  // (headless cron/webhook jobs have chatPoster wired but no channelId).
  // Without this check we'd block forever on awaitNextUserMessage waiting
  // for a message that can never arrive. Same pattern modifyWorkflowTool uses.
  if (!posted) {
    return { error: 'no backing chat channel for this job — clarifying questions are not supported here' };
  }

  try {
    const reply = await ctx.activeLoop.awaitNextUserMessage(ctx.jobId);
    return { userReply: reply, question };
  } catch (err) {
    // The only paths that throw are run-abort and "another await already
    // pending" — both terminal for this tool call. There is no timeout.
    const m = err instanceof Error ? err.message : String(err);
    return { error: m };
  }
}

/**
 * Pure builder for the ask_user chat message + render metadata. No transport,
 * no awaiting — just validation + formatting. Shared by `handleAskUser` (design
 * loop) and `ServerToolExecutor`'s legacy fallback so the legacy path renders
 * the SAME question UI (options → choiceRequest buttons, questions[] →
 * questionsBatch wizard) instead of silently dropping the question.
 *
 * Returns `{ error }` for an empty question or a structured batch that
 * normalises to zero valid entries — callers MUST surface the error rather
 * than treat the call as a no-op success.
 */
export function buildAskUserMessage(
  input: AskUserInput,
): { message: string; metadata?: Record<string, unknown> } | { error: string } {
  const question = (input.question ?? '').trim();
  if (!question) return { error: 'question is empty or missing' };

  // ── Structured multi-question batch path ──────────────────────────────────
  // When the agent provided `questions[]`, build a `questionsBatch` metadata
  // blob that the chat renders as a one-at-a-time wizard.
  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  if (rawQuestions.length > 0) {
    // Normalise: cap at 6, fill missing ids, trim strings.
    const batchId = `qb_${randomBytes(8).toString('hex')}`;
    const questions = rawQuestions.slice(0, 6).map((q, i) => ({
      id: (q.id ?? '').trim() || `q${i}`,
      text: (q.text ?? '').trim().slice(0, 500),
      ...(Array.isArray(q.options) && q.options.length > 0
        ? {
            options: Array.from(
              new Set(q.options.map(o => String(o).trim()).filter(s => s.length > 0)),
            ).slice(0, 8),
          }
        : {}),
      ...(q.multiSelect ? { multiSelect: true } : {}),
    })).filter(q => q.text.length > 0);

    if (questions.length === 0) {
      return { error: 'questions array contained no valid entries' };
    }

    // Fallback prose for old UI paths: join texts.
    const fallbackText = questions.map((q, i) => `${i + 1}. ${q.text}`).join('\n');
    return {
      message: formatMessage(fallbackText, input.reason),
      metadata: { questionsBatch: { batchId, questions } },
    };
  }

  // ── Single-question path ──────────────────────────────────────────────────
  // Normalize options: drop empty strings, dedupe, cap at 5 (the UI renders
  // them as a horizontal button row — more than 5 becomes a wall of text).
  const options = Array.isArray(input.options)
    ? Array.from(new Set(input.options.map(o => String(o).trim()).filter(s => s.length > 0))).slice(0, 5)
    : [];

  const message = formatMessage(question, input.reason);

  // When the agent supplied options, attach a `choiceRequest` blob so the
  // chat UI renders clickable buttons (existing ToolAgentChat path used by
  // the legacy ask_choice tool). Clicking a button submits the option text
  // as a chat message, which wakes the suspended loop via
  // activeLoop.awaitNextUserMessage exactly as a typed reply would.
  if (options.length > 0) {
    return {
      message,
      metadata: {
        choiceRequest: {
          question,
          options,
          ...(input.reason ? { context: input.reason } : {}),
          allowCustom: true,
        },
      },
    };
  }
  return { message };
}

function formatMessage(question: string, reason?: string): string {
  const truncated = question.length > MAX_QUESTION_LEN
    ? question.slice(0, MAX_QUESTION_LEN - 3) + '...'
    : question;
  return reason && reason.trim().length > 0
    ? `❓ ${truncated}\n\n_${reason.trim()}_`
    : `❓ ${truncated}`;
}
