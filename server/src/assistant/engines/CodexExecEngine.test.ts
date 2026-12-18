import { describe, it, expect, vi } from 'vitest';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import type { SpawnLinesOptions } from '../../services/headlessCoder.js';
import { TurnRegistry } from '../mcp/TurnRegistry.js';
import { buildCodexExecArgs, CodexExecEngine, type CodexExecEngineDeps, type CodexSpawn } from './CodexExecEngine.js';
import type { EngineTurn } from './AssistantEngine.js';

function turnWith(overrides: Partial<EngineTurn> = {}): EngineTurn & { emitted: AssistantTraceEvent[]; remembered: string[] } {
  const emitted: AssistantTraceEvent[] = [];
  const remembered: string[] = [];
  return {
    turnId: 'turn1',
    system: 'You are Suha.',
    messages: [{ role: 'user', content: "Why can't I see revenue?" }],
    tools: [],
    call: vi.fn().mockResolvedValue({ ok: true, result: null }),
    emit: (event) => emitted.push(event),
    attachments: [],
    sessionId: null,
    rememberSession: (id) => remembered.push(id),
    cwd: '/work/project',
    signal: new AbortController().signal,
    ...overrides,
    emitted,
    remembered,
  };
}

interface SpawnCall {
  command: string;
  args: string[];
  cwd: string;
  opts: SpawnLinesOptions;
  /** What the registry resolved for the shim's credential while the CLI "ran". */
  liveDuringRun: EngineTurn | null;
}

/** A run codex would narrate: the lines it prints, and how the process ends. */
interface Script {
  lines: unknown[];
  code?: number | null;
  stderr?: string;
  timedOut?: boolean;
}

/**
 * A fake `spawnLines`: records the call, probes the registry the way the
 * loopback route would (with the handle and token from the `-c …env` override),
 * feeds the scripted lines, and reports the scripted exit.
 */
function fakeSpawn(registry: TurnRegistry, scripts: Script[]) {
  const calls: SpawnCall[] = [];
  const spawn: CodexSpawn = vi.fn(async (command, args, cwd, opts) => {
    const script = scripts[Math.min(calls.length, scripts.length - 1)];
    const env = shimEnvOf(args);
    calls.push({ command, args, cwd, opts, liveDuringRun: registry.get(env.RUNHQ_ASSISTANT_TURN ?? '', env.RUNHQ_ASSISTANT_TOKEN ?? '') });
    for (const line of script.lines) opts.onLine(typeof line === 'string' ? line : JSON.stringify(line));
    return { code: script.code ?? 0, stderr: script.stderr ?? '', timedOut: script.timedOut ?? false };
  });
  return { spawn, calls };
}

/** The shim env back out of the `-c mcp_servers.runhq.env={…}` override (a TOML inline table of JSON strings). */
function shimEnvOf(args: string[]): Record<string, string> {
  const override = args[args.indexOf('-c', args.findIndex((a) => a.startsWith('mcp_servers.runhq.env=')) - 1) + 1];
  const table = override.slice('mcp_servers.runhq.env={'.length, -1);
  const env: Record<string, string> = {};
  for (const entry of table.split(',')) {
    const eq = entry.indexOf('=');
    env[entry.slice(0, eq)] = JSON.parse(entry.slice(eq + 1));
  }
  return env;
}

function makeEngine(overrides: Partial<CodexExecEngineDeps>, scripts: Script[]) {
  const registry = new TurnRegistry();
  const { spawn, calls } = fakeSpawn(registry, scripts);
  const engine = new CodexExecEngine({
    model: null,
    registry,
    serverUrl: 'http://127.0.0.1:3001',
    shimPath: '/srv/dist/assistant/mcp/stdioBridge.js',
    fallbackCwd: '/srv/data',
    timeoutMs: 1234,
    spawn,
    ...overrides,
  });
  return { engine, registry, calls };
}

const THREAD = { type: 'thread.started', thread_id: 'thr-1' };
const GOOD_RUN: unknown[] = [
  THREAD,
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Check readiness first.' } },
  { type: 'item.started', item: { id: 't1', type: 'mcp_tool_call', server: 'runhq', tool: 'get_project_readiness', arguments: { projectId: 'p1' }, status: 'in_progress' } },
  { type: 'item.completed', item: { id: 't1', type: 'mcp_tool_call', server: 'runhq', tool: 'get_project_readiness', arguments: { projectId: 'p1' }, status: 'completed', result: { content: [{ type: 'text', text: '{"stripe":false}' }] } } },
  { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Stripe is not connected.' } },
  { type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Add the key under Settings.' } },
  { type: 'turn.completed', usage: {} },
];

describe('buildCodexExecArgs', () => {
  const mcp = { command: '/usr/bin/node', args: ['/srv/shim.js'], env: { RUNHQ_ASSISTANT_URL: 'http://127.0.0.1:1', RUNHQ_ASSISTANT_TURN: 'h', RUNHQ_ASSISTANT_TOKEN: 't"q' } };

  it('a fresh thread: exec --json, read-only sandbox, --cd, the mcp overrides, the prompt from stdin', () => {
    expect(buildCodexExecArgs({ cwd: '/work/p', threadId: null, model: 'gpt-5', mcp, images: [] })).toEqual([
      'exec', '--json',
      '--sandbox', 'read-only', '--cd', '/work/p',
      '--skip-git-repo-check',
      '--model', 'gpt-5',
      '-c', 'mcp_servers.runhq.command="/usr/bin/node"',
      '-c', 'mcp_servers.runhq.args=["/srv/shim.js"]',
      '-c', 'mcp_servers.runhq.env={RUNHQ_ASSISTANT_URL="http://127.0.0.1:1",RUNHQ_ASSISTANT_TURN="h",RUNHQ_ASSISTANT_TOKEN="t\\"q"}',
      '-',
    ]);
  });

  it('a resumed thread: exec resume <id>, the sandbox as config (resume has no --sandbox/--cd), same overrides', () => {
    expect(buildCodexExecArgs({ cwd: '/work/p', threadId: 'thr-9', model: null, mcp, images: [] })).toEqual([
      'exec', 'resume', 'thr-9', '--json',
      '-c', 'sandbox_mode="read-only"',
      '--skip-git-repo-check',
      '-c', 'mcp_servers.runhq.command="/usr/bin/node"',
      '-c', 'mcp_servers.runhq.args=["/srv/shim.js"]',
      '-c', 'mcp_servers.runhq.env={RUNHQ_ASSISTANT_URL="http://127.0.0.1:1",RUNHQ_ASSISTANT_TURN="h",RUNHQ_ASSISTANT_TOKEN="t\\"q"}',
      '-',
    ]);
  });

  it('one -i per image, right after --json so a flag terminates the variadic before anything else is read as a file', () => {
    const args = buildCodexExecArgs({ cwd: '/w', threadId: null, model: null, mcp, images: [{ path: '/u/a.png', mediaType: 'image/png' }, { path: '/u/b.jpg', mediaType: 'image/jpeg' }] });
    expect(args.slice(0, 7)).toEqual(['exec', '--json', '-i', '/u/a.png', '-i', '/u/b.jpg', '--sandbox']);
    expect(args.at(-1)).toBe('-');
  });
});

describe('CodexExecEngine — an unattended turn gets no web search (R104)', () => {
  it('passes web_search="disabled" for an unattended turn only', async () => {
    const { engine, calls } = makeEngine({}, [{ lines: GOOD_RUN }, { lines: GOOD_RUN }]);
    await engine.run(turnWith({ unattended: true }));
    await engine.run(turnWith());
    const flag = 'web_search="disabled"';
    expect(calls[0]!.args).toContain(flag);
    expect(calls[0]!.args[calls[0]!.args.indexOf(flag) - 1]).toBe('-c');
    expect(calls[1]!.args).not.toContain(flag);
  });

  it("loads none of the user's own MCP servers, plugins or apps for an unattended turn (R138): --ignore-user-config, before the prompt", async () => {
    const { engine, calls } = makeEngine({}, [{ lines: GOOD_RUN }, { lines: GOOD_RUN }]);
    await engine.run(turnWith({ unattended: true }));
    await engine.run(turnWith());
    const quiet = calls[0]!.args;
    expect(quiet.slice(0, 2)).toEqual(['exec', '--json']);
    expect(quiet).toContain('--ignore-user-config');
    expect(quiet.indexOf('--ignore-user-config')).toBeLessThan(quiet.indexOf('-'));
    // The assistant's own server is still registered, by override, for this turn only.
    expect(quiet.some((a) => a.startsWith('mcp_servers.runhq.command='))).toBe(true);
    expect(calls[1]!.args).not.toContain('--ignore-user-config');
  });
});

describe('CodexExecEngine — an unattended turn on the RunHQ pool', () => {
  const gateway = { baseUrl: 'https://api.test/api/inference/openai/v1', token: 'rhq_inf_1' };

  it('names the pool provider, which the skipped config.toml would have, and passes its token in the environment', async () => {
    const { engine, calls } = makeEngine({ codexGateway: () => gateway }, [{ lines: GOOD_RUN }, { lines: GOOD_RUN }]);
    await engine.run(turnWith({ unattended: true }));
    await engine.run(turnWith());
    const quiet = calls[0]!;
    expect(quiet.args).toEqual(expect.arrayContaining(['-c', 'model_provider="runhq"', '-c', 'model_providers.runhq.env_key="RUNHQ_CODEX_GATEWAY_TOKEN"']));
    expect(quiet.args.some((a) => a.includes('rhq_inf_1'))).toBe(false);
    expect(quiet.opts.env).toEqual({ RUNHQ_CODEX_GATEWAY_TOKEN: 'rhq_inf_1' });
    // A turn that reads config.toml finds the provider there.
    expect(calls[1]!.args).not.toContain('model_provider="runhq"');
    expect(calls[1]!.opts.env).toBeUndefined();
  });

  it('adds nothing while Codex is not on the pool', async () => {
    const { engine, calls } = makeEngine({ codexGateway: () => null }, [{ lines: GOOD_RUN }]);
    await engine.run(turnWith({ unattended: true }));
    expect(calls[0]!.args).not.toContain('model_provider="runhq"');
    expect(calls[0]!.opts.env).toBeUndefined();
  });
});

describe('CodexExecEngine', () => {
  it('runs codex in the project with the shim registered for this turn, streams the trace, remembers the thread, returns the joined reply', async () => {
    const { engine, registry, calls } = makeEngine({ model: 'gpt-5' }, [{ lines: GOOD_RUN }]);
    const turn = turnWith();

    const { reply } = await engine.run(turn);

    expect(reply).toBe('Stripe is not connected.\n\nAdd the key under Settings.');
    expect(engine.kind).toBe('codex');
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.command).toBe('codex');
    expect(call.cwd).toBe('/work/project');
    expect(call.args.slice(0, 2)).toEqual(['exec', '--json']);
    expect(call.args).toContain('--model');
    expect(call.opts.timeoutMs).toBe(1234);
    expect(call.opts.signal).toBe(turn.signal);
    // The system prompt rides at the top of the stdin prompt; the message follows.
    expect(call.opts.input).toBe("<instructions>\nYou are Suha.\n</instructions>\n\nWhy can't I see revenue?");
    const env = shimEnvOf(call.args);
    expect(env).toMatchObject({ RUNHQ_ASSISTANT_URL: 'http://127.0.0.1:3001', RUNHQ_ASSISTANT_TURN: 'turn1' });
    expect(env.RUNHQ_ASSISTANT_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(call.args).toContain('mcp_servers.runhq.command=' + JSON.stringify(process.execPath));
    expect(call.args).toContain('mcp_servers.runhq.args=["/srv/dist/assistant/mcp/stdioBridge.js"]');
    // The credential resolved to this turn while the CLI ran, and to nothing after.
    expect(call.liveDuringRun).toBe(turn);
    expect(registry.get('turn1', env.RUNHQ_ASSISTANT_TOKEN)).toBeNull();

    expect(turn.remembered).toEqual(['thr-1']);
    expect(turn.emitted.map((e) => e.type)).toEqual(['assistant', 'assistant', 'user', 'assistant', 'assistant', 'result']);
    expect(turn.emitted[0]).toMatchObject({ message: { content: [{ type: 'thinking', thinking: 'Check readiness first.' }] } });
    expect(turn.emitted[1]).toMatchObject({ message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__runhq__get_project_readiness', input: { projectId: 'p1' } }] } });
    expect(turn.emitted[2]).toMatchObject({ message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '{"stripe":false}', is_error: false }] } });
    expect(turn.emitted[5]).toEqual({ type: 'result', subtype: 'success', is_error: false });
  });

  it('resumes the remembered thread on the next turn, and does not re-remember it', async () => {
    const { engine, calls } = makeEngine({}, [{ lines: [THREAD, { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'Revenue — Stripe.' } }, { type: 'turn.completed' }] }]);
    const turn = turnWith({ sessionId: 'thr-1', messages: [{ role: 'user', content: 'What did I just ask?' }] });
    const { reply } = await engine.run(turn);
    expect(reply).toBe('Revenue — Stripe.');
    expect(calls[0].args.slice(0, 4)).toEqual(['exec', 'resume', 'thr-1', '--json']);
    expect(calls[0].args).not.toContain('--cd');
    expect(turn.remembered).toEqual([]);
  });

  it('passes each attachment as -i and runs in the fallback dir without a project', async () => {
    const { engine, calls } = makeEngine({}, [{ lines: GOOD_RUN }]);
    await engine.run(turnWith({ cwd: null, attachments: [{ path: '/d/chat/uploads/c1/x.png', mediaType: 'image/png' }] }));
    expect(calls[0].cwd).toBe('/srv/data');
    expect(calls[0].args.slice(0, 4)).toEqual(['exec', '--json', '-i', '/d/chat/uploads/c1/x.png']);
    expect(calls[0].args).toContain('/srv/data');
  });

  it('starts the room over, once, when the stored thread cannot be resumed (codex prints nothing, says so on stderr, exits 0)', async () => {
    const { engine, calls } = makeEngine({}, [
      { lines: [], stderr: 'Error: thread/resume: no rollout found for thread id thr-old (code -32600)', code: 0 },
      { lines: [{ type: 'thread.started', thread_id: 'thr-new' }, { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'Fresh start.' } }, { type: 'turn.completed' }] },
    ]);
    const turn = turnWith({ sessionId: 'thr-old' });
    const { reply } = await engine.run(turn);
    expect(reply).toBe('Fresh start.');
    expect(calls).toHaveLength(2);
    expect(calls[0].args.slice(0, 3)).toEqual(['exec', 'resume', 'thr-old']);
    expect(calls[1].args.slice(0, 2)).toEqual(['exec', '--json']);
    expect(turn.remembered).toEqual(['thr-new']);
  });

  it('does not start over when the resumed thread was found but the turn failed — or when a fresh thread fails', async () => {
    const failed = { lines: [THREAD, { type: 'turn.failed', error: { message: "You've hit your usage limit" } }] };
    const resumed = makeEngine({}, [failed]);
    await expect(resumed.engine.run(turnWith({ sessionId: 'thr-1' }))).rejects.toThrow("codex failed: You've hit your usage limit");
    expect(resumed.calls).toHaveLength(1);

    const fresh = makeEngine({}, [{ lines: [], stderr: 'codex: not logged in', code: 0 }]);
    await expect(fresh.engine.run(turnWith())).rejects.toThrow(/ended without completing the turn \(exit 0\): codex: not logged in/);
    expect(fresh.calls).toHaveLength(1);
  });

  it('treats a run with no turn.completed as failed whatever the exit code, quoting a non-JSON line when stderr is silent', async () => {
    const { engine, registry } = makeEngine({}, [{ lines: [THREAD, "ERROR: You've hit your usage limit"], code: 0 }]);
    const turn = turnWith();
    await expect(engine.run(turn)).rejects.toThrow(/ended without completing the turn \(exit 0\): ERROR: You've hit your usage limit/);
    // The thread it did announce is still the room's.
    expect(turn.remembered).toEqual(['thr-1']);
    expect(registry.get('turn1', 'any')).toBeNull();
  });

  it('reports a timeout as such', async () => {
    const { engine } = makeEngine({ timeoutMs: 60_000 }, [{ lines: [THREAD], timedOut: true, code: null }]);
    await expect(engine.run(turnWith())).rejects.toThrow('codex did not finish within 60s');
  });

  it('closes the registry entry when the spawn itself throws', async () => {
    const registry = new TurnRegistry();
    const spawn: CodexSpawn = vi.fn(async () => { throw new Error('Could not run `codex`: spawn ENOENT'); });
    const engine = new CodexExecEngine({ model: null, registry, serverUrl: 'http://127.0.0.1:1', shimPath: '/s', fallbackCwd: '/d', spawn });
    await expect(engine.run(turnWith())).rejects.toThrow(/ENOENT/);
    expect(registry.get('turn1', 'any')).toBeNull();
  });
});
