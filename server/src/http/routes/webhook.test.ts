import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { agentEntities } from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../../workflow/service.js';
import { registerWebhookRoute, type RateLimiter } from './webhook.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

const SECRET_TOKEN = 'a'.repeat(32);

const wfDef: WorkflowDefinition = {
  nodes: [
    {
      id: 'tw',
      type: 'trigger',
      position: { x: 0, y: 0 },
      data: { kind: 'webhook', secretToken: SECRET_TOKEN },
    },
    { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [{ id: 'e', source: 'tw', target: 'a' }],
};

let app: Hono;
let workflowSvc: WorkflowService;
let triggerRouter: { fireWebhook: ReturnType<typeof vi.fn> };
let rateLimit: RateLimiter;
let agentId: string;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  agentId = ids.agentEntity();
  db.insert(agentEntities).values({
    id: agentId,
    serverId: 'srv_t',
    name: 't',
    sortOrder: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as any).run();

  workflowSvc = new WorkflowService(db);
  workflowSvc.saveForAgent(agentId, wfDef);

  triggerRouter = { fireWebhook: vi.fn(async () => 'wrun_x') };
  rateLimit = { hit: vi.fn(() => true) };

  const agentEntitiesSvc = {
    get: vi.fn(() => ({ id: agentId, serverId: 'srv_t', name: 't' })),
  } as any;
  const jobService = { create: vi.fn(() => ({ id: 'job_eph' })) } as any;

  app = new Hono();
  registerWebhookRoute(app, {
    workflowSvc,
    triggerRouter: triggerRouter as any,
    agentEntities: agentEntitiesSvc,
    jobService,
    rateLimit,
  });
});

async function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('webhook endpoint', () => {
  it('valid token + body fires webhook trigger', async () => {
    const res = await post(
      `/api/workflows/${agentId}/webhook/${SECRET_TOKEN}`,
      { event: 'pinged' },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.runId).toBe('wrun_x');
    expect(triggerRouter.fireWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId,
        triggerNodeId: 'tw',
        body: { event: 'pinged' },
      }),
    );
  });

  it('invalid token returns 401', async () => {
    const res = await post(
      `/api/workflows/${agentId}/webhook/wrong-token-xxxxxxxxxxxxxxxxxxxxxxx`,
      {},
    );
    expect(res.status).toBe(401);
  });

  it('rejects oversized body (>1MB)', async () => {
    const big = JSON.stringify({ data: 'x'.repeat(2 * 1024 * 1024) });
    const res = await post(`/api/workflows/${agentId}/webhook/${SECRET_TOKEN}`, big);
    expect(res.status).toBe(413);
  });

  it('rejects __proto__ pollution', async () => {
    // Craft JSON with __proto__ key without actually polluting the prototype
    const raw = '{"__proto__":{"polluted":true}}';
    const res = await app.request(`/api/workflows/${agentId}/webhook/${SECRET_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw,
    });
    expect(res.status).toBe(400);
  });

  it('rejects nested constructor key', async () => {
    const res = await post(
      `/api/workflows/${agentId}/webhook/${SECRET_TOKEN}`,
      { wrap: { constructor: { evil: 1 } } },
    );
    expect(res.status).toBe(400);
  });

  it('rate limit returns 429', async () => {
    const limitedRateLimit: RateLimiter = { hit: vi.fn(() => false) };
    const agentEntitiesSvc = {
      get: vi.fn(() => ({ id: agentId, serverId: 'srv_t', name: 't' })),
    } as any;
    const jobService = { create: vi.fn(() => ({ id: 'job_eph' })) } as any;
    const limitedApp = new Hono();
    registerWebhookRoute(limitedApp, {
      workflowSvc,
      triggerRouter: triggerRouter as any,
      agentEntities: agentEntitiesSvc,
      jobService,
      rateLimit: limitedRateLimit,
    });
    const res = await limitedApp.request(`/api/workflows/${agentId}/webhook/${SECRET_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(429);
  });

  it('returns 404 if no workflow exists for agent', async () => {
    const otherAgent = ids.agentEntity();
    getDb().insert(agentEntities).values({
      id: otherAgent,
      serverId: 'srv_t',
      name: 'b',
      sortOrder: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any).run();
    const res = await post(`/api/workflows/${otherAgent}/webhook/${SECRET_TOKEN}`, {});
    expect(res.status).toBe(404);
  });

  it('strips authorization + x-runhq headers from forwarded headers', async () => {
    await post(
      `/api/workflows/${agentId}/webhook/${SECRET_TOKEN}`,
      { x: 1 },
      {
        authorization: 'Bearer secret',
        'x-runhq-internal': 'leak',
        'user-agent': 'test/1',
      },
    );
    const args = (triggerRouter.fireWebhook as any).mock.calls[0][0];
    expect(args.headers.authorization).toBeUndefined();
    expect(args.headers['x-runhq-internal']).toBeUndefined();
    expect(args.headers['user-agent']).toBe('test/1');
  });

  it('accepts empty body', async () => {
    const res = await app.request(`/api/workflows/${agentId}/webhook/${SECRET_TOKEN}`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
  });
});
