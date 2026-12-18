import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { CAPS } from '../../workflow/resourceCaps.js';
import { createEphemeralJob } from '../../workflow/ephemeralJob.js';
import type { TriggerRouter } from '../../workflow/triggerRouter.js';
import type { WorkflowService } from '../../workflow/service.js';
import type { AgentEntityService } from '../../services/AgentEntityService.js';
import type { JobService } from '../../services/JobService.js';

export interface RateLimiter {
  /** Returns false when the key has exceeded its rate limit. */
  hit(key: string): boolean;
}

export interface WebhookDeps {
  workflowSvc: WorkflowService;
  triggerRouter: TriggerRouter;
  agentEntities: AgentEntityService;
  jobService: JobService;
  rateLimit: RateLimiter;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerWebhookRoute(app: Hono<any>, deps: WebhookDeps): void {
  app.post('/api/workflows/:agentId/webhook/:secretToken', async (c) => {
    const agentId = c.req.param('agentId');
    const secretToken = c.req.param('secretToken');

    // Body size cap: read raw text first, check length, then parse JSON.
    const raw = await c.req.text();
    if (raw.length > CAPS.MAX_WEBHOOK_BODY_BYTES) {
      throw new HTTPException(413, { message: 'body too large' });
    }

    let body: unknown = {};
    if (raw.length > 0) {
      try {
        body = JSON.parse(raw);
      } catch {
        throw new HTTPException(400, { message: 'invalid JSON body' });
      }
      if (containsPrototypeKey(body)) {
        throw new HTTPException(400, { message: 'prototype-pollution payload rejected' });
      }
    }

    const wf = deps.workflowSvc.getForAgent(agentId);
    if (!wf) throw new HTTPException(404, { message: 'no workflow' });

    const trigger = wf.definition.nodes.find(
      n =>
        n.type === 'trigger' &&
        (n.data as { kind: string }).kind === 'webhook' &&
        tokenMatches((n.data as { secretToken?: string }).secretToken, secretToken),
    );
    if (!trigger) throw new HTTPException(401, { message: 'invalid token' });

    if (!deps.rateLimit.hit(`webhook:${agentId}:${trigger.id}`)) {
      throw new HTTPException(429, { message: 'rate limited' });
    }

    const agent = deps.agentEntities.get(agentId);
    if (!agent) throw new HTTPException(404, { message: 'agent not found' });

    // Forward headers, stripping internal and sensitive ones.
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      const k = key.toLowerCase();
      if (k.startsWith('x-runhq-')) return;
      if (k === 'authorization' || k === 'cookie') return;
      headers[k] = value;
    });

    const job = await createEphemeralJob({ jobService: deps.jobService }, {
      agentId,
      serverId: agent.serverId,
      label: `webhook · ${new Date().toISOString()}`,
    });

    const runId = await deps.triggerRouter.fireWebhook({
      jobId: job.id,
      agentId,
      triggerNodeId: trigger.id,
      body,
      headers,
    });
    return c.json({ ok: true, runId });
  });
}

/** The trigger's secret against the one in the URL, in constant time (digests: equal length whatever was sent). */
function tokenMatches(expected: string | undefined, given: string): boolean {
  if (!expected) return false;
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(expected), digest(given));
}

function containsPrototypeKey(v: unknown): boolean {
  if (v == null || typeof v !== 'object') return false;
  for (const k of Object.keys(v as object)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
    if (containsPrototypeKey((v as Record<string, unknown>)[k])) return true;
  }
  return false;
}
