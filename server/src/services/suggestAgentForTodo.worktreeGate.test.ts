/**
 * The worktree gate on the AI assignment suggestion.
 *
 * When a server's `defaultTaskUseWorktree` setting is off, the isolated-branch
 * question is not the AI's to answer: it must not be asked at all and every
 * suggestion must report `useWorktree: false`, even if the classifier
 * volunteers an answer. Only an explicit human check may turn a worktree on.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { AgentEntity, Todo } from '@runhq/server-protocol';
import { suggestAgentForTodo } from './suggestAgentForTodo.js';

const TODO = {
  id: 'todo_1',
  title: 'Rewrite the auth layer',
  description: 'Big refactor across many files',
  status: 'pending',
} as unknown as Todo;

const AGENTS = [
  { id: 'agent_1', name: 'clawde coder', description: 'Writes code' },
] as unknown as AgentEntity[];
const CODER = () => 'claude' as const;

/** Stub the Jev proxy with canned answers (`noul` is the isolated-branch probability). */
function mockProxy(answer: { command: string; noul?: number }) {
  const fetchMock = vi.fn(async (_url: string, _init: { body: string }) => ({
    ok: true,
    json: async () => ({
      model: 'jev-1.13.0',
      answers: {
        command: { type: 'choice', choice: answer.command, confidence: 0.9, probabilities: {} },
        ...(answer.noul !== undefined ? { useWorktree: { type: 'noul', noul: answer.noul } } : {}),
      },
    }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** The questions sent on the single proxy call. */
function sentQuestions(fetchMock: ReturnType<typeof mockProxy>): Record<string, unknown> {
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://api.example.com/api/typesafe/systemone');
  return (JSON.parse(init.body) as { questions: Record<string, unknown> }).questions;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('suggestAgentForTodo — worktree suggestion enabled (default)', () => {
  it('asks Jev to decide, and honours a likely-yes answer', async () => {
    const fetchMock = mockProxy({ command: 'Proceed with implementation', noul: 0.93 });

    const result = await suggestAgentForTodo(TODO, AGENTS, [], { apiEndpoint: 'https://api.example.com', coderKindOf: CODER });

    expect(result.useWorktree).toBe(true);
    expect(sentQuestions(fetchMock)).toHaveProperty('useWorktree.type', 'noul');
  });

  it('honours a likely-no answer from Jev', async () => {
    mockProxy({ command: 'Proceed with implementation', noul: 0.06 });

    const result = await suggestAgentForTodo(TODO, AGENTS, [], { apiEndpoint: 'https://api.example.com', coderKindOf: CODER });

    expect(result.useWorktree).toBe(false);
  });

  it('falls back to true when the AI call fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));

    const result = await suggestAgentForTodo(TODO, AGENTS, [], { apiEndpoint: 'https://api.example.com', coderKindOf: CODER });

    expect(result.agentId).toBe('agent_1');
    expect(result.useWorktree).toBe(true);
  });
});

describe('suggestAgentForTodo — worktree suggestion disabled', () => {
  it('never puts the worktree question to Jev', async () => {
    const fetchMock = mockProxy({ command: 'Proceed with implementation' });

    await suggestAgentForTodo(TODO, AGENTS, [], {
      apiEndpoint: 'https://api.example.com',
      coderKindOf: CODER,
      worktreeSuggestionEnabled: false,
    });

    expect(sentQuestions(fetchMock)).not.toHaveProperty('useWorktree');
  });

  it('returns useWorktree=false even when Jev volunteers a yes', async () => {
    mockProxy({ command: 'Proceed with implementation', noul: 0.99 });

    const result = await suggestAgentForTodo(TODO, AGENTS, [], {
      apiEndpoint: 'https://api.example.com',
      coderKindOf: CODER,
      worktreeSuggestionEnabled: false,
    });

    expect(result.agentId).toBe('agent_1');
    expect(result.command).toBe('Proceed with implementation');
    expect(result.useWorktree).toBe(false);
  });

  it('returns useWorktree=false on the no-API-configured fallback', async () => {
    const result = await suggestAgentForTodo(TODO, AGENTS, [], {
      apiEndpoint: undefined,
      coderKindOf: CODER,
      worktreeSuggestionEnabled: false,
    });

    expect(result.useWorktree).toBe(false);
  });

  it('returns useWorktree=false when the AI call fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));

    const result = await suggestAgentForTodo(TODO, AGENTS, [], {
      apiEndpoint: 'https://api.example.com',
      coderKindOf: CODER,
      worktreeSuggestionEnabled: false,
    });

    expect(result.useWorktree).toBe(false);
  });

  it('returns useWorktree=false when the proxy responds with an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 402,
      text: async () => 'out of credits',
    })));

    const result = await suggestAgentForTodo(TODO, AGENTS, [], {
      apiEndpoint: 'https://api.example.com',
      coderKindOf: CODER,
      worktreeSuggestionEnabled: false,
    });

    expect(result.useWorktree).toBe(false);
  });
});
