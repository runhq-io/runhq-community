/**
 * agenticFailure.test.ts — regression tests for the false-success bug.
 *
 * Regression: a rate-limited minute window
 * made every agentic node's loop die at turn 0 with
 * `terminalFailure: { code: 'agent_loop_error', message: 'Rate limit …' }`,
 * yet each step was recorded `completed` (first-edge fallback routing) and
 * the run finished `completed` having published nothing.
 *
 * Contract under test: an agentic executor whose loop ends with
 * `terminalFailure` THROWS, so the engine's per-step catch marks the step —
 * and the run — failed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { assertAgenticLoopCompleted, withProvidedOutput, buildProvideOutputTool, resolveAgenticInstructions } from './agenticBase.js';
import { HttpNodeExecutor } from './http.js';
import type { ExecutionContext } from './base.js';
import type { WorkflowNode } from '@runhq/server-protocol';

describe('assertAgenticLoopCompleted', () => {
  it('throws when the loop ended with a terminalFailure', () => {
    expect(() =>
      assertAgenticLoopCompleted(
        { terminalFailure: { code: 'agent_loop_error', message: 'Rate limit exceeded' } },
        'http',
      ),
    ).toThrow(/http node agent loop failed \(agent_loop_error\): Rate limit exceeded/);
  });

  it('does nothing when the loop ended normally', () => {
    expect(() => assertAgenticLoopCompleted({ terminalFailure: undefined }, 'terminal')).not.toThrow();
    expect(() => assertAgenticLoopCompleted({}, 'file')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Executor-level integration: a failed loop result propagates as a throw out
// of `execute`, exactly what the engine's per-step catch consumes.
// ---------------------------------------------------------------------------

function makeExec(): ExecutionContext {
  return {
    jobId: 'job_x',
    runId: 'run_x',
    agentId: null,
    ctx: {},
    signal: new AbortController().signal,
    emit: () => {},
    getOutgoingEdges: () => [],
  } as unknown as ExecutionContext;
}

describe('HttpNodeExecutor agentic mode — loop failure fails the step', () => {
  it('execute() rejects when the agent loop reports terminalFailure', async () => {
    const executor = new HttpNodeExecutor({
      resolveAgent: () => ({ id: 'a', name: 'a' }) as any,
      runAgent: async () => ({
        result: Promise.resolve({
          finalText: '',
          lastVisibleText: '',
          tokensConsumed: 0,
          toolCallCount: 0,
          failureCount: 1,
          chatPostedIncrementally: false,
          takenEdgeId: 'edge_1',
          fallback: 'first-edge',
          terminalFailure: { code: 'agent_loop_error', message: 'Rate limit exceeded - please wait' },
        }),
      }) as any,
    } as any);

    const node = {
      id: 'n1', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'POST', url: 'https://example.com', instructions: 'post the thing' },
    } as unknown as WorkflowNode;

    await expect(executor.execute(node as any, makeExec())).rejects.toThrow(
      /http node agent loop failed/,
    );
  });

  it('execute() resolves when the loop ends without terminalFailure', async () => {
    const executor = new HttpNodeExecutor({
      resolveAgent: () => ({ id: 'a', name: 'a' }) as any,
      runAgent: async () => ({
        result: Promise.resolve({
          finalText: 'done',
          lastVisibleText: 'done',
          tokensConsumed: 10,
          toolCallCount: 1,
          failureCount: 0,
          chatPostedIncrementally: false,
          takenEdgeId: 'edge_1',
        }),
      }) as any,
    } as any);

    const node = {
      id: 'n1', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'POST', url: 'https://example.com', instructions: 'post the thing' },
    } as unknown as WorkflowNode;

    await expect(executor.execute(node as any, makeExec())).resolves.toMatchObject({
      takenEdgeId: 'edge_1',
    });
  });
});

// ---------------------------------------------------------------------------
// Agentic http secrets: the node-scoped http_request tool substitutes
// {{secret.NAME}} in url/headers/body server-side, and the instructions
// disclose available secret NAMES (values never enter the conversation).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Structured-output channel: provide_output + withProvidedOutput let an
// agentic node expose downstream-referenceable fields, and the http node
// auto-captures its last response as `.status`/`.body` (deterministic-shape
// parity). Regression: an agentic GET node feeding `{{node.body}}` into a
// terminal command failed with `templating: unresolved reference`.
// ---------------------------------------------------------------------------

describe('agentic structured output', () => {
  it('withProvidedOutput exposes captured fields under reserved routing fields', () => {
    const out = withProvidedOutput(
      { takenEdgeId: 'e1', tokensConsumed: 5 },
      { body: [{ title: 'Hello world!' }], status: 200 },
      { title: 'My Post' },
    );
    expect(out.body).toEqual([{ title: 'Hello world!' }]);
    expect(out.status).toBe(200);
    expect(out.title).toBe('My Post');
    // Reserved fields win over any same-named agent key.
    expect(out.takenEdgeId).toBe('e1');
  });

  it('reserved routing fields cannot be shadowed by provide_output keys', () => {
    const out = withProvidedOutput(
      { takenEdgeId: 'real', terminalFailure: undefined },
      { takenEdgeId: 'spoofed', body: 'x' },
    );
    expect(out.takenEdgeId).toBe('real');
    expect(out.body).toBe('x');
  });

  it('provide_output tool validates and records the data', async () => {
    const capture = { value: null as Record<string, unknown> | null };
    const tool = buildProvideOutputTool(capture);
    const bad = await tool.handle({ data: 'not an object' });
    expect(bad.success).toBe(false);
    expect(capture.value).toBeNull();
    const ok = await tool.handle({ data: { title: 't', content: 'c' } });
    expect(ok.success).toBe(true);
    expect(capture.value).toEqual({ title: 't', content: 'c' });
  });

  it('http node auto-captures the last response as .body/.status for downstream templating', async () => {
    const realFetch = globalThis.fetch;
    try {
      let capturedTools: any[] = [];
      const executor = new HttpNodeExecutor({
        lookupFn: (async () => [{ address: '203.0.113.8', family: 4 }]) as any,
        resolveAgent: () => ({ id: 'a', name: 'a' }) as any,
        runAgent: async (args: any) => {
          capturedTools = args.additionalTools as any[];
          // Simulate the agent calling http_request once.
          const httpTool = capturedTools.find(t => t.definition.name === 'http_request');
          await httpTool.handle({ method: 'GET', url: 'https://example.com/wp-json/wp/v2/posts' });
          return {
            result: Promise.resolve({
              finalText: '', lastVisibleText: '', tokensConsumed: 0,
              toolCallCount: 1, failureCount: 0, chatPostedIncrementally: false,
              takenEdgeId: 'e1',
            }),
          } as any;
        },
      } as any);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify([{ title: { rendered: 'Hello world!' } }]), {
          status: 200, headers: { 'content-type': 'application/json' },
        })) as any;

      const node = {
        id: 'n1', type: 'http', position: { x: 0, y: 0 },
        data: { method: 'GET', url: 'https://example.com', instructions: 'fetch titles' },
      } as unknown as WorkflowNode;

      const out: any = await executor.execute(node as any, makeExec());
      expect(out.status).toBe(200);
      expect(out.body).toEqual([{ title: { rendered: 'Hello world!' } }]);
      expect(out.takenEdgeId).toBe('e1');
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// Instruction templating: agentic node instructions resolve {{node.field}}
// references but never inline Secret Variable VALUES into the prompt. Live
// repro: a node told to visit {{wnode_publish.postLink}} received the literal
// string and acted on it → SSRF "invalid URL".
// ---------------------------------------------------------------------------

describe('resolveAgenticInstructions', () => {
  const exec = {
    ctx: {
      wnode_publish: { postLink: 'https://wp.example/post-8/' },
      $job: { taskId: 'job_42' },
    },
  } as any;

  it('resolves upstream node + $job references', () => {
    const out = resolveAgenticInstructions(
      'Navigate to {{wnode_publish.postLink}} for task {{$job.taskId}}.',
      exec,
    );
    expect(out).toBe('Navigate to https://wp.example/post-8/ for task job_42.');
  });

  it('leaves {{secret.NAME}} as a literal placeholder (never inlines values)', () => {
    const out = resolveAgenticInstructions(
      'Log in with {{secret.WP_PASS}} then visit {{wnode_publish.postLink}}.',
      { ctx: { ...exec.ctx } } as any,
    );
    expect(out).toBe('Log in with {{secret.WP_PASS}} then visit https://wp.example/post-8/.');
  });

  it('is a no-op when there are no placeholders', () => {
    expect(resolveAgenticInstructions('plain text', exec)).toBe('plain text');
  });

  it('throws on a genuinely unresolved (non-secret) reference', () => {
    expect(() => resolveAgenticInstructions('go to {{wnode_missing.url}}', exec)).toThrow(/unresolved reference/);
  });
});

describe('HttpNodeExecutor agentic mode — secret access', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('substitutes {{secret.NAME}} in http_request args and discloses names in instructions', async () => {
    let capturedTools: any[] = [];
    let capturedInstructions = '';
    const executor = new HttpNodeExecutor({
      lookupFn: (async () => [{ address: '203.0.113.8', family: 4 }]) as any,
      resolveAgent: () => ({ id: 'a', name: 'a' }) as any,
      runAgent: async (args: any) => {
        capturedTools = args.additionalTools as any[];
        capturedInstructions = args.promptLayers.stepInstructions as string;
        return {
          result: Promise.resolve({
            finalText: '', lastVisibleText: '', tokensConsumed: 0,
            toolCallCount: 0, failureCount: 0, chatPostedIncrementally: false,
            takenEdgeId: null,
          }),
        } as any;
      },
    } as any);

    const node = {
      id: 'n1', type: 'http', position: { x: 0, y: 0 },
      data: { method: 'POST', url: 'https://example.com', instructions: 'publish it' },
    } as unknown as WorkflowNode;

    const exec = makeExec();
    (exec as any).secrets = { WP_BASIC_AUTH: 'dXNlcjpwYXNz' };

    await executor.execute(node as any, exec);

    // Instructions disclose the NAME, never the value.
    expect(capturedInstructions).toContain('{{secret.WP_BASIC_AUTH}}');
    expect(capturedInstructions).not.toContain('dXNlcjpwYXNz');

    // The tool handler substitutes the value into the outbound request.
    const tool = capturedTools.find(t => t.definition.name === 'http_request');
    expect(tool).toBeDefined();

    let captured: { url?: string; init?: RequestInit } = {};
    globalThis.fetch = (async (url: any, init: any) => {
      captured = { url: String(url), init };
      return new Response('ok', { status: 200 });
    }) as any;

    const result = await tool.handle({
      method: 'POST',
      url: 'https://example.com/wp-json/wp/v2/posts',
      headers: { Authorization: 'Basic {{secret.WP_BASIC_AUTH}}' },
      body: { note: 'auth={{secret.WP_BASIC_AUTH}}' },
    });

    expect(result.success).toBe(true);
    const sentHeaders = captured.init?.headers as Record<string, string>;
    expect(sentHeaders.Authorization).toBe('Basic dXNlcjpwYXNz');
    expect(String(captured.init?.body)).toContain('auth=dXNlcjpwYXNz');
  });
});
