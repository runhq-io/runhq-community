/**
 * Approval gates over HTTP: the actions an
 * agent may only take once a person says yes — a host off the egress
 * allowlist, a deploy an assistant triggers, a protected push, a sandbox
 * escape — held in the server's approval queue (services/agentSafety/
 * approvalGate.ts) until someone answers here. Nobody answering before an
 * approval's `expiresAt` is a denial: gates fail closed.
 *
 *   GET  /agent-approvals?projectId=&jobId=   → { success, data: AgentApproval[] }  what the caller may answer
 *   POST /agent-approvals/:id  { decision }    → { success }                         allow | allowAlways | deny
 *
 * The WS event `agent-approvals:changed` (no payload) says the queue moved; a
 * client re-reads the list, which answers each reader only what they may
 * answer — so a private job's approval never reaches anyone else.
 *
 * Who may answer one: an approval for a job, whoever may drive that job (what
 * answering its coder's own approval card takes — `interact_agent` on the job,
 * never another member's private job); an approval for a project with no job
 * (a project terminal's network), whoever may manage projects; anything else,
 * an administrator. Routes are relative: mounted on the authenticated `/api`
 * sub-app.
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { AgentApproval } from '@runhq/server-protocol';
import type { ApprovalDecision, PendingApproval } from '../../services/agentSafety/approvalGate.js';
import { createPermissionHelpers, type RouteDeps, type Variables } from './deps.js';

export interface AgentApprovalRouteDeps {
  config: RouteDeps['config'];
  roleService: RouteDeps['roleService'];
  approvals: {
    list(filter?: { projectId?: string; jobId?: string }): PendingApproval[];
    answer(id: string, decision: ApprovalDecision): boolean;
  };
  jobs: { get(jobId: string): { channelId?: string | null } | null | undefined };
}

const answerSchema = z.object({ decision: z.enum(['allow', 'allowAlways', 'deny']) }).strict();

type Ctx = Context<{ Variables: Variables }>;

const wire = (a: PendingApproval): AgentApproval => ({
  id: a.id,
  kind: a.kind,
  projectId: a.projectId,
  jobId: a.jobId,
  subject: a.subject,
  summary: a.summary,
  ...(a.offerAlways !== undefined ? { offerAlways: a.offerAlways } : {}),
  createdAt: a.createdAt,
  expiresAt: a.expiresAt,
});

export function createAgentApprovalRoutes(deps: AgentApprovalRouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { requireJobPermission, requireServerPermission, requirePrivacy } = createPermissionHelpers(deps.config, deps.roleService);

  /** Null when the caller may answer `approval`, else why not. */
  const refusal = (c: Ctx, approval: PendingApproval): string | null => {
    if (approval.jobId) {
      return requirePrivacy(c, approval.jobId, 'act') ?? requireJobPermission(c, deps.jobs.get(approval.jobId), 'interact_agent');
    }
    if (approval.projectId) return requireServerPermission(c, 'manage_project');
    return requireServerPermission(c, 'administrator');
  };

  api.get('/agent-approvals', (c) => {
    const projectId = c.req.query('projectId') || undefined;
    const jobId = c.req.query('jobId') || undefined;
    const visible = deps.approvals
      .list({ ...(projectId ? { projectId } : {}), ...(jobId ? { jobId } : {}) })
      .filter((a) => refusal(c, a) === null);
    return c.json({ success: true, data: visible.map(wire) });
  });

  api.post('/agent-approvals/:id', async (c) => {
    const parsed = answerSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ success: false, error: 'Give the decision: allow, allowAlways or deny' }, 400);
    const id = c.req.param('id');
    const approval = deps.approvals.list().find((a) => a.id === id);
    // Unknown, or already settled (answered elsewhere, timed out, its job ended): the same answer for both, and for
    // one the caller may not see, so an id says nothing about approvals that are not theirs.
    if (!approval || refusal(c, approval) !== null) {
      return c.json({ success: false, error: 'That approval is no longer waiting' }, 404);
    }
    if (!deps.approvals.answer(id, parsed.data.decision)) {
      return c.json({ success: false, error: 'That approval is no longer waiting' }, 404);
    }
    return c.json({ success: true });
  });

  return api;
}
