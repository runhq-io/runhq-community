/**
 * The assignment suggestion is three typed Jev decisions in one call: which
 * agent (a choice over the candidates, keyed by id), which first command (a
 * choice whose labels ARE the dialog's command shortcuts), and the isolated-
 * branch noul. Whatever Jev answers, the result must name a real candidate.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AgentEntity, Todo } from '@runhq/server-protocol';
import { suggestAgentForTodo } from './suggestAgentForTodo.js';

const TODO = {
  id: 'todo_1',
  title: 'Checkout crashes on submit',
  description: 'Users report a 500 when paying',
  status: 'pending',
} as unknown as Todo;

const AGENTS = [
  { id: 'agent_coder', name: 'Claude Coder', description: 'Builds features' },
  { id: 'agent_repro', name: 'Reproducer', description: 'Reproduces bugs' },
] as unknown as AgentEntity[];

const CODERS: Record<string, 'claude' | 'codex' | null> = { agent_coder: 'claude', agent_repro: 'codex' };
const DEPS = { apiEndpoint: 'https://api.example.com', coderKindOf: (id: string) => CODERS[id] ?? null };

type Body = { state: { task: Record<string, unknown> }; questions: Record<string, { type: string; criteria?: Record<string, unknown> }> };

function mockJev(answers: Record<string, unknown>) {
  const fetchMock = vi.fn(async (_url: string, _init: { body: string; headers: Record<string, string> }) => ({
    ok: true,
    json: async () => ({ model: 'jev-1.13.0', answers }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const sentBody = (m: ReturnType<typeof mockJev>): Body => JSON.parse(m.mock.calls[0][1].body) as Body;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('suggestAgentForTodo — Jev decisions', () => {
  it('asks one call for agent, command and isolation, and returns Jev\'s picks', async () => {
    const fetchMock = mockJev({
      agent: { type: 'choice', choice: 'agent_repro', confidence: 0.8, probabilities: {} },
      command: { type: 'choice', choice: 'Test and reproduce the issue', confidence: 0.7, probabilities: {} },
      useWorktree: { type: 'noul', noul: 0.88 },
    });

    const result = await suggestAgentForTodo(TODO, AGENTS, [], DEPS);

    expect(result).toEqual({ agentId: 'agent_repro', command: 'Test and reproduce the issue', useWorktree: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = sentBody(fetchMock);
    expect(body.state.task.title).toBe('Checkout crashes on submit');
    expect(Object.keys(body.questions.agent.criteria!)).toEqual(['agent_coder', 'agent_repro']);
    expect(body.questions.agent.criteria!.agent_repro).toEqual({
      name: 'Reproducer',
      description: 'Reproduces bugs',
      runs: 'Codex, a coding agent that reads, edits, runs and tests the code',
    });
    expect(Object.keys(body.questions.command.criteria!)).toEqual([
      'Proceed with implementation',
      'Test and reproduce the issue',
      'Review and see if the issue has been resolved',
    ]);
    // Usage is attributed to the task, like every other proxy call.
    expect(fetchMock.mock.calls[0][1].headers['X-Task-Id']).toBe('todo_1');
  });

  it('does not spend a question on a single candidate', async () => {
    const fetchMock = mockJev({
      command: { type: 'choice', choice: 'Proceed with implementation', confidence: 0.9, probabilities: {} },
      useWorktree: { type: 'noul', noul: 0.7 },
    });

    const result = await suggestAgentForTodo(TODO, [AGENTS[0]], [], DEPS);

    expect(sentBody(fetchMock).questions).not.toHaveProperty('agent');
    expect(result.agentId).toBe('agent_coder');
  });

  it('never returns an agent outside the candidates', async () => {
    mockJev({
      agent: { type: 'choice', choice: 'agent_ghost', confidence: 0.9, probabilities: {} },
      command: { type: 'choice', choice: 'Proceed with implementation', confidence: 0.9, probabilities: {} },
      useWorktree: { type: 'noul', noul: 0.7 },
    });

    expect((await suggestAgentForTodo(TODO, AGENTS, [], DEPS)).agentId).toBe('agent_coder');
  });

  it('falls back to the defaults when an answer is missing', async () => {
    mockJev({ command: { type: 'choice', choice: 'Proceed with implementation', confidence: 0.9, probabilities: {} } });

    expect(await suggestAgentForTodo(TODO, AGENTS, [], DEPS)).toEqual({ agentId: 'agent_coder', command: '', useWorktree: true });
  });

  it('falls back to the defaults when the proxy refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 501,
      text: async () => JSON.stringify({ error: 'Classifier is not configured on the server', code: 'CLASSIFIER_NOT_CONFIGURED' }),
    })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await suggestAgentForTodo(TODO, AGENTS, [], DEPS)).toEqual({ agentId: 'agent_coder', command: '', useWorktree: true });
  });

  // Regression (ticket-e0000008): a workspace's support agent, listed first and
  // described in ticket/issue words, won the pick over coders created from a
  // template (no description) — Jev was never told which agents can code.
  describe('an agent that runs no coding agent', () => {
    const SUPPORT = {
      id: 'agent_support',
      name: 'Suha (Support)',
      description: 'Support agent for the feedback widget — chats with users, gathers issue details, files tickets.',
    } as unknown as AgentEntity;
    const CODER = { id: 'agent_coder', name: 'Claude Coder', description: null } as unknown as AgentEntity;
    const coderKindOf = (id: string) => (id === 'agent_coder' ? 'claude' as const : null);

    it('is described to Jev as unable to change or run code, and coders as coders', async () => {
      const fetchMock = mockJev({
        agent: { type: 'choice', choice: 'agent_coder', confidence: 0.6, probabilities: {} },
        command: { type: 'choice', choice: 'Test and reproduce the issue', confidence: 0.7, probabilities: {} },
        useWorktree: { type: 'noul', noul: 0.9 },
      });

      await suggestAgentForTodo(TODO, [SUPPORT, CODER], [], { ...DEPS, coderKindOf });

      const criteria = sentBody(fetchMock).questions.agent.criteria!;
      expect(criteria.agent_support).toMatchObject({ runs: 'no coding agent: it cannot change or run code' });
      // No invented "General agent" description for a coder that has none.
      expect(criteria.agent_coder).toEqual({
        name: 'Claude Coder',
        runs: 'Claude Code, a coding agent that reads, edits, runs and tests the code',
      });
    });

    it('is not the default when Jev is unavailable — the first coder is', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect((await suggestAgentForTodo(TODO, [SUPPORT, CODER], [], { ...DEPS, coderKindOf })).agentId).toBe('agent_coder');
    });

    it('is not the substitute for an answer outside the candidates', async () => {
      mockJev({
        agent: { type: 'choice', choice: 'agent_ghost', confidence: 0.9, probabilities: {} },
        command: { type: 'choice', choice: 'Proceed with implementation', confidence: 0.9, probabilities: {} },
        useWorktree: { type: 'noul', noul: 0.7 },
      });

      expect((await suggestAgentForTodo(TODO, [SUPPORT, CODER], [], { ...DEPS, coderKindOf })).agentId).toBe('agent_coder');
    });
  });
});
