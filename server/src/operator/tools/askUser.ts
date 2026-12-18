import { z } from 'zod';
import {
  QUESTION_MAX_LEN,
  QUESTION_MAX_OPTIONS,
} from '../OperatorQuestionService.js';
import type {
  OperatorTool,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

/**
 * Zod schema for `ask_user` input. Length / count caps mirror the constants
 * on {@link OperatorQuestionService} (`QUESTION_MAX_LEN`,
 * `QUESTION_MAX_OPTIONS`) so the model receives a structured `invalid_input`
 * at the tool boundary rather than a generic `internal` from the service.
 * Whitespace-only prompts and empty option strings are rejected here as well
 * so callers see a predictable rejection without round-tripping the DB.
 */
const askUserSchema = z
  .object({
    question: z
      .string()
      .min(1, 'question must be a non-empty string')
      .max(
        QUESTION_MAX_LEN,
        `question exceeds maximum length of ${QUESTION_MAX_LEN} characters`,
      )
      .refine(
        (s) => s.trim().length > 0,
        'question must be a non-empty string',
      ),
    options: z
      .array(
        z
          .string()
          .min(1, 'every option must be a non-empty string')
          .refine(
            (s) => s.trim().length > 0,
            'every option must be a non-empty string',
          ),
      )
      .max(
        QUESTION_MAX_OPTIONS,
        `options exceeds maximum count of ${QUESTION_MAX_OPTIONS}`,
      )
      .optional(),
    multiselect: z.boolean().optional(),
    blocking: z.boolean().optional(),
  })
  .strict();

/**
 * Operator tool definition for `ask_user` (M8 D15).
 *
 * Records a structured operator → user question via
 * {@link OperatorQuestionService} (which posts the `question_card` chat
 * message and persists the row) and returns the `awaiting_user` sentinel so
 * the caller (OperatorService — Task 13) can drive the phase-machine
 * transition into `awaiting_user` and suspend the agent stream. The tool
 * itself deliberately does **not** transition the phase or pause the loop:
 * that orchestration is the caller's job, and keeping the tool a pure
 * "record + return sentinel" surface keeps phase-machine evolution
 * (Task 12) decoupled from tool semantics.
 *
 * Invariants enforced by the underlying service:
 *  - At most one `pending` question per turn — a second `ask_user` in the
 *    same turn rejects with the service's error, which surfaces here as
 *    `question_already_pending`.
 *  - Past-TTL pending rows expire lazily on answer; the tool itself does
 *    not care about TTL — it only writes.
 */
const definition: ToolDefinition = {
  name: 'ask_user',
  description:
    'Ask the user a structured clarifying question and pause the turn. Use for ambiguity, irreversible-action confirmation, or branching where guessing risks user trust. Posts a `question_card` chat message and suspends the turn until the user answers (or the question expires). Only one pending question per turn — call it deliberately.',
  input_schema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        minLength: 1,
        maxLength: QUESTION_MAX_LEN,
        description:
          'Human-readable question to ask the user. Trimmed; must be non-empty after trim.',
      } as Record<string, unknown>,
      options: {
        type: 'array',
        items: {
          type: 'string',
          minLength: 1,
          description:
            'A non-empty option string. Trimmed; must be non-empty after trim.',
        },
        maxItems: QUESTION_MAX_OPTIONS,
        description:
          'Optional list of answer choices (≤20). If omitted, the question is free-text.',
      } as Record<string, unknown>,
      multiselect: {
        type: 'boolean',
        description:
          'When true, the user may select multiple options. Requires `options` to be meaningful. Defaults to false.',
      } as Record<string, unknown>,
      blocking: {
        type: 'boolean',
        description:
          'When true (default), the turn pauses until the question is answered or expires. Reserved for future non-blocking variants; tools today always pause.',
      } as Record<string, unknown>,
    },
    required: ['question'],
  },
};

export interface AskUserArgs {
  question: string;
  options?: string[];
  multiselect?: boolean;
  blocking?: boolean;
}

export interface AskUserResult {
  status: 'awaiting_user';
  questionId: string;
}

export const askUserTool: OperatorTool<AskUserArgs, AskUserResult> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(
      ctx.callerId,
      ctx.channelId,
      'interact_agent',
    );
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = askUserSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: parsed.error.flatten() };
    }
    if (!services.questions) {
      return {
        ok: false,
        error: 'tool_not_wired',
        details: 'questions service missing',
      };
    }

    try {
      const question = await services.questions.createQuestion({
        turnId: ctx.turnId,
        channelId: ctx.channelId,
        question: parsed.data.question,
        options: parsed.data.options,
        multiselect: parsed.data.multiselect ?? false,
        blocking: parsed.data.blocking ?? true,
      });
      return {
        ok: true,
        result: {
          status: 'awaiting_user' as const,
          questionId: question.id,
        } satisfies AskUserResult,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      // Distinguish the "another question is already pending for this turn"
      // invariant from generic validation errors so OperatorService (Task 13)
      // can react appropriately — re-prompting the model with structured
      // feedback rather than treating it as a hard failure.
      if (message.startsWith('a question is already pending for turn ')) {
        return {
          ok: false,
          error: 'question_already_pending',
          details: { message },
        };
      }
      return { ok: false, error: 'invalid_input', details: { message } };
    }
  },
};
