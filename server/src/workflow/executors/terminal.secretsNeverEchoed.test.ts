/**
 * terminal.secretsNeverEchoed.test.ts
 *
 * SECURITY INVARIANT: a project Secret Variable's VALUE must never be written
 * into the PTY.
 *
 * Why the PTY specifically: a pty echoes everything typed into it. Whatever we
 * write() comes straight back out on the session's data stream, which fans out
 * to (a) the live websocket feeding the user's Terminal tab, (b) the scrollback
 * buffer persisted to disk and replayed on reconnect, and (c) the ANSI-stripped
 * `cleanLog` that agents read. None of those pass through the workflow Redactor
 * (it only scrubs emitted workflow events), so a secret typed into the PTY is a
 * secret logged in plaintext — the leak reported in this ticket.
 *
 * The two historical leak vectors, both asserted against here:
 *   1. `export NAME=<value>` lines written before the command — emitted for
 *      EVERY secret in scope, including for nodes that never reference one.
 *   2. `{{secret.NAME}}` in a command substituting the raw value inline.
 *
 * The contract now: secret values reach the shell out-of-band (see
 * TerminalSessionResolver.injectEnv), and `{{secret.NAME}}` compiles to a
 * `${NAME}` shell expansion the shell resolves from that env. Only NAMES ever
 * cross the PTY.
 */

import { describe, it, expect } from 'vitest';
import { TerminalNodeExecutor } from './terminal.js';
import type { ExecutionContext } from './base.js';
import type { WorkflowNode } from '@runhq/server-protocol';

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;

const GH = 'ghp_SUPERSECRET_TOKEN_VALUE_1234567890';
const FLY = 'fly_SECRET_DEPLOY_TOKEN_ABCDEFG';

function makeHarness() {
  const written: string[] = [];
  const injected: Array<Record<string, string>> = [];
  const sessionResolver = {
    resolveOrCreate: async () => ({ sessionId: 's1', created: false }),
    write: (_sessionId: string, data: string) => { written.push(data); },
    injectEnv: (_sessionId: string, env: Record<string, string>) => { injected.push(env); return true; },
  };
  const executor = new TerminalNodeExecutor({
    sessionResolver,
    chatNotifier: { systemMessage: async () => {} },
  });
  return { written, injected, executor };
}

function makeExec(secrets: Record<string, string>): ExecutionContext {
  return {
    runId: 'r1',
    jobId: 'j1',
    agentId: null,
    ctx: { $job: {} },
    signal: new AbortController().signal,
    emit: () => {},
    getOutgoingEdges: () => [],
    secrets,
  } as unknown as ExecutionContext;
}

function node(data: Record<string, unknown>): TermNode {
  return {
    id: 'term', type: 'terminal', position: { x: 0, y: 0 },
    data: { terminalId: 'terminal_1', ...data },
  } as TermNode;
}

describe('terminal node — secret values never reach the PTY', () => {
  it('a node that never references a secret does not type any secret value into the PTY', async () => {
    const { written, injected, executor } = makeHarness();

    await executor.execute(node({ command: 'echo hello-world' }), makeExec({ GH_TOKEN: GH, FLY_API_TOKEN: FLY }));

    const pty = written.join('\n');
    // The reported leak: `export GH_TOKEN=ghp_...` echoed into the terminal.
    expect(pty).not.toContain(GH);
    expect(pty).not.toContain(FLY);
    expect(pty).not.toMatch(/export\s+GH_TOKEN=/);

    // And it does not even receive them: a node that declares no secrets gets none.
    expect(injected).toEqual([{}]);
  });

  it('a declared secret still reaches the shell — out-of-band, never through the PTY', async () => {
    const { written, injected, executor } = makeHarness();

    await executor.execute(
      node({ command: 'echo hi', secrets: ['GH_TOKEN'] }),
      makeExec({ GH_TOKEN: GH, FLY_API_TOKEN: FLY }),
    );

    expect(written.join('\n')).not.toContain(GH);
    expect(injected).toEqual([{ GH_TOKEN: GH }]);
  });

  it('{{secret.NAME}} compiles to a ${NAME} shell expansion, not the raw value', async () => {
    const { written, injected, executor } = makeHarness();

    await executor.execute(
      node({ command: 'gh auth login --with-token {{secret.GH_TOKEN}}', secrets: ['GH_TOKEN'] }),
      makeExec({ GH_TOKEN: GH, FLY_API_TOKEN: FLY }),
    );

    const pty = written.join('\n');
    expect(pty).not.toContain(GH);
    expect(pty).toContain('gh auth login --with-token "${GH_TOKEN}"');
    // Scoping still holds: an unlisted secret is neither injected nor typed.
    expect(pty).not.toContain(FLY);
    expect(injected).toEqual([{ GH_TOKEN: GH }]);
  });

  it('expands correctly inside single quotes, double quotes, and bare context', async () => {
    const { written, executor } = makeHarness();

    await executor.execute(
      node({
        command:
          `curl -H 'Authorization: Bearer {{secret.GH_TOKEN}}' ` +
          `-H "X-Alt: {{secret.GH_TOKEN}}" ` +
          `--data {{secret.GH_TOKEN}}`,
        secrets: ['GH_TOKEN'],
      }),
      makeExec({ GH_TOKEN: GH }),
    );

    const pty = written.join('\n');
    expect(pty).not.toContain(GH);
    // single-quoted: close the quote, expand, reopen — the shell concatenates.
    expect(pty).toContain(`-H 'Authorization: Bearer '"${'${GH_TOKEN}'}"''`);
    // double-quoted: a bare ${NAME} is already protected from word splitting.
    expect(pty).toContain('-H "X-Alt: ${GH_TOKEN}"');
    // bare: quote it so a value with spaces stays one argv element.
    expect(pty).toContain('--data "${GH_TOKEN}"');
  });

  it('an empty allowlist injects nothing at all', async () => {
    const { written, injected, executor } = makeHarness();

    await executor.execute(node({ command: 'echo hi', secrets: [] }), makeExec({ GH_TOKEN: GH }));

    expect(written.join('\n')).not.toContain(GH);
    expect(injected).toEqual([{}]);
  });
});
