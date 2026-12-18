/**
 * On a plan without RunHQ AI the suggestion cannot ask Jev (it lives behind
 * RunHQ's metered proxy). The same three questions go to the server's model
 * instead — the coder the owner signed in — and nothing is sent to RunHQ.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AgentEntity, Todo } from '@runhq/server-protocol';
import { suggestAgentForTodo } from './suggestAgentForTodo.js';
import { NoModelProviderError, type StructuredModelCall } from './modelProvider/ModelProvider.js';

const TODO = { id: 'todo_1', title: 'Checkout crashes on submit', description: 'Users report a 500 when paying', status: 'pending' } as unknown as Todo;
const AGENTS = [
  { id: 'agent_coder', name: 'Claude Coder', description: 'Builds features' },
  { id: 'agent_repro', name: 'Reproducer', description: 'Reproduces bugs' },
] as unknown as AgentEntity[];
const CODERS: Record<string, 'claude' | 'codex' | null> = { agent_coder: 'claude', agent_repro: 'codex' };

function deps(answer: Record<string, unknown> | Error, usesHosted = false) {
  const structured = vi.fn(async (_call: StructuredModelCall) => { if (answer instanceof Error) throw answer; return answer; });
  return {
    structured,
    deps: {
      apiEndpoint: 'https://api.example.com',
      coderKindOf: (id: string) => CODERS[id] ?? null,
      serverModel: { usesHosted: () => usesHosted, structured, text: vi.fn() },
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('suggestAgentForTodo — without RunHQ AI', () => {
  it("asks the server's model the same three questions and never calls RunHQ", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { deps: d, structured } = deps({ agent: 'agent_repro', command: 'Test and reproduce the issue', useWorktree: true });

    await expect(suggestAgentForTodo(TODO, AGENTS, [], d)).resolves
      .toEqual({ agentId: 'agent_repro', command: 'Test and reproduce the issue', useWorktree: true });

    expect(fetchMock).not.toHaveBeenCalled();
    const call = structured.mock.calls[0]![0];
    expect(call.role).toBe('routing');
    expect(JSON.parse(call.user).task.title).toBe('Checkout crashes on submit');
    const schema = call.tool.input_schema as { required: string[]; properties: Record<string, { type: string; enum?: string[]; description: string }> };
    expect(schema.required).toEqual(['agent', 'command', 'useWorktree']);
    expect(schema.properties.agent.enum).toEqual(['agent_coder', 'agent_repro']);
    expect(schema.properties.agent.description).toContain('Codex, a coding agent');
    expect(schema.properties.command.enum).toContain('Proceed with implementation');
    expect(schema.properties.useWorktree.type).toBe('boolean');
    expect(call.context).toEqual({ taskId: 'todo_1', taskLabel: 'Checkout crashes on submit' });
  });

  it('a "no" on isolation keeps the task off a worktree', async () => {
    const { deps: d } = deps({ agent: 'agent_coder', command: 'Proceed with implementation', useWorktree: false });
    await expect(suggestAgentForTodo(TODO, AGENTS, [], d)).resolves.toMatchObject({ agentId: 'agent_coder', useWorktree: false });
  });

  it('does not ask which agent when there is one, nor about isolation when the server has it off', async () => {
    const { deps: d, structured } = deps({ command: 'Proceed with implementation' });
    await expect(suggestAgentForTodo(TODO, [AGENTS[0]!], [], { ...d, worktreeSuggestionEnabled: false })).resolves
      .toEqual({ agentId: 'agent_coder', command: 'Proceed with implementation', useWorktree: false });
    expect((structured.mock.calls[0]![0].tool.input_schema as { required: string[] }).required).toEqual(['command']);
  });

  it('falls back to the first coder when nobody is signed in, or the answer names an agent that is not a candidate', async () => {
    const fallback = { agentId: 'agent_coder', command: '', useWorktree: true };
    await expect(suggestAgentForTodo(TODO, AGENTS, [], deps(new NoModelProviderError()).deps)).resolves.toEqual(fallback);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(suggestAgentForTodo(TODO, AGENTS, [], deps({ agent: 'agent_ghost', command: 'Proceed with implementation', useWorktree: true }).deps))
      .resolves.toEqual(fallback);
  });

  it('with RunHQ AI it still asks Jev, not the model', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ model: 'jev-1.13.0', answers: {
        agent: { type: 'choice', choice: 'agent_repro', confidence: 0.8, probabilities: {} },
        command: { type: 'choice', choice: 'Test and reproduce the issue', confidence: 0.7, probabilities: {} },
        useWorktree: { type: 'noul', noul: 0.9 },
      } }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { deps: d, structured } = deps({}, true);
    await expect(suggestAgentForTodo(TODO, AGENTS, [], d)).resolves.toMatchObject({ agentId: 'agent_repro' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(structured).not.toHaveBeenCalled();
  });
});
