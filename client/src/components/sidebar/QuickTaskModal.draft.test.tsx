// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { clearJobStarts, editJobStart, retryJobStart, useAuthStore, useConnectionStore, useJobStartsStore, useJobStore, useProjectStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import type { Channel, FormDraftRecord } from '@runhq/server-protocol';

const PROJECT_ID = 'proj-abc';

const todoChannel: Channel = {
  id: 'chan-todo',
  name: 'todo',
  type: 'todo',
  projectId: PROJECT_ID,
  sortOrder: 0,
} as unknown as Channel;

vi.mock('@runhq/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@runhq/ui')>();
  return {
    ...actual,
    useAgentEntityList: () => [],
    useChannelsByProject: () => [todoChannel],
  };
});

vi.mock('../../hooks/useProjectGithubLinked', () => ({
  useProjectGithubLinked: () => ({ linked: true, loading: false }),
}));

// The workspace server's copy of the draft. `serverRows` is what it holds;
// `reachable` false makes every request fail like a dropped connection.
const server = { reachable: true, rows: new Map<string, FormDraftRecord>() };
vi.mock('../../api/formDrafts', () => ({
  getFormDraft: vi.fn(async (kind: string) => {
    if (!server.reachable) throw new Error('Failed to fetch');
    return server.rows.get(kind) ?? null;
  }),
  putFormDraft: vi.fn(async (kind: string, record: FormDraftRecord) => {
    if (!server.reachable) throw new Error('Failed to fetch');
    const prev = server.rows.get(kind);
    if (!prev || record.updatedAt >= prev.updatedAt) server.rows.set(kind, record);
    return server.rows.get(kind);
  }),
}));

import { QuickTaskModal } from './QuickTaskModal';
import { flushFormDrafts, resetFormDraftSyncForTest } from '../../stores/formDraftSync';

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('QuickTaskModal — the unsent job survives a reload', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createJob: ReturnType<typeof vi.fn>;
  let onClose: Mock<() => void>;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearJobStarts();
    localStorage.clear();
    resetFormDraftSyncForTest();
    server.reachable = true;
    server.rows.clear();
    useConnectionStore.setState({ serverId: 'ws_1', connected: true });
    useAuthStore.setState({ user: { id: 'user_1' } as any });
    createJob = vi.fn().mockResolvedValue('job-1');
    useJobStore.setState({ createJob: createJob as any });
    useTodoStore.setState({ createTodo: vi.fn().mockResolvedValue('todo-1') as any });
    useProjectStore.setState({ projects: new Map() });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onClose = vi.fn();
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    useConnectionStore.setState({ serverId: null, connected: false });
  });

  function mount() {
    act(() => {
      root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={onClose} onShowJobs={vi.fn()} onSelectJob={vi.fn()} />);
    });
  }

  /** A page reload: the modal's whole tree goes away and comes back. */
  function reload() {
    act(() => { root.unmount(); });
    resetFormDraftSyncForTest();
    root = createRoot(container);
    mount();
  }

  const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement;

  function type(text: string) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(textarea(), text);
      textarea().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function click(label: string) {
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!;
    act(() => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }

  it('brings back what was typed after a reload', async () => {
    mount();
    await settle();
    type('when my network is low it shows the wrong banner');
    reload();
    expect(textarea().value).toBe('when my network is low it shows the wrong banner');
  });

  it('keeps the "Track this job" choice with the text', async () => {
    mount();
    await settle();
    type('a task');
    const box = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.checked).toBe(true);
    act(() => { box.click(); });
    reload();
    expect((container.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false);
  });

  it('lands on the workspace server too, so another browser gets it', async () => {
    vi.useFakeTimers();
    try {
      mount();
      type('typed on the laptop');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    } finally {
      vi.useRealTimers();
    }
    const row = server.rows.get('job');
    expect(row && JSON.parse(row.draft!).description).toBe('typed on the laptop');

    // A fresh browser: nothing local, the server copy is adopted.
    localStorage.clear();
    reload();
    await settle();
    expect(textarea().value).toBe('typed on the laptop');
  });

  it('keeps the draft locally while the server is unreachable and sends it once it is back', async () => {
    mount();
    await settle();
    server.reachable = false;
    type('written during the outage');
    await act(async () => { await flushFormDrafts(); });
    expect(server.rows.get('job')).toBeUndefined();

    reload();
    expect(textarea().value).toBe('written during the outage');

    server.reachable = true;
    await act(async () => { await flushFormDrafts(); });
    expect(JSON.parse(server.rows.get('job')!.draft!).description).toBe('written during the outage');
  });

  it('starts the next job empty once this one was started', async () => {
    mount();
    await settle();
    type('ship it');
    click('Start job');
    await settle();
    expect(createJob).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    reload();
    await settle();
    expect(textarea().value).toBe('');
    expect(server.rows.get('job')?.draft).toBeNull();
  });

  // The dialog closes the moment Start is pressed; the start finishes in the
  // background (jobStarts), and a failure is reported on its row in the list.
  const onlyStart = () => {
    const starts = Array.from(useJobStartsStore.getState().starts.values());
    expect(starts).toHaveLength(1);
    return starts[0];
  };

  it('closes at once and shows the start in the list while it is in flight', async () => {
    let finish!: (id: string | null) => void;
    createJob.mockReturnValue(new Promise((r) => { finish = r; }));
    mount();
    await settle();
    type('takes a while');
    click('Start job');
    await settle();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onlyStart()).toMatchObject({ projectId: PROJECT_ID, title: 'takes a while', state: 'starting' });
    await act(async () => { finish('job-1'); });
    await settle();
    expect(useJobStartsStore.getState().starts.size).toBe(0);
  });

  it('a start that failed says why on its row; the dialog is already gone', async () => {
    createJob.mockResolvedValue(null);
    mount();
    await settle();
    type('started while offline');
    click('Start job');
    await settle();
    expect(onClose).toHaveBeenCalled();
    expect(onlyStart()).toMatchObject({ state: 'failed', error: 'The job was saved, but it couldn’t start.', editable: false });
  });

  it('Retry after the job failed reuses the task it already created', async () => {
    const createTodo = vi.fn().mockResolvedValue('todo-1');
    useTodoStore.setState({ createTodo: createTodo as any });
    createJob.mockResolvedValueOnce(null).mockResolvedValueOnce('job-1');
    mount();
    await settle();
    type('a task with a job');
    click('Start job');
    await settle();
    expect(onlyStart().state).toBe('failed');
    await act(async () => { retryJobStart(onlyStart().key); });
    await settle();
    expect(createTodo).toHaveBeenCalledTimes(1);
    expect(createJob).toHaveBeenCalledTimes(2);
    expect(createJob.mock.calls[1][0].todoId).toBe('todo-1');
    expect(useJobStartsStore.getState().starts.size).toBe(0);
  });

  it('does not fall back to a task-less job when the task could not be created; Edit puts it back in the dialog', async () => {
    useTodoStore.setState({ createTodo: vi.fn().mockResolvedValue(null) as any });
    mount();
    await settle();
    type('needs its own branch');
    click('Start job');
    await settle();
    expect(createJob).not.toHaveBeenCalled();
    const start = onlyStart();
    expect(start).toMatchObject({ state: 'failed', error: 'Couldn’t create the job.', editable: true });
    act(() => { root.unmount(); });
    act(() => { editJobStart(start.key); });
    expect(useJobStore.getState().quickTaskProjectId).toBe(PROJECT_ID);
    expect(useJobStartsStore.getState().starts.size).toBe(0);
    resetFormDraftSyncForTest();
    root = createRoot(container);
    mount();
    expect(textarea().value).toBe('needs its own branch');
  });

  it('adopting the server copy into an untouched form writes nothing back', async () => {
    const { putFormDraft } = await import('../../api/formDrafts');
    // Written by an older client: only some of the keys.
    server.rows.set('job', { draft: JSON.stringify({ projectId: PROJECT_ID, description: 'from the phone' }), updatedAt: 1 });
    vi.useFakeTimers();
    try {
      mount();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    } finally {
      vi.useRealTimers();
    }
    expect(textarea().value).toBe('from the phone');
    expect(putFormDraft).not.toHaveBeenCalled();
    expect(server.rows.get('job')!.updatedAt).toBe(1);
    // Nor is a newer local write left waiting to go out.
    expect(JSON.parse(localStorage.getItem('runhq:formDraft:ws_1:user_1:job')!)).toMatchObject({ updatedAt: 1, synced: true });
  });

  it('a job draft belongs to its project: another project opens empty and leaves it alone', async () => {
    mount();
    await settle();
    type('for this project');
    act(() => { root.unmount(); });
    root = createRoot(container);
    act(() => {
      root.render(<QuickTaskModal projectId="proj-other" onClose={onClose} onShowJobs={vi.fn()} onSelectJob={vi.fn()} />);
    });
    await settle();
    expect(textarea().value).toBe('');
    reload();
    expect(textarea().value).toBe('for this project');
  });

  it('forgets the draft when the person discards it', async () => {
    mount();
    await settle();
    type('never mind');
    click('Cancel');
    const discard = Array.from(document.body.querySelectorAll('button')).find((b) => /discard/i.test(b.textContent ?? ''))!;
    act(() => { discard.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onClose).toHaveBeenCalled();
    reload();
    expect(textarea().value).toBe('');
  });

  it('does not let a stale server copy overwrite a clear made offline', async () => {
    server.rows.set('job', { draft: JSON.stringify({ projectId: PROJECT_ID, description: 'old' }), updatedAt: 1 });
    mount();
    await settle();
    expect(textarea().value).toBe('old');
    server.reachable = false;
    click('Cancel');
    const discard = Array.from(document.body.querySelectorAll('button')).find((b) => /discard/i.test(b.textContent ?? ''))!;
    act(() => { discard.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await settle();

    server.reachable = true;
    reload();
    await settle();
    expect(textarea().value).toBe('');
    expect(server.rows.get('job')?.draft).toBeNull();
  });
});
