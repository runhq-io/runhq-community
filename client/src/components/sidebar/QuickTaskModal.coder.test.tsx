// @vitest-environment jsdom
/**
 * New job's coder picker: Claude Code or Codex and its model, opening on the
 * person's last pick (kept by the workspace), and sent with the job started.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useJobStore, useProjectStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import type { Channel, NewJobCoderOptions } from '@runhq/server-protocol';

const PROJECT_ID = 'proj-coder';
const todoChannel = { id: 'chan-todo', name: 'todo', type: 'todo', projectId: PROJECT_ID, sortOrder: 0 } as unknown as Channel;

vi.mock('@runhq/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@runhq/ui')>();
  return { ...actual, useAgentEntityList: () => [], useChannelsByProject: () => [todoChannel] };
});
vi.mock('../../hooks/useProjectGithubLinked', () => ({ useProjectGithubLinked: () => ({ linked: true, loading: false }) }));
vi.mock('../../hooks/useRemoteBrowsers', () => ({ useHasOwnBrowser: () => false }));

import { QuickTaskModal } from './QuickTaskModal';

const offered = (last: NewJobCoderOptions['last']): NewJobCoderOptions => ({
  coders: [
    { kind: 'claude', label: 'Claude Code', loggedIn: true, models: [{ value: 'default', displayName: 'Default', description: '' }, { value: 'opus', displayName: 'Opus', description: '' }] },
    { kind: 'codex', label: 'Codex', loggedIn: true, models: [{ value: 'default', displayName: 'Default', description: '' }, { value: 'gpt-6-astra', displayName: 'GPT-6-Astra', description: '' }] },
  ],
  last,
});

describe('QuickTaskModal — coder', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createJob: ReturnType<typeof vi.fn>;
  let options: NewJobCoderOptions | null;

  beforeEach(() => {
    options = offered(null);
    (window as any).server = { jobs: { coderOptions: vi.fn(async () => options) } };
    createJob = vi.fn().mockResolvedValue('job-1');
    useJobStore.setState({ createJob: createJob as never });
    useTodoStore.setState({ createTodo: vi.fn().mockResolvedValue('todo-1') as never });
    useProjectStore.setState({ projects: new Map() });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (window as any).server;
  });

  const render = async () => {
    act(() => root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={vi.fn()} onShowJobs={vi.fn()} onSelectJob={vi.fn()} />));
    await act(async () => { await Promise.resolve(); });
  };
  const picker = () => container.querySelector('[data-testid="quick-task-coder"]') as HTMLSelectElement | null;
  const pick = (value: string) => {
    act(() => {
      picker()!.value = value;
      picker()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const type = (text: string) => {
    const textarea = container.querySelector('textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const start = async () => {
    const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Start job'))!;
    act(() => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
  };

  it('offers every coder’s models, and starts on Claude Code’s default when nothing was picked before', async () => {
    await render();
    const labels = Array.from(picker()!.options).map((o) => o.textContent);
    expect(labels).toEqual(['Claude Code · Default', 'Claude Code · Opus', 'Codex · Default', 'Codex · GPT-6-Astra']);
    type('Fix the signup form');
    await start();
    expect(createJob.mock.calls[0][0].coder).toEqual({ kind: 'claude', model: null });
  });

  it('opens on the last pick', async () => {
    options = offered({ kind: 'codex', model: 'gpt-6-astra' });
    await render();
    expect(picker()!.value).toBe('codex:gpt-6-astra');
    type('Fix the signup form');
    await start();
    expect(createJob.mock.calls[0][0].coder).toEqual({ kind: 'codex', model: 'gpt-6-astra' });
  });

  it('starts the job on what is picked here', async () => {
    await render();
    pick('claude:opus');
    type('Fix the signup form');
    await start();
    expect(createJob.mock.calls[0][0].coder).toEqual({ kind: 'claude', model: 'opus' });
  });

  it('a workspace that cannot answer shows no picker, and the job runs the default coder', async () => {
    options = null;
    await render();
    expect(picker()).toBeNull();
    type('Fix the signup form');
    await start();
    expect(createJob.mock.calls[0][0].coder).toBeUndefined();
  });
});
