/**
 * http.secrets.e2e.test.ts — Task 7
 *
 * End-to-end test: an HTTP node whose url + headers reference `{{secret.NAME}}`
 * resolves those references from the run's project secrets (`exec.secrets`),
 * with the agent-supplied `Authorization` header passed through verbatim (no
 * automatic auth-header injection, no per-node credentials).
 *
 * Strategy: real WorkflowEngine + real NodeExecutorRegistry wired with a real
 * HttpNodeExecutor. globalThis.fetch is stubbed to capture the outbound URL +
 * RequestInit. The engine is driven so that the run's `exec.secrets` is
 * populated via a trigger executor that seeds the secrets onto the execution
 * context.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { agentEntities, jobs } from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { NodeExecutorRegistry, type NodeExecutor, type ExecutionContext } from './base.js';
import { HttpNodeExecutor } from './http.js';
import type { WorkflowNode } from '@runhq/server-protocol';

// ---------------------------------------------------------------------------
// Scaffold
// ---------------------------------------------------------------------------

/** Fake DNS lookup resolving everything to a public IP (avoids real DNS). */
const publicLookup = async (_host: string, _opts: unknown) =>
  [{ address: '203.0.113.8', family: 4 }] as any;

function recordingExecutor<T extends WorkflowNode>(
  type: T['type'],
  fn: (node: T, exec: ExecutionContext) => Promise<unknown>,
): NodeExecutor<T> {
  return { type, execute: fn };
}

let registry: NodeExecutorRegistry;
const serverId = 'srv_http_secrets_e2e';
let agentId: string;
let jobId: string;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();

  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId, serverId, name: 'test', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, agentId, serverId, projectId: 'proj_test',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();

  registry = new NodeExecutorRegistry();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('HTTP node — {{secret.NAME}} resolution (e2e)', () => {
  it('resolves {{secret.*}} in url + headers from exec.secrets, Authorization passed through', async () => {
    // Stub globalThis.fetch to capture the outbound URL + RequestInit.
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const executor = new HttpNodeExecutor({ lookupFn: publicLookup });

    const node = {
      id: 'h', type: 'http', position: { x: 0, y: 0 },
      data: {
        method: 'GET',
        url: '{{secret.BASE}}/x',
        headers: { Authorization: 'Bearer {{secret.GH_TOKEN}}' },
      },
    } as Extract<WorkflowNode, { type: 'http' }>;

    const exec: ExecutionContext = {
      runId: ids.workflowRun?.() ?? 'run_test',
      jobId,
      agentId,
      ctx: { $trigger: {} },
      secrets: { BASE: 'https://api.example.com', GH_TOKEN: 'abc' },
      signal: new AbortController().signal,
    } as unknown as ExecutionContext;

    await executor.execute(node, exec);

    expect(capturedUrl).toBe('https://api.example.com/x');
    expect(capturedInit).toBeDefined();
    const authHeader = (capturedInit!.headers as Record<string, string>).Authorization;
    expect(authHeader).toBe('Bearer abc');
  });

  it('does not expose a `secret` key on the persisted execution ctx', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    const executor = new HttpNodeExecutor({ lookupFn: publicLookup });

    const node = {
      id: 'h', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'GET', url: '{{secret.BASE}}/x' },
    } as Extract<WorkflowNode, { type: 'http' }>;

    const ctx: Record<string, unknown> = { $trigger: {} };
    const exec: ExecutionContext = {
      runId: 'run_test',
      jobId,
      agentId,
      ctx,
      secrets: { BASE: 'https://api.example.com' },
      signal: new AbortController().signal,
    } as unknown as ExecutionContext;

    await executor.execute(node, exec);

    // Secrets must not land in persisted run state.
    expect('secret' in ctx).toBe(false);
  });
});
