// @vitest-environment jsdom
/**
 * "Use my browser" on the New job form: offered only to a member with a browser connected
 * (of either kind), off unless chosen, and sent with the job only when ticked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useJobStore, useProjectStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import type { Channel } from '@runhq/server-protocol';

const PROJECT_ID = 'proj-browser';
const todoChannel = { id: 'chan-todo', name: 'todo', type: 'todo', projectId: PROJECT_ID, sortOrder: 0 } as unknown as Channel;

vi.mock('@runhq/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@runhq/ui')>();
  return { ...actual, useAgentEntityList: () => [], useChannelsByProject: () => [todoChannel] };
});
vi.mock('../../hooks/useProjectGithubLinked', () => ({ useProjectGithubLinked: () => ({ linked: true, loading: false }) }));
const browser = { connected: true };
vi.mock('../../hooks/useRemoteBrowsers', () => ({ useHasOwnBrowser: () => browser.connected }));

import { QuickTaskModal } from './QuickTaskModal';

describe('QuickTaskModal — Use my browser', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createJob: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    browser.connected = true;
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
  });

  const render = () => act(() => root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={vi.fn()} onShowJobs={vi.fn()} onSelectJob={vi.fn()} />));
  const browserBox = () => container.querySelector('[data-testid="quick-task-use-browser"]') as HTMLInputElement | null;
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

  it('is not offered without a browser connected', () => {
    browser.connected = false;
    render();
    expect(browserBox()).toBeNull();
  });

  it('says plainly “Use my browser” — nothing private about it', () => {
    render();
    const label = browserBox()!.closest('label')!;
    expect(label.textContent).toBe('Use my browser');
    expect(container.textContent).not.toContain('(private)');
  });

  it('is off unless chosen', async () => {
    render();
    expect(browserBox()!.checked).toBe(false);
    type('Fix the signup form');
    await start();
    expect(createJob.mock.calls[0][0].remoteBrowser).toBeUndefined();
  });

  it('ticked, the job is started with the member’s browser', async () => {
    render();
    act(() => { browserBox()!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    type('Export last month’s invoices from the billing dashboard');
    await start();
    expect(createJob.mock.calls[0][0]).toMatchObject({ remoteBrowser: true });
  });
});
