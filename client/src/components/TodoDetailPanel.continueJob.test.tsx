// @vitest-environment jsdom
/**
 * Writing on a task continues its job.
 *
 * The regression: a shipped task's fix was wrong; its job had closed and been
 * archived after the deploy, and the task's composer only recorded a comment no
 * coder ever read. On a task with a job, the composer now hands the words to
 * the job too (POST /todos/:id/continue), resuming its conversation.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import type { Todo } from '@runhq/server-protocol';
import {
  useTodoStore,
  useConnectionStore,
  useProjectStore,
  useAgentEntityStore,
  useJobStore,
  useChannelStore,
} from '@runhq/ui';
import { ViewTaskModal } from './ViewTaskModal';

// Stub the real preview control — it fetches server state and subscribes to a
// websocket. Here we only assert the panel mounts it with the right identity.
vi.mock('./pr/PrPreviewButton', () => ({
  PrPreviewButton: ({ projectId, branch }: { projectId: string; branch: string }) => (
    <div data-testid="pr-preview-button">{`${projectId}|${branch}`}</div>
  ),
}));

// The panel reaches for GitHub/PR state over the wire; none of it gates the
// preview control (a preview needs a branch, not a linked repo).
vi.mock('../hooks/useProjectGithub', () => ({ useProjectGithub: () => ({ repo: null, loading: false }) }));
vi.mock('../hooks/useProjectGithubLinked', () => ({ useProjectGithubLinked: () => ({ linked: false, loading: false }) }));
vi.mock('../hooks/useLiveBranchPr', () => ({ useLiveBranchPr: () => ({ pr: null, loading: false }) }));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, loading: false }) }));

const baseTodo = {
  id: 't1',
  title: 'Missing eye icon to view CC details',
  channelId: 'c1',
  status: 'deployed:denv_prod',
  assignedAgentId: 'a1',
  jobId: 'job_1',
  isArchived: false,
} as unknown as Todo;

const comment = { id: 'cmt_1', todoId: 't1', type: 'comment', content: 'Still broken for Queen Bee', createdAt: Date.now() };
let continueJob: ReturnType<typeof vi.fn>;
let addComment: ReturnType<typeof vi.fn>;

function setup(todo: Todo) {
  useTodoStore.setState({ todos: new Map([['t1', todo]]), viewTaskRequest: null, fetchTodos: vi.fn().mockResolvedValue(undefined) } as any);
  useConnectionStore.setState({ serverId: 'srv1' } as any);
  useChannelStore.setState({ channels: new Map([['c1', { id: 'c1', projectId: 'p1' }]]) } as any);
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', startingFolder: '/repo' }]]) } as any);
  useAgentEntityStore.setState({ entities: new Map([['a1', { id: 'a1', name: 'Coder', projectId: 'p1' }]]) } as any);
  useJobStore.setState({ createJob: vi.fn(), deleteJob: vi.fn(), jobs: new Map() } as any);
  return render(
    <MemoryRouter>
      <ViewTaskModal todoId="t1" isAdmin onClose={vi.fn()} />
    </MemoryRouter>,
  );
}

async function write(text: string) {
  const box = await screen.findByPlaceholderText(/.+/, { selector: 'textarea[rows="3"]' });
  fireEvent.change(box, { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(box, { key: 'Enter' });
  });
  return box as HTMLTextAreaElement;
}

beforeEach(() => {
  continueJob = vi.fn().mockResolvedValue({ comment, job: { jobId: 'job_1', dispatched: true } });
  addComment = vi.fn().mockResolvedValue(comment);
  (globalThis as any).window.server = {
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
    todos: { getActivity: vi.fn().mockResolvedValue([]), listComments: vi.fn().mockResolvedValue([]), continueJob, addComment },
    toProxyUrl: (url: string) => url,
  };
});

afterEach(() => {
  cleanup();
  delete (globalThis as any).window.server;
});

describe('task composer — continuing the job', () => {
  it('on a task with a job, sends the words to the job (and keeps them on the task)', async () => {
    setup(baseTodo);
    const box = await write('Still broken for Queen Bee');

    expect(box.placeholder).toMatch(/job resumes/i);
    expect(continueJob).toHaveBeenCalledWith('t1', 'Still broken for Queen Bee', undefined);
    expect(addComment).not.toHaveBeenCalled();
    expect(await screen.findByText('Still broken for Queen Bee')).toBeTruthy();
    expect(box.value).toBe('');
  });

  it('says so when the comment landed but the agent did not start', async () => {
    continueJob.mockResolvedValue({ comment, job: { jobId: 'job_1', dispatched: false } });
    setup(baseTodo);
    await write('Still broken for Queen Bee');

    expect((await screen.findByRole('status')).textContent).toMatch(/agent didn.t start/i);
  });

  it('keeps the draft when nothing was recorded', async () => {
    continueJob.mockResolvedValue({ error: 'This task has no job to continue' });
    setup(baseTodo);
    const box = await write('Still broken for Queen Bee');

    expect((await screen.findByRole('status')).textContent).toMatch(/no job to continue/);
    expect(box.value).toBe('Still broken for Queen Bee');
  });

  it('on a task nothing has worked, is a plain comment', async () => {
    setup({ ...baseTodo, jobId: null, assignedAgentId: null, status: 'pending' } as unknown as Todo);
    const box = await write('Any thoughts?');

    expect(box.placeholder).toMatch(/Add a comment/);
    expect(addComment).toHaveBeenCalledWith('t1', 'Any thoughts?', undefined);
    expect(continueJob).not.toHaveBeenCalled();
  });
});
