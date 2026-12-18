/**
 * terminal.secretScope.test.ts
 *
 * Hardening: a terminal node exposes only the project Secret Variables it
 * declares in `node.data.secrets` (an allowlist of names) — NOT the entire
 * project secret map. Without scoping, every terminal node received every
 * secret, so a single compromised/prompt-injected node could exfiltrate
 * unrelated credentials (FLY_API_TOKEN, etc.).
 *
 * Semantics under test (DENY BY DEFAULT — a terminal gets only what it asks for):
 *   - allowlist present  → only the intersection of (available ∩ allowlist) is
 *     injected into the shell and resolvable via {{secret.NAME}}.
 *   - allowlist === []   → no secrets exposed.
 *   - allowlist absent   → no secrets exposed (same as []).
 *
 * And because a terminal SESSION is shared across nodes, every undeclared
 * project secret is `unset` from the shell when the node runs — otherwise a
 * secret an earlier node exported would still be readable from this node.
 *
 * Secrets reach the shell via `injectEnv`, never by typing `export NAME=value`
 * into the PTY (which would echo the value into the terminal — see
 * terminal.secretsNeverEchoed.test.ts). So the scope assertions here are made
 * against what is INJECTED; the PTY is asserted to stay free of values.
 *
 * Strategy mirrors terminal.secrets.e2e.test.ts: drive the deterministic path
 * with a fake sessionResolver recording every write()/injectEnv(), using the
 * REAL templating path (substitution is not mocked).
 */

import { describe, it, expect } from 'vitest';
import { TerminalNodeExecutor } from './terminal.js';
import type { ExecutionContext } from './base.js';
import type { WorkflowNode } from '@runhq/server-protocol';

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;

function makeHarness() {
  const writtenChunks: Array<{ sessionId: string; data: string }> = [];
  const injected: Array<Record<string, string>> = [];
  const unset: string[][] = [];
  const sessionResolver = {
    resolveOrCreate: async (_jobId: string, _terminalId: string) =>
      ({ sessionId: 's-scope', created: false }),
    write: (sessionId: string, data: string) => { writtenChunks.push({ sessionId, data }); },
    injectEnv: (_sessionId: string, env: Record<string, string>, toUnset: string[] = []) => {
      injected.push(env);
      unset.push(toUnset);
      return true;
    },
  };
  const executor = new TerminalNodeExecutor({
    sessionResolver,
    chatNotifier: { systemMessage: async () => {} },
  });
  return { writtenChunks, injected, unset, executor };
}

function makeExec(secrets: Record<string, string>): ExecutionContext {
  return {
    runId: 'run_scope',
    jobId: 'job_scope',
    agentId: null,
    ctx: { $job: {} },
    signal: new AbortController().signal,
    emit: () => {},
    getOutgoingEdges: () => [],
    secrets,
  } as ExecutionContext;
}

describe('terminal node — per-node secret allowlist (data.secrets)', () => {
  it('injects ONLY allowlisted secrets; an unlisted secret never leaves the server', async () => {
    const { writtenChunks, injected, executor } = makeHarness();
    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: { terminalId: 'terminal_1', command: 'echo hi', secrets: ['GH_TOKEN'] },
    } as TermNode;

    await executor.execute(node, makeExec({ GH_TOKEN: 'abc', FLY_API_TOKEN: 'fly-zzz' }));

    expect(injected).toEqual([{ GH_TOKEN: 'abc' }]);
    const all = writtenChunks.map(c => c.data).join('\n');
    expect(all).not.toContain('FLY_API_TOKEN');
    expect(all).not.toContain('fly-zzz');
    // Not even the allowlisted secret's value is typed into the PTY.
    expect(all).not.toContain('abc');
  });

  it('an empty allowlist exposes no secrets at all', async () => {
    const { writtenChunks, injected, executor } = makeHarness();
    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: { terminalId: 'terminal_1', command: 'echo hi', secrets: [] },
    } as TermNode;

    await executor.execute(node, makeExec({ GH_TOKEN: 'abc', FLY_API_TOKEN: 'fly-zzz' }));

    expect(injected).toEqual([{}]);
    const all = writtenChunks.map(c => c.data).join('\n');
    expect(all).not.toContain('abc');
    expect(all).not.toContain('fly-zzz');
  });

  it('a {{secret.NAME}} reference to an unlisted secret does not resolve (throws)', async () => {
    const { executor } = makeHarness();
    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: {
        terminalId: 'terminal_1',
        command: 'deploy --token {{secret.FLY_API_TOKEN}}',
        secrets: ['GH_TOKEN'],
      },
    } as TermNode;

    await expect(
      executor.execute(node, makeExec({ GH_TOKEN: 'abc', FLY_API_TOKEN: 'fly-zzz' })),
    ).rejects.toThrow(/FLY_API_TOKEN/);
  });

  it('an absent allowlist exposes NOTHING — a terminal gets only what it declares', async () => {
    const { writtenChunks, injected, unset, executor } = makeHarness();
    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: { terminalId: 'terminal_1', command: 'echo hi' },
    } as TermNode;

    await executor.execute(node, makeExec({ GH_TOKEN: 'abc', FLY_API_TOKEN: 'fly-zzz' }));

    // Was: the full project map. A graph that never mentions a credential now
    // has none of them in its shell.
    expect(injected).toEqual([{}]);
    expect(unset[0].sort()).toEqual(['FLY_API_TOKEN', 'GH_TOKEN']);
    const all = writtenChunks.map(c => c.data).join('\n');
    expect(all).not.toContain('abc');
    expect(all).not.toContain('fly-zzz');
  });

  it('clears undeclared secrets from the shell — a shared session cannot carry an earlier node\'s secret', async () => {
    const { unset, injected, executor } = makeHarness();
    // Node declares GH_TOKEN only; FLY_API_TOKEN may still be exported in this
    // terminal from a previous node that did declare it.
    const node = {
      id: 'term', type: 'terminal', position: { x: 0, y: 0 },
      data: { terminalId: 'terminal_1', command: 'echo hi', secrets: ['GH_TOKEN'] },
    } as TermNode;

    await executor.execute(node, makeExec({ GH_TOKEN: 'abc', FLY_API_TOKEN: 'fly-zzz' }));

    expect(injected).toEqual([{ GH_TOKEN: 'abc' }]);
    expect(unset).toEqual([['FLY_API_TOKEN']]);
  });
});
