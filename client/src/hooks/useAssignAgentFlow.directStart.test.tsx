// @vitest-environment jsdom
/**
 * "Start job" on a task starts the job: no dialog, and no agent named — the
 * server runs every job on the workspace's job agent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup, waitFor } from '@testing-library/react';
import type { Todo } from '@runhq/server-protocol';

let settings: { defaultTaskUseWorktree?: boolean } | null = null;
let githubLinked = true;
const createJob = vi.fn().mockResolvedValue(undefined);
const fetchTodos = vi.fn().mockResolvedValue(undefined);
let remembered: { kind: 'claude' | 'codex'; model: string | null } | null = null;
const rememberedCoderPick = vi.fn(async () => remembered);

vi.mock('@runhq/ui', () => ({
  rememberedCoderPick: () => rememberedCoderPick(),
  useServerSettingsStore: (sel: (s: { settings: typeof settings }) => unknown) => sel({ settings }),
  useJobStore: (sel: (s: { createJob: typeof createJob; deleteJob: () => void }) => unknown) =>
    sel({ createJob, deleteJob: vi.fn() }),
  useProjectStore: (sel: (s: { projects: Map<string, { startingFolder?: string }> }) => unknown) =>
    sel({ projects: new Map([['p1', { startingFolder: '/repo' }]]) }),
}));
vi.mock('../stores/todoStore', () => ({
  useTodoStore: Object.assign(
    (sel: (s: { updateTodo: () => void; fetchTodos: typeof fetchTodos }) => unknown) =>
      sel({ updateTodo: vi.fn(), fetchTodos }),
    { getState: () => ({ getTodo: () => ({ channelId: 'c1' }) }) },
  ),
}));
vi.mock('./useProjectGithubLinked', () => ({
  useProjectGithubLinked: () => ({ linked: githubLinked, loading: false }),
}));
vi.mock('../lib/openProjectGithubSettings', () => ({ openProjectGithubSettings: vi.fn() }));

import { useAssignAgentFlow } from './useAssignAgentFlow';

const todo = { id: 't1', title: 'Fix it', status: 'pending', channelId: 'c1' } as unknown as Todo;

beforeEach(() => {
  settings = null;
  githubLinked = true;
  remembered = null;
  rememberedCoderPick.mockClear();
  createJob.mockClear();
  fetchTodos.mockClear();
});
afterEach(cleanup);

describe('useAssignAgentFlow — Start job', () => {
  it('starts the job on an isolated branch, naming no agent, and refetches the channel', async () => {
    const onAssigned = vi.fn();
    const { result } = renderHook(() => useAssignAgentFlow({ projectId: 'p1', onAssigned }));

    act(() => result.current.startJob(todo));

    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
    const payload = createJob.mock.calls[0][0];
    expect(payload).toEqual({ projectId: 'p1', todoId: 't1', createBranch: true, command: undefined });
    expect(payload).not.toHaveProperty('agentId');
    expect(onAssigned).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchTodos).toHaveBeenCalledWith({ channelId: 'c1', lean: true }));
  });

  it('follows the owner turning the isolated-branch default off', async () => {
    settings = { defaultTaskUseWorktree: false };
    const { result } = renderHook(() => useAssignAgentFlow({ projectId: 'p1' }));

    act(() => result.current.startJob(todo));

    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
    expect(createJob.mock.calls[0][0].createBranch).toBe(false);
  });

  it('takes no branch when the repo is not connected to GitHub', async () => {
    githubLinked = false;
    const { result } = renderHook(() => useAssignAgentFlow({ projectId: 'p1' }));

    act(() => result.current.startJob(todo));

    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
    expect(createJob.mock.calls[0][0].createBranch).toBe(false);
  });

  it('asks for the member\'s browser only when told to', async () => {
    const { result } = renderHook(() => useAssignAgentFlow({ projectId: 'p1' }));

    act(() => result.current.startJob(todo, { remoteBrowser: true }));

    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
    expect(createJob.mock.calls[0][0].remoteBrowser).toBe(true);
  });

  it('startTaskJob takes the caller\'s branch choice and brief, and names no agent', async () => {
    const { result } = renderHook(() => useAssignAgentFlow({ projectId: 'p1' }));

    await act(() => result.current.startTaskJob('t2', false, 'Reproduce it'));

    const payload = createJob.mock.calls[0][0];
    expect(payload).toEqual({ projectId: 'p1', todoId: 't2', createBranch: false, command: 'Reproduce it' });
    expect(payload).not.toHaveProperty('agentId');
  });

  it('one click starts on the coder New job would open on — the person\'s remembered pick', async () => {
    remembered = { kind: 'codex', model: 'gpt-6.3-astra' };
    const { result } = renderHook(() => useAssignAgentFlow({ projectId: 'p1' }));

    act(() => result.current.startJob(todo));

    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
    expect(createJob.mock.calls[0][0].coder).toEqual({ kind: 'codex', model: 'gpt-6.3-astra' });
  });

  it('a coder picked on the button is the one started, without asking for the remembered one', async () => {
    remembered = { kind: 'codex', model: null };
    const { result } = renderHook(() => useAssignAgentFlow({ projectId: 'p1' }));

    act(() => result.current.startJob(todo, { coder: { kind: 'claude', model: 'opus' } }));

    await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
    expect(createJob.mock.calls[0][0].coder).toEqual({ kind: 'claude', model: 'opus' });
    expect(rememberedCoderPick).not.toHaveBeenCalled();
  });
});
