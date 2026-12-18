/**
 * terminal.secretsFailClosed.test.ts
 *
 * Two fail-OPEN holes in the secret plumbing, both of which turn a failure to
 * deliver a secret into a command that runs ANYWAY, without it.
 *
 * 1. Injection failure is silent. `{{secret.NAME}}` compiles to a `${NAME}`
 *    shell expansion whose value comes from the environment injectEnv stages.
 *    If that staging fails (disk full, unwritable dataDir, session already
 *    gone), the shell never gets the variable — and an unset `${NAME}` expands
 *    to the EMPTY STRING. `gh auth login --with-token "${GH_TOKEN}"` then runs
 *    as `gh auth login --with-token ""`, i.e. unauthenticated, and the node
 *    reports success. A credential that cannot be delivered must abort the
 *    node, not silently degrade it.
 *
 * 2. A secret templated into an agentic node's `instructions` was resolved to
 *    its literal VALUE, which is then sent to the model as prompt text. The
 *    whole point of the env-injection design is that the value stays on the
 *    server; putting it in the LLM's context hands it to a component that can
 *    (and does) echo its reasoning into chat and the terminal. Instructions
 *    must reference the secret the same way the shell does: `$NAME`.
 */

import { describe, it, expect, vi } from 'vitest';
import { TerminalNodeExecutor } from './terminal.js';
import type { ExecutionContext } from './base.js';
import type { WorkflowNode } from '@runhq/server-protocol';

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;

const GH = 'ghp_SUPERSECRET_TOKEN_VALUE_1234567890';

function makeExec(secrets: Record<string, string>): ExecutionContext {
  return {
    runId: 'r1', jobId: 'j1', agentId: null,
    ctx: { $job: {} },
    signal: new AbortController().signal,
    emit: () => {},
    getOutgoingEdges: () => [],
    secrets,
  } as unknown as ExecutionContext;
}

describe('terminal node — secret delivery fails CLOSED', () => {
  it('aborts the node when a declared secret could not be injected into the shell', async () => {
    const written: string[] = [];
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: async () => ({ sessionId: 's1', created: false }),
        write: (_s: string, d: string) => { written.push(d); },
        // Staging failed — e.g. fs.writeFileSync threw, or the session is gone.
        injectEnv: () => false,
      },
      chatNotifier: { systemMessage: async () => {} },
    });

    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: {
        terminalId: 'terminal_1',
        command: 'gh auth login --with-token {{secret.GH_TOKEN}}',
        secrets: ['GH_TOKEN'],
      },
    } as TermNode;

    await expect(executor.execute(node, makeExec({ GH_TOKEN: GH })))
      .rejects.toThrow(/secret/i);

    // Critically: the command must NOT have been written to the PTY. Otherwise
    // it runs with ${GH_TOKEN} expanding to "" — silently unauthenticated.
    expect(written.join('\n')).not.toContain('gh auth login');
  });

  it('does not abort when the node declared no secrets (nothing to deliver)', async () => {
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: async () => ({ sessionId: 's1', created: false }),
        write: vi.fn(),
        injectEnv: () => false, // still "fails", but there was nothing to inject
      },
      chatNotifier: { systemMessage: async () => {} },
    });

    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: { terminalId: 'terminal_1', command: 'echo hi', secrets: [] },
    } as TermNode;

    await expect(executor.execute(node, makeExec({ GH_TOKEN: GH }))).resolves.toBeDefined();
  });

  it('never puts a raw secret value into the agent prompt — instructions get $NAME', async () => {
    const runAgent = vi.fn(async (args: any) => ({
      result: Promise.resolve({ takenEdgeId: null, routeReason: null, tokensConsumed: 0 }),
      _args: args,
    }));

    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: async () => ({ sessionId: 's1', created: false }),
        write: vi.fn(),
        injectEnv: () => true,
      },
      chatNotifier: { systemMessage: async () => {} },
      terminalManager: { getCleanLog: () => '' },
      runAgent: runAgent as any,
      resolveAgent: () => ({ id: 'a1' }) as any,
    });

    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: {
        terminalId: 'terminal_1',
        instructions: 'Authenticate using the token {{secret.GH_TOKEN}} and then push.',
        secrets: ['GH_TOKEN'],
      },
    } as TermNode;

    await executor.execute(node, makeExec({ GH_TOKEN: GH }));

    const sent = JSON.stringify(runAgent.mock.calls[0]?.[0] ?? {});
    expect(sent).not.toContain(GH);           // the value must never reach the model
    expect(sent).toContain('$GH_TOKEN');      // it references the env var instead
  });
});

describe('terminal node — a declared secret the project does not define', () => {
  it('aborts rather than let $NAME expand to an empty string', async () => {
    const written: string[] = [];
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: async () => ({ sessionId: 's1', created: false }),
        write: (_s: string, d: string) => { written.push(d); },
        injectEnv: () => true, // "succeeds" — there was simply nothing to inject
      },
      chatNotifier: { systemMessage: async () => {} },
    });

    // Declares GH_TOKEN (typo'd, say) but the project only defines GITHUB_TOKEN.
    // scopeSecrets drops it, injection is a no-op, and the command below uses the
    // direct `$GH_TOKEN` form we advertise to agents — which would expand to "".
    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: {
        terminalId: 'terminal_1',
        command: 'gh auth login --with-token "$GH_TOKEN"',
        secrets: ['GH_TOKEN'],
      },
    } as TermNode;

    await expect(executor.execute(node, makeExec({ GITHUB_TOKEN: 'abc' })))
      .rejects.toThrow(/GH_TOKEN/);
    expect(written.join('\n')).not.toContain('gh auth login');
  });
});

describe('terminal node — a partially-valid declaration stages NOTHING', () => {
  it('does not export the valid secret on its way to rejecting the missing one', async () => {
    const injected: Array<Record<string, string>> = [];
    const written: string[] = [];
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: async () => ({ sessionId: 's1', created: false }),
        write: (_s: string, d: string) => { written.push(d); },
        injectEnv: (_s: string, env: Record<string, string>) => { injected.push(env); return true; },
      },
      chatNotifier: { systemMessage: async () => {} },
    });

    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: { terminalId: 'terminal_1', command: 'echo hi', secrets: ['GOOD', 'MISSING'] },
    } as TermNode;

    await expect(executor.execute(node, makeExec({ GOOD: 'g' }))).rejects.toThrow(/MISSING/);

    // The check runs BEFORE injection, so GOOD is never staged or sourced —
    // the node fails without having touched the shell at all.
    expect(injected).toEqual([]);
    expect(written).toEqual([]);
  });
});

describe('terminal node — the live-message shim is not gated on secrets', () => {
  it('delivers a widget message even when data.secrets names a removed secret', async () => {
    // A legacy live-coder terminal node still lists a credential the project has
    // since deleted. The shim never reads the command, resolves a placeholder or
    // injects an env — failing it would drop a real user's message on the floor.
    const written: string[] = [];
    const executor = new TerminalNodeExecutor({
      sessionResolver: {
        resolveOrCreate: async () => ({ sessionId: 's1', created: false }),
        write: (_s: string, d: string) => { written.push(d); },
        injectEnv: () => true,
      },
      chatNotifier: { systemMessage: async () => {} },
      isCoderAlive: () => true,
    });

    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: {
        terminalId: 'terminal_1',
        command: 'claude',
        secrets: ['OLD_TOKEN'],          // no longer defined for the project
        liveCoder: { kind: 'claude' },
      },
    } as TermNode;

    const exec = {
      ...makeExec({}),                    // project defines NO secrets at all
      ctx: { $job: {}, $trigger: { kind: 'widget-message', message: 'hello there' } },
    } as unknown as ExecutionContext;

    const res = await executor.execute(node, exec) as { delivered?: boolean };
    expect(res.delivered).toBe(true);
    expect(written.join('\n')).toContain('hello there');
  });
});
