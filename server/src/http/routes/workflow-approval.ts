/**
 * Workflow destructive-op approval route.
 *
 * `POST /api/workflow-approvals/:token` records an explicit human decision for
 * a destructive `modify_workflow` batch that is currently blocked on the
 * server. The token is opaque and server-issued (see
 * `PendingApprovalStore.issue`); the body carries the decision:
 *
 *   { "decision": "approve" }
 *   { "decision": "reject", "reason": "use X instead" }
 *
 * Returns:
 *   200 { success: true }                    — decision recorded
 *   400 { success: false, error }            — malformed body / bad decision
 *   404 { success: false, error }            — unknown / already-resolved /
 *                                              timed-out token
 *
 * The endpoint is not permission-gated on a specific channel: the token itself
 * is the unguessable capability (18 random bytes) — except over a private
 * browser job, whose approvals are its member's alone (`privacy`); and the
 * route is mounted under the `/api` sub-app which already applies the bearer
 * auth middleware. This mirrors the operator approval endpoints, which gate on
 * the approval id similarly.
 */

import { Hono } from 'hono';
import type { Variables } from './deps.js';
import type { PendingApprovalStore } from '../../workflow/destructiveOpApproval.js';
import { ONLY_ITS_MEMBER, type JobActGuard } from '../../services/privacy/JobPrivacy.js';

export interface WorkflowApprovalRoutesDeps {
  approvalStore: PendingApprovalStore;
  /**
   * A token is a capability, but not over a private browser job (services/privacy/JobPrivacy.ts): approving or rejecting
   * what changes its workflow is acting on it, its member's alone, whoever holds the token. Absent: nothing is private.
   */
  privacy?: JobActGuard;
}

export function createWorkflowApprovalRoutes(
  deps: WorkflowApprovalRoutesDeps,
): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();

  app.post('/workflow-approvals/:token', async (c) => {
    const token = c.req.param('token');
    if (!token) {
      return c.json({ success: false, error: 'token required' }, 400);
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'invalid JSON body' }, 400);
    }

    const decision = (body as { decision?: unknown } | null)?.decision;
    if (decision !== 'approve' && decision !== 'reject') {
      return c.json(
        { success: false, error: "decision must be 'approve' or 'reject'" },
        400,
      );
    }

    const rawReason = (body as { reason?: unknown }).reason;
    const reason = typeof rawReason === 'string' ? rawReason : undefined;

    const jobId = deps.approvalStore.jobOf(token);
    if (jobId && deps.privacy && !deps.privacy.canAct(c.get('userId'), jobId, 'act')) {
      return c.json({ success: false, error: ONLY_ITS_MEMBER, code: 'job_private' }, 403);
    }

    const ok = deps.approvalStore.resolve(token, decision, reason);
    if (!ok) {
      return c.json(
        { success: false, error: 'unknown or already-resolved approval token' },
        404,
      );
    }

    return c.json({ success: true });
  });

  return app;
}
