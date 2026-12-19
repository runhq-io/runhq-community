// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { clearJobStarts, retryJobStart, useJobStartsStore, useJobStore, useProjectStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import type { Channel } from '@runhq/server-protocol';

const PROJECT_ID = 'proj-abc';
// What the page does with onShowJobs: brings this project's Jobs list forward.
const showJobs = () => useProjectStore.setState({ selectedProjectId: PROJECT_ID } as never);
const TODO_CHANNEL_ID = 'chan-todo';

const todoChannel: Channel = {
  id: TODO_CHANNEL_ID,
  name: 'todo',
  type: 'todo',
  projectId: PROJECT_ID,
  sortOrder: 0,
} as unknown as Channel;

// The modal pulls its agent list and channel list from @runhq/ui hooks. Stub
// them so the test controls the inputs without standing up the full stores.
vi.mock('@runhq/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@runhq/ui')>();
  return {
    ...actual,
    useAgentEntityList: () => [],
    useChannelsByProject: () => [todoChannel],
  };
});

// The isolated-branch toggle is gated on the project being connected to GitHub.
// Drive that signal directly so the tests don't depend on a live workspace
// server. `githubState` is mutated per-test (default: connected).
const githubState = { linked: true, loading: false };
vi.mock('../../hooks/useProjectGithubLinked', () => ({
  useProjectGithubLinked: () => githubState,
}));

import { QuickTaskModal } from './QuickTaskModal';

describe('QuickTaskModal — "Track this job" does not duplicate the description as a command', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createJob: ReturnType<typeof vi.fn>;
  let createTodo: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearJobStarts();
    // Default to a GitHub-connected project; the not-connected case overrides.
    githubState.linked = true;
    githubState.loading = false;
    createJob = vi.fn().mockResolvedValue('job-1');
    createTodo = vi.fn().mockResolvedValue('todo-1');
    useJobStore.setState({ createJob: createJob as any });
    useTodoStore.setState({ createTodo: createTodo as any });
    // Default: project has no working folder, so the worktree toggle is hidden.
    useProjectStore.setState({ projects: new Map() });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  function render() {
    act(() => {
      root.render(
        <QuickTaskModal projectId={PROJECT_ID} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />
      );
    });
  }

  function typeDescription(text: string) {
    const textarea = container.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  const createAsTodoBox = () => container.querySelector('input[type="checkbox"]') as HTMLInputElement;

  function setCreateAsTodo(want: boolean) {
    const checkbox = createAsTodoBox();
    if (checkbox.checked === want) return;
    act(() => { checkbox.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }

  function clickStart() {
    const startBtn = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('Start job'))!;
    act(() => { startBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }

  describe('Save', () => {
    const saveButton = () => Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === 'Save') as HTMLButtonElement;
    const clickSave = async () => {
      await act(async () => { saveButton().dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    };

    it('stays usable with the words kept when saving throws', async () => {
      createTodo.mockRejectedValueOnce(new Error('network down'));
      render();
      typeDescription('Keep this for later');
      await clickSave();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('save the job');
      expect(saveButton().disabled, 'a failed save must not lock the button').toBe(false);
      expect(container.querySelector('textarea')!.value).toBe('Keep this for later');
      await clickSave();
      expect(createTodo).toHaveBeenCalledTimes(2);
    });
  });

  it('is checked by default', () => {
    render();
    expect(createAsTodoBox().checked).toBe(true);
  });

  it('creates a todo and a job WITHOUT a redundant `command` seed', async () => {
    render();
    typeDescription('Add a dark-mode toggle to settings');
    clickStart();
    // Let the async submit handler resolve.
    await act(async () => { await Promise.resolve(); });

    expect(createTodo).toHaveBeenCalledTimes(1);
    expect(createJob).toHaveBeenCalledTimes(1);
    const payload = createJob.mock.calls[0][0];
    expect(payload.todoId).toBe('todo-1');
    // The todo's description already captures the intent; the command field
    // must be left empty so the linked task doesn't mirror the description.
    expect(payload.command).toBeUndefined();
  });

  it('still seeds `command` when NOT creating a backing todo', async () => {
    render();
    typeDescription('Add a dark-mode toggle to settings');
    setCreateAsTodo(false);
    clickStart();
    await act(async () => { await Promise.resolve(); });

    expect(createTodo).not.toHaveBeenCalled();
    expect(createJob).toHaveBeenCalledTimes(1);
    const payload = createJob.mock.calls[0][0];
    expect(payload.todoId).toBeUndefined();
    expect(payload.command).toBe('Add a dark-mode toggle to settings');
  });

  it('Start: names no agent, closes the modal and opens the job once it exists', async () => {
    // Nobody picks an agent: there is no Agent row and the job names none —
    // the workspace runs it on its built-in coder (80b3207da, which retired
    // the "+ New Agent" one-off this test used to start through). The submit
    // once reached into a store setter deleted with the agent chat pane
    // (`setOpenChatForJob`) AFTER the job was created: the throw was
    // swallowed, so the job existed but the modal stayed open and nothing
    // navigated to it.
    const onClose = vi.fn();
    const onSelectJob = vi.fn();
    act(() => {
      root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={onClose} onShowJobs={showJobs} onSelectJob={onSelectJob} />);
    });
    typeDescription('Add a dark-mode toggle to settings');
    clickStart();
    await act(async () => { await Promise.resolve(); });

    expect(createJob).toHaveBeenCalledTimes(1);
    expect(container.querySelector('select')).toBeNull();
    expect(createJob.mock.calls[0][0]).not.toHaveProperty('agentId');
    expect(createJob.mock.calls[0][0]).not.toHaveProperty('agentConfig');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelectJob).toHaveBeenCalledWith('job-1');
  });

  it('Start on a phone (no onShowJobs/onSelectJob): closes and starts the job, and the screen stays as it is', async () => {
    const onClose = vi.fn();
    useJobStore.setState({ selectedJobId: null } as never);
    act(() => {
      root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={onClose} />);
    });
    typeDescription('Add a dark-mode toggle to settings');
    clickStart();
    await act(async () => { await Promise.resolve(); });

    expect(createJob).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useJobStartsStore.getState().starts.size).toBe(0);
    expect(useJobStore.getState().selectedJobId).toBeNull();
  });

  describe('clicking outside the dialog', () => {
    const backdrop = () => container.firstElementChild as HTMLElement;
    const discardPrompt = () => document.body.textContent?.includes('Discard this task?');

    it('with something typed: stays open and asks nothing', () => {
      const onClose = vi.fn();
      act(() => {
        root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={onClose} onShowJobs={showJobs} onSelectJob={vi.fn()} />);
      });
      typeDescription('Half-written brief');
      act(() => { backdrop().dispatchEvent(new MouseEvent('click', { bubbles: true })); });

      expect(onClose).not.toHaveBeenCalled();
      expect(discardPrompt()).toBe(false);
      expect(container.querySelector('textarea')!.value).toBe('Half-written brief');
    });

    it('with something typed: the X still asks before discarding', () => {
      const onClose = vi.fn();
      act(() => {
        root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={onClose} onShowJobs={showJobs} onSelectJob={vi.fn()} />);
      });
      typeDescription('Half-written brief');
      const x = container.querySelector('button[aria-label="Close"]')!;
      act(() => { x.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

      expect(onClose).not.toHaveBeenCalled();
      expect(discardPrompt()).toBe(true);
    });

    it('empty: closes', () => {
      const onClose = vi.fn();
      act(() => {
        root.render(<QuickTaskModal projectId={PROJECT_ID} onClose={onClose} onShowJobs={showJobs} onSelectJob={vi.fn()} />);
      });
      act(() => { backdrop().dispatchEvent(new MouseEvent('click', { bubbles: true })); });

      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('hides the isolated-branch toggle on non-git projects', () => {
    render();
    typeDescription('Add a dark-mode toggle to settings');
    // Only the "Track this job" checkbox should be present — no working
    // folder means no isolated-branch option.
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(1);
  });

  describe('git-backed project', () => {
    beforeEach(() => {
      useProjectStore.setState({
        projects: new Map([[PROJECT_ID, { id: PROJECT_ID, startingFolder: '/work/proj' } as any]]),
      });
    });

    it('shows the isolated-branch toggle (default ON) only while "Track this job" is checked, and passes the worktree flags through', async () => {
      render();
      typeDescription('Add a dark-mode toggle to settings');
      // Without a todo, the worktree toggle is hidden.
      setCreateAsTodo(false);
      expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(1);

      setCreateAsTodo(true);
      // Now both checkboxes are present and the worktree one defaults ON.
      const checkboxes = container.querySelectorAll('input[type="checkbox"]');
      expect(checkboxes.length).toBe(2);
      expect((checkboxes[1] as HTMLInputElement).checked).toBe(true);

      clickStart();
      await act(async () => { await Promise.resolve(); });

      expect(createTodo).toHaveBeenCalledTimes(1);
      expect(createTodo.mock.calls[0][0].useWorktree).toBe(true);
      expect(createJob).toHaveBeenCalledTimes(1);
      expect(createJob.mock.calls[0][0].createBranch).toBe(true);
    });

    it('omits the worktree flags when the toggle is unchecked', async () => {
      render();
      typeDescription('Add a dark-mode toggle to settings');

      // Uncheck the isolated-branch toggle.
      const worktreeCheckbox = container.querySelectorAll('input[type="checkbox"]')[1] as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'checked')!.set!;
      act(() => {
        setter.call(worktreeCheckbox, false);
        worktreeCheckbox.dispatchEvent(new Event('click', { bubbles: true }));
      });

      clickStart();
      await act(async () => { await Promise.resolve(); });

      expect(createTodo.mock.calls[0][0].useWorktree).toBe(false);
      expect(createJob.mock.calls[0][0].createBranch).toBeUndefined();
    });

    it('disables + unchecks the toggle and forces the worktree flags off when the repo is NOT connected to GitHub', async () => {
      githubState.linked = false;
      githubState.loading = false;
      render();
      typeDescription('Add a dark-mode toggle to settings');

      const worktreeCheckbox = container.querySelectorAll('input[type="checkbox"]')[1] as HTMLInputElement;
      expect(worktreeCheckbox.disabled).toBe(true);
      expect(worktreeCheckbox.checked).toBe(false);
      // The disabled state offers a way to connect GitHub.
      const connect = Array.from(container.querySelectorAll('button'))
        .find((b) => /connect github/i.test(b.textContent || ''));
      expect(connect).toBeTruthy();

      clickStart();
      await act(async () => { await Promise.resolve(); });

      expect(createTodo.mock.calls[0][0].useWorktree).toBe(false);
      expect(createJob.mock.calls[0][0].createBranch).toBeUndefined();
    });
  });
});

describe('QuickTaskModal — opened pre-filled (a seed)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let createJob: ReturnType<typeof vi.fn>;
  let createTodo: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearJobStarts();
    githubState.linked = true;
    githubState.loading = false;
    createJob = vi.fn().mockResolvedValue('job-1');
    createTodo = vi.fn().mockResolvedValue('todo-1');
    useJobStore.setState({ createJob: createJob as any });
    useTodoStore.setState({ createTodo: createTodo as any });
    useProjectStore.setState({ projects: new Map() });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
  });

  const seed = (onTaskFiled = vi.fn()) => ({
    title: 'Fix failed deploy to staging',
    description: 'The deploy to staging failed.\n\nCommand: `bin/deploy patch`',
    onTaskFiled,
  });

  function clickStart() {
    const startBtn = Array.from(container.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('Start job'))!;
    act(() => { startBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }

  it('opens with the brief typed and names what it is for', () => {
    act(() => {
      root.render(<QuickTaskModal projectId={PROJECT_ID} seed={seed()} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />);
    });
    expect(container.querySelector('textarea')!.value).toContain('Command: `bin/deploy patch`');
    expect(container.textContent).toContain('New job');
    expect(container.textContent).toContain('Fix failed deploy to staging');
  });

  describe('Deploy until it works', () => {
    const withLoop = (arm: Mock<(todoId: string) => Promise<void>>, unavailable: string | null = null) => ({
      ...seed(),
      deployLoop: { environmentName: 'staging', unavailable, brief: 'HOW IT SHIPS', arm },
    });
    const box = () => container.querySelector('[data-testid="quick-task-deploy-loop"]') as HTMLInputElement;
    // A git-backed project, where a job can have its own branch.
    beforeEach(() => {
      useProjectStore.setState({ projects: new Map([[PROJECT_ID, { id: PROJECT_ID, startingFolder: '/repo' }]]) as never });
    });
    const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); }); };

    it('is off by default: nothing is armed and the brief is as typed', async () => {
      const arm = vi.fn().mockResolvedValue(undefined);
      act(() => { root.render(<QuickTaskModal projectId={PROJECT_ID} seed={withLoop(arm)} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />); });
      expect(box().checked).toBe(false);
      clickStart();
      await settle();
      expect(arm).not.toHaveBeenCalled();
      expect(createTodo.mock.calls[0][0].description).not.toContain('HOW IT SHIPS');
    });

    it('ticked: tells the job how its work ships, and arms the task before the job starts', async () => {
      const order: string[] = [];
      const arm = vi.fn(async () => { order.push('arm'); });
      createJob.mockImplementation(async () => { order.push('job'); return 'job-1'; });
      act(() => { root.render(<QuickTaskModal projectId={PROJECT_ID} seed={withLoop(arm)} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />); });
      act(() => { box().click(); });
      clickStart();
      await settle();
      expect(createTodo.mock.calls[0][0].description).toContain('HOW IT SHIPS');
      // Whatever the branch default: it ships through the branch's pull request.
      expect(createTodo.mock.calls[0][0].useWorktree).toBe(true);
      expect(arm).toHaveBeenCalledWith('todo-1');
      expect(order).toEqual(['arm', 'job']);
    });

    const branchBox = () => Array.from(container.querySelectorAll('label'))
      .find((l) => l.textContent?.includes('Run on an isolated branch'))!.querySelector('input') as HTMLInputElement;

    it('unticking goes back to the branch choice the person had', () => {
      act(() => { root.render(<QuickTaskModal projectId={PROJECT_ID} seed={withLoop(vi.fn())} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />); });
      act(() => { branchBox().click(); });
      expect(branchBox().checked).toBe(false);
      act(() => { box().click(); });
      expect(branchBox().checked).toBe(true);
      act(() => { box().click(); });
      expect(branchBox().checked).toBe(false);
    });

    it('turning the branch off unticks it, and it stays off', () => {
      act(() => { root.render(<QuickTaskModal projectId={PROJECT_ID} seed={withLoop(vi.fn())} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />); });
      act(() => { box().click(); });
      act(() => { branchBox().click(); });
      expect(box().checked).toBe(false);
      expect(branchBox().checked).toBe(false);
    });

    it('stops with the reason when it cannot be turned on, and the next Start reuses the task', async () => {
      const arm = vi.fn().mockRejectedValueOnce(new Error('Nope')).mockResolvedValue(undefined);
      act(() => { root.render(<QuickTaskModal projectId={PROJECT_ID} seed={withLoop(arm)} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />); });
      act(() => { box().click(); });
      clickStart();
      await settle();
      expect(createJob).not.toHaveBeenCalled();
      const [start] = useJobStartsStore.getState().starts.values();
      expect(start).toMatchObject({ state: 'failed', error: 'Nope' });
      await act(async () => { retryJobStart(start.key); });
      await settle();
      expect(createTodo).toHaveBeenCalledTimes(1);
      expect(createJob).toHaveBeenCalledTimes(1);
    });

    it('cannot be ticked when the environment cannot ship by itself, and says why', () => {
      act(() => { root.render(<QuickTaskModal projectId={PROJECT_ID} seed={withLoop(vi.fn(), 'Needs a GitHub repository')} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />); });
      expect(box().disabled).toBe(true);
      expect(box().closest('label')!.title).toBe('Needs a GitHub repository');
    });
  });

  it('files the task under the seed title, tells the seed its id, then starts the job on it', async () => {
    const onTaskFiled = vi.fn();
    const onSelectJob = vi.fn();
    act(() => {
      root.render(<QuickTaskModal projectId={PROJECT_ID} seed={seed(onTaskFiled)} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={onSelectJob} />);
    });
    clickStart();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(createTodo).toHaveBeenCalledTimes(1);
    expect(createTodo.mock.calls[0][0]).toMatchObject({
      channelId: TODO_CHANNEL_ID,
      title: 'Fix failed deploy to staging',
      description: expect.stringContaining('Command: `bin/deploy patch`'),
    });
    expect(onTaskFiled).toHaveBeenCalledWith('todo-1');
    expect(createJob.mock.calls[0][0]).toMatchObject({ projectId: PROJECT_ID, todoId: 'todo-1' });
    expect(onSelectJob).toHaveBeenCalledWith('job-1');
  });

  it('reports the task once and reuses it when the job fails to start and Retry is pressed', async () => {
    const onTaskFiled = vi.fn();
    createJob.mockResolvedValueOnce(null);
    act(() => {
      root.render(<QuickTaskModal projectId={PROJECT_ID} seed={seed(onTaskFiled)} onClose={vi.fn()} onShowJobs={showJobs} onSelectJob={vi.fn()} />);
    });
    clickStart();
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    const [start] = useJobStartsStore.getState().starts.values();
    expect(start.state).toBe('failed');
    await act(async () => { retryJobStart(start.key); });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(createTodo).toHaveBeenCalledTimes(1);
    expect(onTaskFiled).toHaveBeenCalledTimes(1);
    expect(createJob).toHaveBeenCalledTimes(2);
    expect(createJob.mock.calls[1][0].todoId).toBe('todo-1');
  });
});
