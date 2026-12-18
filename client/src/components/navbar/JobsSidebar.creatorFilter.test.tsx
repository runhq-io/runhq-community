// @vitest-environment jsdom
/**
 * "Created by" in the Jobs filter: Pending narrowed to one member's jobs, or to
 * the widget's, named under the tabs with its way out.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Todo } from '@runhq/server-protocol';
import {
  resetTodoCommentCounts,
  useChannelStore,
  useConnectionStore,
  useJobStore,
  useTodoStore,
  useUserDirectoryStore,
} from '@runhq/ui';
import { JobsSidebar } from './JobsSidebar';
import { taskCreators } from './taskCreators';

const WS = 'ws_1';
const task = (over: Partial<Todo>): Todo => ({
  id: 't1', projectId: 'p1', channelId: 'c1', title: 'A ticket', status: 'pending', upvotes: 0, createdAt: 1, updatedAt: 1,
  isArchived: false, isDeleted: false, jobId: null, ...over,
} as unknown as Todo);
const members = new Map([
  ['u-ann', { name: 'Ann', avatarUrl: null }],
  ['u-bo', { name: 'Bo', avatarUrl: null }],
]);

const seed = (tasks: Todo[]) => {
  useJobStore.setState({ jobs: new Map(), selectedJobId: null, loadArchivedJobs: vi.fn(async () => {}) } as never);
  useTodoStore.setState({ todos: new Map(tasks.map((t) => [t.id, t])), fetchSettledPage: vi.fn(async () => ({ total: 0 })) } as never);
};
const openFilter = () => fireEvent.click(screen.getByRole('button', { name: 'Filter jobs' }));
const creatorChoices = () => within(screen.getByRole('group', { name: 'Created by' })).getAllByRole('menuitemcheckbox');
const pendingTitles = () => within(screen.getByTestId('jobs-not-started')).getAllByRole('link').map((r) => r.textContent);

beforeEach(() => {
  localStorage.clear();
  resetTodoCommentCounts();
  useChannelStore.setState({ channels: new Map() });
  useConnectionStore.setState({ serverId: WS });
  useUserDirectoryStore.setState({ byServer: new Map([[WS, members]]) });
  (window as unknown as { server: unknown }).server = { todos: { listActivityBatch: vi.fn(async () => ({})) } };
});
afterEach(cleanup);

// The reported board: Ann files as a member AND through the widget (another
// id, her app name); Vic is a widget user and no member at all; Cy was a member.
const tasks = [
  task({ id: 'a', title: 'Ann as member', createdByType: 'member', createdBy: 'u-ann', createdByName: 'Ann' }),
  task({ id: 'b', title: 'Ann again', createdByType: 'member', createdBy: 'u-ann', createdByName: 'Ann' }),
  task({ id: 'c', title: 'Bo as member', createdByType: 'member', createdBy: 'u-bo', createdByName: 'Bo' }),
  task({ id: 'd', title: 'Ann via widget', createdByType: 'external', createdBy: 'wu-1', createdByName: 'Ann' }),
  task({ id: 'e', title: 'Vic via widget', createdByType: 'external', createdBy: 'wu-2', createdByName: 'Vic' }),
  task({ id: 'f', title: 'From a former member', createdByType: 'member', createdBy: 'u-cy', createdByName: 'Cy' }),
];

describe('JobsSidebar — Created by', () => {
  it('offers each member once and the widget as one choice — never widget users or former members', () => {
    seed(tasks);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    openFilter();
    expect(creatorChoices().map((c) => c.textContent)).toEqual(['AAnn2', 'BBo1', 'Widget2']);
  });

  it('narrows Pending to a member, from any tab, and clears from the strip', () => {
    seed(tasks);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    openFilter();
    fireEvent.click(creatorChoices()[0]!);
    expect(screen.getByRole('tab', { name: /^pending/i }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Created by Ann')).toBeTruthy();
    expect(pendingTitles()).toEqual([expect.stringContaining('Ann as member'), expect.stringContaining('Ann again')]);
    fireEvent.click(screen.getByRole('button', { name: 'Show every pending job' }));
    expect(pendingTitles()).toHaveLength(6);
  });

  it('narrows Pending to what came through the widget', () => {
    seed(tasks);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    openFilter();
    fireEvent.click(within(screen.getByRole('group', { name: 'Created by' })).getByRole('menuitemcheckbox', { name: /widget/i }));
    expect(screen.getByText('From the widget')).toBeTruthy();
    expect(pendingTitles()).toEqual([expect.stringContaining('Ann via widget'), expect.stringContaining('Vic via widget')]);
  });

  it('is cleared by leaving Pending', () => {
    seed(tasks);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    openFilter();
    fireEvent.click(creatorChoices()[1]!);
    expect(pendingTitles()).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: /^active/i }));
    fireEvent.click(screen.getByRole('tab', { name: /^pending/i }));
    expect(pendingTitles()).toHaveLength(6);
  });

  it('is not offered when there is only one choice', () => {
    seed([tasks[0]!, tasks[1]!, tasks[5]!]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    openFilter();
    expect(screen.queryByRole('group', { name: 'Created by' })).toBeNull();
  });
});

describe('taskCreators', () => {
  it('puts you first, then members by count, then the widget; agents and the system get no choice', () => {
    const list = taskCreators([
      task({ id: '1', createdByType: 'member', createdBy: 'u-ann' }),
      task({ id: '2', createdByType: 'member', createdBy: 'u-bo' }),
      task({ id: '3', createdByType: 'member', createdBy: 'u-bo' }),
      task({ id: '4', createdByType: 'external', createdBy: 'u-ann', createdByName: 'Ann' }),
      task({ id: '5', createdByType: 'agent', createdByName: 'Coder' }),
      task({ id: '6', createdByType: 'system' }),
    ], { currentUserId: 'u-ann', members });
    expect(list.map((c) => [c.kind, c.name, c.count])).toEqual([
      ['member', 'Ann', 1], ['member', 'Bo', 2], ['widget', 'Widget', 1],
    ]);
  });
});
