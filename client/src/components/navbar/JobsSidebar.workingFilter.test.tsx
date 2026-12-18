// @vitest-environment jsdom
/**
 * "Working": a filter in the Jobs list's [⋯] over the jobs an agent is running
 * right now — the same jobs the Jobs tab's "(N working)" counts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSidebar } from './JobsSidebar';
import { useConnectionStore, useJobStore, useAuthStore, usePresenceStore, countProjectToolCounts } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import { useBranchStatusStore } from '../../stores/branchStatusStore';
import type { Job, Todo } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

const WS_ID = 'ws-123';
const PROJECT_ID = 'proj-abc';

function makeJob(over: Partial<Job>): Job {
  return {
    id: 'job-x',
    serverId: WS_ID,
    projectId: PROJECT_ID,
    agentId: null,
    name: 'Job X',
    status: 'completed',
    ownerUserId: null,
    channelId: null,
    todoId: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as Job;
}

function makeTodo(over: Partial<Todo>): Todo {
  return {
    id: 'todo-x',
    projectId: PROJECT_ID,
    channelId: 'c1',
    title: 'T',
    status: 'pending',
    isArchived: false,
    isDeleted: false,
    gitBranch: null,
    upvotes: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as Todo;
}

/**
 * Five jobs: two an agent is running (`working`, `running`) beside three
 * standing still — the list the reporter could not tell apart by eye.
 */
const JOBS: Job[] = [
  makeJob({ id: 'job-idle', name: 'Idle Job', status: 'idle', sortOrder: 0 }),
  makeJob({ id: 'job-working', name: 'Working Job', status: 'working', sortOrder: 1 }),
  makeJob({ id: 'job-help', name: 'Help Job', status: 'needs_help', sortOrder: 2 }),
  makeJob({ id: 'job-running', name: 'Running Job', status: 'running', sortOrder: 3 }),
  makeJob({ id: 'job-queued', name: 'Queued Job', status: 'queued', sortOrder: 4 }),
];

describe('JobsSidebar — the jobs working right now', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    useJobStore.setState({ jobs: new Map(JOBS.map((j) => [j.id, j])), selectedJobId: null, quickTaskProjectId: null });
    useTodoStore.setState({ todos: new Map<string, Todo>(), todoIndex: null });
    usePresenceStore.setState({ users: [] });
    useBranchStatusStore.setState({ pulls: new Map(), branches: new Map() });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    localStorage.clear();
  });

  const render = () => act(() => {
    root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
  });
  const rowNames = (): string[] =>
    Array.from(container.querySelectorAll('a[href^="/server/"]'))
      .map((a) => JOBS.find((job) => !!job.name && (a.textContent ?? '').includes(job.name))?.name ?? null)
      .filter((name): name is string => !!name);
  const openFilter = () => act(() => {
    (container.querySelector('button[aria-label="Filter jobs"]') as HTMLButtonElement).click();
  });
  const item = (label: string) => Array.from(document.body.querySelectorAll('[role="menuitemcheckbox"]'))
    .find((b) => (b.textContent ?? '').includes(label)) as HTMLButtonElement | undefined;
  const choose = (label: string) => {
    openFilter();
    act(() => { item(label)!.click(); });
  };
  const filterNamed = (label: string) => Array.from(container.querySelectorAll('span'))
    .some((el) => el.textContent === label);

  it('offers Working with the count the Jobs tab shows as "(N working)"', () => {
    const counts = countProjectToolCounts([PROJECT_ID], {
      jobs: new Map(JOBS.map((j) => [j.id, j])),
      todos: new Map(),
      mergeSettled: new Set<string>(),
    });
    expect(counts.get(PROJECT_ID)?.jobs?.active).toBe(2);
    render();
    openFilter();
    expect(item('Working')!.textContent).toContain('2');
    expect(item('Working')!.getAttribute('aria-checked')).toBe('false');
  });

  it('narrows the list to exactly those jobs, names the filter, and back', () => {
    render();
    expect(rowNames()).toEqual(['Idle Job', 'Working Job', 'Help Job', 'Running Job', 'Queued Job']);
    choose('Working');
    expect(rowNames()).toEqual(['Working Job', 'Running Job']);
    expect(filterNamed('Working')).toBe(true);
    choose('Working');
    expect(rowNames()).toEqual(['Idle Job', 'Working Job', 'Help Job', 'Running Job', 'Queued Job']);
    expect(filterNamed('Working')).toBe(false);
  });

  it('Working and Not merged replace each other', () => {
    render();
    choose('Working');
    choose('Not merged');
    expect(filterNamed('Not merged')).toBe(true);
    expect(filterNamed('Working')).toBe(false);
    openFilter();
    expect(item('Working')!.getAttribute('aria-checked')).toBe('false');
    expect(item('Not merged')!.getAttribute('aria-checked')).toBe('true');
  });

  it('says so when nothing is working', () => {
    useJobStore.setState({ jobs: new Map([[JOBS[0].id, JOBS[0]]]) });
    render();
    choose('Working');
    expect(rowNames()).toEqual([]);
    expect(container.textContent).toContain('No job is working right now');
  });
});
