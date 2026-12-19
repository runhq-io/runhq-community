/**
 * Operator HTTP routes (M6, extended in M8).
 *
 * Owns the user-facing endpoints for the Operator subsystem (`OperatorService`)
 * — currently:
 *
 *   POST  /operator/approvals/:id/approve   (M6 — Approval Card "Approve")
 *   POST  /operator/approvals/:id/reject    (M6 — Approval Card "Reject")
 *   POST  /operator/questions/:id/answer    (M8 D15 — QuestionCard "Submit")
 *   PATCH /operator/summaries/:id           (M8 D14 — SummaryPin "Save")
 *   GET   /operator/channels/:id/state      (M8 D20 — active-goal hydration)
 *
 * All endpoints authenticate the requester, require `interact_agent` on the
 * row's owning channel, transition the underlying DB row, and trigger a
 * resume call on `OperatorService` as a fire-and-forget side effect so the
 * HTTP response stays fast. Failures inside the resume path are surfaced to
 * the user via the operator's own chat-message-posting path, never as 5xx
 * here.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Config } from '../../config.js';
import type { RoleService } from '../../services/RoleService.js';
import type { OperatorApprovalService } from '../../operator/approvalService.js';
import { ApprovalNotPendingError, ApprovalNotFoundError } from '../../operator/approvalService.js';
import type { OperatorService } from '../../operator/OperatorService.js';
import type { OperatorQuestionService } from '../../operator/OperatorQuestionService.js';
import {
  QuestionAlreadyResolvedError,
  QuestionExpiredError,
  QuestionNotFoundError,
} from '../../operator/OperatorQuestionService.js';
import type { OperatorMemoryService } from '../../operator/OperatorMemoryService.js';
import { SummaryNotFoundError } from '../../operator/OperatorMemoryService.js';
import type { ActiveGoalService } from '../../operator/ActiveGoalService.js';
import { createPermissionHelpers } from './deps.js';
import type { Variables } from './deps.js';

export interface OperatorRoutesDeps {
  config: Config;
  roleService: RoleService;
  approvalService: OperatorApprovalService;
  operatorService: OperatorService;
  /**
   * Optional — only present when the operator subsystem is wired (i.e. an
   * Anthropic API key is configured). The `/operator/channels/:id/state`
   * route is silently 404-ed when this is undefined.
   */
  activeGoalService?: ActiveGoalService;
  /**
   * M8 D15 — owns the lifecycle of `operator_user_questions` rows. Optional
   * because the route module is also instantiated in tests that exercise
   * only the M6 approval routes; production wiring (server.ts) supplies it
   * whenever the operator subsystem is enabled. Requests to the
   * `POST /operator/questions/:id/answer` route return 503 when this is
   * undefined so the absence is visible rather than misreported as 404.
   */
  questionService?: OperatorQuestionService;
  /**
   * M8 D14 — owns the lifecycle of `operator_summaries` rows. Optional with
   * the same rationale as `questionService`: present in production when the
   * operator subsystem is wired, omitted in lightweight unit tests. Requests
   * to the `PATCH /operator/summaries/:id` route return 503 when this is
   * undefined so the absence is visible rather than misreported as 404.
   */
  memory?: OperatorMemoryService;
}

/**
 * Zod schema for `POST /operator/questions/:id/answer` request bodies.
 * Accepts either a single string (single-select) or an array of strings
 * (multi-select); the service performs the deeper shape/option check
 * against the persisted question row.
 */
const answerQuestionBodySchema = z.object({
  answer: z.union([z.string(), z.array(z.string())]),
});

/**
 * Maximum length (in characters) of an edited summary payload. Mirrors the
 * conservative cap used by `OperatorMemoryService.maybeCompact` outputs:
 * compacted summaries are short by construction (a paragraph or two), so a
 * 10 000-char ceiling leaves headroom for verbose pinned context without
 * accepting obvious paste-attacks. The store-side row has no fixed length
 * limit so the validation lives entirely at the edge.
 */
const SUMMARY_TEXT_MAX_LEN = 10_000;

/**
 * Zod schema for `PATCH /operator/summaries/:id` request bodies. Requires a
 * non-empty `summaryText` — clearing a summary should be expressed as a
 * fresh auto-compaction, not a write of empty string.
 */
const editSummaryBodySchema = z.object({
  summaryText: z.string().min(1).max(SUMMARY_TEXT_MAX_LEN),
});

export function createOperatorRoutes(deps: OperatorRoutesDeps): Hono<{ Variables: Variables }> {
  const {
    config,
    roleService,
    approvalService,
    operatorService,
    activeGoalService,
    questionService,
    memory,
  } = deps;
  const { requireChannelPermission } = createPermissionHelpers(config, roleService);
  const app = new Hono<{ Variables: Variables }>();

  /**
   * M8 D20: hydrate per-channel operator state (currently just the active
   * goal). Clients call this once on channel mount and then patch the
   * cache from `agent:active_goal` WS frames. Returns `{ activeGoal: null }`
   * when no goal is set so consumers don't have to special-case 404.
   */
  app.get('/operator/channels/:id/state', async (c) => {
    const channelId = c.req.param('id');
    const denied = requireChannelPermission(c, channelId, 'interact_agent');
    if (denied) {
      return c.json({ success: false, error: denied }, 403);
    }
    const activeGoal = activeGoalService?.get(channelId) ?? null;
    return c.json({ activeGoal });
  });

  app.post('/operator/approvals/:id/approve', async (c) => {
    const id = c.req.param('id');
    const approval = approvalService.getById(id);
    if (!approval) {
      return c.json({ success: false, error: 'Approval not found' }, 404);
    }
    const denied = requireChannelPermission(c, approval.channelId, 'interact_agent');
    if (denied) {
      return c.json({ success: false, error: denied }, 403);
    }
    const userId = c.get('userId');
    if (!userId) {
      return c.json({ success: false, error: 'authentication required' }, 401);
    }
    try {
      approvalService.approve(id, userId);
    } catch (err) {
      if (err instanceof ApprovalNotPendingError) {
        return c.json({ success: false, error: 'Approval not pending' }, 409);
      }
      if (err instanceof ApprovalNotFoundError) {
        return c.json({ success: false, error: 'Approval not found' }, 404);
      }
      throw err;
    }
    // Trigger resume asynchronously — do not block the HTTP response on
    // the patch-apply path. Any failure inside `resumeTurnAfterApproval`
    // is converted into a `system` chat message by the service itself,
    // so the user always sees an outcome even if this throws.
    void operatorService.resumeTurnAfterApproval(id).catch((err) => {
      console.error('[operator] resumeTurnAfterApproval error:', err);
    });
    return c.json({ ok: true });
  });

  app.post('/operator/approvals/:id/reject', async (c) => {
    const id = c.req.param('id');
    const approval = approvalService.getById(id);
    if (!approval) {
      return c.json({ success: false, error: 'Approval not found' }, 404);
    }
    const denied = requireChannelPermission(c, approval.channelId, 'interact_agent');
    if (denied) {
      return c.json({ success: false, error: denied }, 403);
    }
    const userId = c.get('userId');
    if (!userId) {
      return c.json({ success: false, error: 'authentication required' }, 401);
    }
    try {
      approvalService.reject(id, userId);
    } catch (err) {
      if (err instanceof ApprovalNotPendingError) {
        return c.json({ success: false, error: 'Approval not pending' }, 409);
      }
      if (err instanceof ApprovalNotFoundError) {
        return c.json({ success: false, error: 'Approval not found' }, 404);
      }
      throw err;
    }
    void operatorService.resumeTurnAfterApproval(id).catch((err) => {
      console.error('[operator] resumeTurnAfterApproval error:', err);
    });
    return c.json({ ok: true });
  });

  /**
   * M8 D15 — Resolve a pending operator → user question by recording the
   * user's answer on `operator_user_questions` and kicking off
   * {@link OperatorService.resumeTurn}, which re-enters the suspended
   * Anthropic loop with a synthesized `tool_result` for the original
   * `ask_user` invocation.
   *
   * Mirrors the approval-resolution endpoints above: permission check on
   * the question's owning channel, synchronous DB transition, fire-and-
   * forget resume call so the HTTP response is not blocked on a model
   * round-trip. Errors inside `resumeTurn` are caught and converted into
   * a `failed` turn + chat-system message by the OperatorService itself,
   * so the user always sees an outcome even if this throws.
   */
  app.post('/operator/questions/:id/answer', async (c) => {
    if (!questionService) {
      // The question subsystem is unwired (no Anthropic API key in this
      // build). Return 503 rather than 404 so the absence of the route is
      // distinguishable from an unknown question id.
      return c.json({ success: false, error: 'question subsystem unavailable' }, 503);
    }

    const id = c.req.param('id');
    const existing = questionService.getById(id);
    if (!existing) {
      return c.json({ success: false, error: 'Question not found' }, 404);
    }
    const denied = requireChannelPermission(c, existing.channelId, 'interact_agent');
    if (denied) {
      return c.json({ success: false, error: denied }, 403);
    }
    const userId = c.get('userId');
    if (!userId) {
      return c.json({ success: false, error: 'authentication required' }, 401);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'invalid JSON body' }, 400);
    }
    const parsed = answerQuestionBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { success: false, error: 'invalid body', details: z.flattenError(parsed.error) },
        400,
      );
    }

    let question;
    try {
      question = await questionService.answerQuestion(id, parsed.data.answer, userId);
    } catch (err) {
      if (err instanceof QuestionNotFoundError) {
        return c.json({ success: false, error: err.message }, 404);
      }
      if (err instanceof QuestionExpiredError || err instanceof QuestionAlreadyResolvedError) {
        return c.json({ success: false, error: err.message }, 409);
      }
      if (err instanceof Error) {
        // Validation errors from `answerQuestion` are thrown as plain
        // `Error` instances; map them to 400 to match the approval-route
        // error vocabulary (caller bug, not server bug).
        return c.json({ success: false, error: err.message }, 400);
      }
      throw err;
    }

    void operatorService.resumeTurn(question.turnId, { answer: parsed.data.answer }).catch((err) => {
      console.error('[operator] resumeTurn error:', err);
    });

    return c.json({ ok: true, question });
  });

  /**
   * M8 D14 — Allow the user to overwrite an Operator-generated summary. The
   * service flips `editedByUser=1` on the row so the auto-compactor backs
   * off (see {@link OperatorMemoryService.maybeCompact}: edited rows are
   * sticky until explicitly superseded), and patches the pinned card's
   * `summarySnapshot` metadata in place so every connected client re-renders
   * the new text without a refresh.
   *
   * Mirrors the question-answer endpoint above: permission check on the
   * row's owning channel, synchronous service call, no fire-and-forget
   * resume — editing a summary does not transition any in-flight turn.
   */
  app.patch('/operator/summaries/:id', async (c) => {
    if (!memory) {
      // The memory subsystem is unwired (no Anthropic API key in this
      // build). Return 503 rather than 404 so the absence of the route is
      // distinguishable from an unknown summary id.
      return c.json({ success: false, error: 'memory subsystem unavailable' }, 503);
    }

    const id = c.req.param('id');
    const existing = memory.getById(id);
    if (!existing) {
      return c.json({ success: false, error: 'Summary not found' }, 404);
    }
    const denied = requireChannelPermission(c, existing.channelId, 'interact_agent');
    if (denied) {
      return c.json({ success: false, error: denied }, 403);
    }
    const userId = c.get('userId');
    if (!userId) {
      return c.json({ success: false, error: 'authentication required' }, 401);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'invalid JSON body' }, 400);
    }
    const parsed = editSummaryBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { success: false, error: 'invalid body', details: z.flattenError(parsed.error) },
        400,
      );
    }

    let summary;
    try {
      summary = memory.markEditedByUser(id, parsed.data.summaryText);
    } catch (err) {
      if (err instanceof SummaryNotFoundError) {
        return c.json({ success: false, error: err.message }, 404);
      }
      throw err;
    }

    return c.json({ ok: true, summary });
  });

  return app;
}
