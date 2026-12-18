/**
 * terminal.secrets.e2e.test.ts — Task 6
 *
 * The terminal executor makes the run's project Secret Variables (`exec.secrets`)
 * available to the shell BEFORE the command runs, and resolves `{{secret.NAME}}`
 * placeholders in the command from those same secrets — WITHOUT relying on any
 * per-node credential system.
 *
 * The values reach the shell via `injectEnv` (out-of-band), NOT by typing
 * `export NAME=value` into the PTY: a pty echoes its input, so typing a secret
 * publishes it to the terminal, the persisted scrollback and the clean log. The
 * command line therefore carries a `${NAME}` expansion, which the shell resolves
 * from the injected environment. See terminal.secretsNeverEchoed.test.ts for the
 * security invariant itself.
 *
 * Strategy: drive the deterministic path of TerminalNodeExecutor directly with
 * a fake sessionResolver that records every write()/injectEnv() call and a
 * hand-built ExecutionContext. The real templating path runs unmocked.
 */

import { describe, it, expect } from 'vitest';
import { TerminalNodeExecutor } from './terminal.js';
import type { ExecutionContext } from './base.js';
import type { WorkflowNode } from '@runhq/server-protocol';

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;

describe('terminal node — project secrets as env (e2e)', () => {
  it('injects exec.secrets into the shell and resolves {{secret.NAME}} in the command', async () => {
    const writtenChunks: Array<{ sessionId: string; data: string }> = [];
    const injected: Array<{ sessionId: string; env: Record<string, string> }> = [];
    const sessionResolver = {
      resolveOrCreate: async (_jobId: string, _terminalId: string) =>
        ({ sessionId: 's-secrets', created: false }),
      write: (sessionId: string, data: string) => { writtenChunks.push({ sessionId, data }); },
      injectEnv: (sessionId: string, env: Record<string, string>) => { injected.push({ sessionId, env }); return true; },
    };
    const chatNotifier = { systemMessage: async () => {} };

    const executor = new TerminalNodeExecutor({
      sessionResolver,
      chatNotifier,
    });

    const node: TermNode = {
      id: 'term',
      type: 'terminal',
      position: { x: 0, y: 0 },
      data: {
        terminalId: 'terminal_1',
        command: 'gh auth login --with-token {{secret.GH_TOKEN}}',
        // Secrets are deny-by-default: a terminal must declare what it uses.
        secrets: ['GH_TOKEN'],
      },
    } as TermNode;

    const emitted: string[] = [];
    const exec: ExecutionContext = {
      runId: 'run_secrets',
      jobId: 'job_secrets',
      agentId: null,
      ctx: { $job: {} },
      signal: new AbortController().signal,
      emit: (chunk: string) => { emitted.push(chunk); },
      getOutgoingEdges: () => [],
      // Engine provides secrets on the transient ExecutionContext only; `ctx`
      // deliberately carries no `secret` key (secrets must not land in
      // persisted run state — the executor merges them locally).
      secrets: { GH_TOKEN: 'abc' },
    };

    await executor.execute(node, exec);

    const allWritten = writtenChunks.map(c => c.data).join('\n');

    // (a) The secret reached the shell — out-of-band, with its real value.
    expect(injected).toEqual([{ sessionId: 's-secrets', env: { GH_TOKEN: 'abc' } }]);

    // (b) The command line written to the PTY had `{{secret.GH_TOKEN}}` resolved
    // via the real templating path — to a `${GH_TOKEN}` expansion, not to `abc`.
    const commandWrite = writtenChunks.find(c => c.data.includes('gh auth login'));
    expect(commandWrite).toBeDefined();
    expect(commandWrite!.data).toContain('"${GH_TOKEN}"');
    expect(commandWrite!.data).not.toContain('{{secret.GH_TOKEN}}');

    // (c) The value itself never crossed the PTY — that is the whole point.
    expect(allWritten).not.toContain('abc');
  });
});
