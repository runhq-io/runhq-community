// @vitest-environment jsdom
/**
 * Selecting several jobs and acting on them at once. The request: "select a
 * job and hold shift and then select multiple, or hold control and select one
 * by one. And then just right click and I can do group actions" — archive
 * them, or delete them altogether. And then: "right-click and then merge
 * multiple jobs at once … if they're in the state of waiting for merge. If
 * they're not, then just don't do anything."
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Job, RepoPullRequest, Todo } from '@runhq/server-protocol';
import { branchKey, resetTodoCommentCounts, useBranchStatusStore, usePrMergeStore, useAuthStore, useChannelStore, useConnectionStore, useJobNoticeStore, useJobStore, useTodoStore, usePresenceStore } from '@runhq/ui';
import { JobsSidebar } from './JobsSidebar';
import { bulkJobActions } from '../sidebar/JobBulkContextMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key) }),
}));

const job = (id: string, over: Partial<Job> = {}): Job => ({
  id, serverId: 'ws', projectId: 'p1', agentId: null, name: `Job ${id}`, status: 'completed', ownerUserId: null,
  channelId: null, sortOrder: id.charCodeAt(0), createdAt: 1, updatedAt: 1, ...over,
} as Job);

let setArchived: ReturnType<typeof vi.fn>;
let serverDelete: ReturnType<typeof vi.fn>;
let onSelectJob: Mock<(jobId: string) => void>;

const row = (id: string) => screen.getByText(`Job ${id}`).closest('a')!;
const selectedRows = () => Array.from(document.querySelectorAll('a[data-multiselected="true"]')).map((a) => a.querySelector('.truncate')?.textContent);

beforeEach(() => {
  localStorage.clear();
  resetTodoCommentCounts();
  useChannelStore.setState({ channels: new Map() });
  useTodoStore.setState({ todos: new Map() } as never);
  usePresenceStore.setState({ users: [] });
  useJobNoticeStore.setState({ notices: [] });
  useAuthStore.setState({ user: { id: 'me', name: 'Me' } } as never);
  useConnectionStore.setState({ serverId: 'ws', isOwner: true, myPermissions: null } as never);
  const jobs = [job('a'), job('b'), job('c', { status: 'idle' }), job('d')];
  useJobStore.setState({ jobs: new Map(jobs.map((j) => [j.id, j])), selectedJobId: null, pendingLifecycle: new Map() } as never);
  setArchived = vi.fn(async (id: string, archived: boolean) => ({ ...useJobStore.getState().jobs.get(id)!, archivedAt: archived ? 5 : null }));
  serverDelete = vi.fn(async () => true);
  (window as unknown as { server: unknown }).server = {
    jobs: { setArchived, delete: serverDelete, searchChat: vi.fn(async () => []) },
    todos: { listActivityBatch: vi.fn(async () => ({})) },
  };
  onSelectJob = vi.fn();
  render(<JobsSidebar projectId="p1" onSelectJob={onSelectJob} />);
});
afterEach(cleanup);

describe('JobsSidebar — selecting several jobs', () => {
  it('Ctrl-click adds rows one by one without opening them', () => {
    fireEvent.click(row('a'));
    expect(onSelectJob).toHaveBeenCalledWith('a');
    act(() => { useJobStore.setState({ selectedJobId: 'a' }); });
    fireEvent.click(row('c'), { ctrlKey: true });
    fireEvent.click(row('d'), { metaKey: true });
    expect(onSelectJob).toHaveBeenCalledTimes(1);
    expect(selectedRows()).toEqual(['Job a', 'Job c', 'Job d']);
  });

  it('Shift-click selects the range from the last clicked row', () => {
    fireEvent.click(row('b'));
    fireEvent.click(row('d'), { shiftKey: true });
    expect(selectedRows()).toEqual(['Job b', 'Job c', 'Job d']);
  });

  it('a plain click, or Esc, drops the selection', () => {
    fireEvent.click(row('a'));
    fireEvent.click(row('b'), { shiftKey: true });
    expect(selectedRows()).toHaveLength(2);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(selectedRows()).toHaveLength(0);
    fireEvent.click(row('a'));
    fireEvent.click(row('b'), { shiftKey: true });
    fireEvent.click(row('d'));
    expect(selectedRows()).toHaveLength(0);
  });

  it('right-click on a selected row archives the whole selection', async () => {
    fireEvent.click(row('a'));
    fireEvent.click(row('c'), { shiftKey: true });
    fireEvent.contextMenu(row('b'));
    const menu = screen.getByRole('menu', { name: '3 selected' });
    await act(async () => { fireEvent.click(within(menu).getByText('Archive 3 jobs')); });
    expect(setArchived.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'b', 'c']);
    expect(setArchived.mock.calls.every((c) => c[1] === true)).toBe(true);
    expect(screen.queryByText('Job a')).toBeNull();
    expect(screen.getByText('Job d')).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('deletes the selection — running jobs too — after one confirmation', async () => {
    fireEvent.click(row('b'));
    fireEvent.click(row('d'), { shiftKey: true });
    fireEvent.contextMenu(row('c'));
    fireEvent.click(within(screen.getByRole('menu')).getByText('Delete 3 jobs'));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Running jobs are stopped first');
    await act(async () => { fireEvent.click(within(dialog).getByText('Confirm')); });
    expect(serverDelete.mock.calls.map((c) => c[0]).sort()).toEqual(['b', 'c', 'd']);
    expect(screen.queryByText('Job b')).toBeNull();
    expect(screen.getByText('Job a')).toBeTruthy();
    expect(useJobNoticeStore.getState().notices).toEqual([]);
  });

  it('cancelling the delete keeps the selection', () => {
    fireEvent.click(row('a'));
    fireEvent.click(row('b'), { shiftKey: true });
    fireEvent.contextMenu(row('a'));
    fireEvent.click(within(screen.getByRole('menu')).getByText('Delete 2 jobs'));
    fireEvent.click(within(screen.getByRole('dialog')).getByText('Cancel'));
    expect(serverDelete).not.toHaveBeenCalled();
    expect(selectedRows()).toEqual(['Job a', 'Job b']);
  });

  it('reports the jobs a group delete could not remove, in one notice', async () => {
    serverDelete.mockImplementation(async (id: string) => id !== 'b');
    fireEvent.click(row('a'));
    fireEvent.click(row('b'), { shiftKey: true });
    fireEvent.contextMenu(row('a'));
    fireEvent.click(within(screen.getByRole('menu')).getByText('Delete 2 jobs'));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByText('Confirm')); });
    expect(useJobNoticeStore.getState().notices).toHaveLength(1);
    expect(useJobNoticeStore.getState().notices[0].message).toContain('1 of 2 jobs');
  });

  it('right-click outside the selection opens that row\'s own menu and drops the selection', () => {
    fireEvent.click(row('a'));
    fireEvent.click(row('b'), { shiftKey: true });
    fireEvent.contextMenu(row('d'));
    expect(screen.queryByRole('menu', { name: /selected/ })).toBeNull();
    expect(screen.getByText('Rename')).toBeTruthy();
    expect(selectedRows()).toHaveLength(0);
  });
});

/** Jobs a and b finished their tickets with an open, ready PR each; c's PR is a draft. */
function waitForMerge(): void {
  const todo = (id: string) => ({ id, projectId: 'p1', channelId: 'c', title: id, status: 'done', isArchived: false, isDeleted: false, gitBranch: `br-${id}`, upvotes: 0, createdAt: 1, updatedAt: 1 } as unknown as Todo);
  const pr = (n: number, branch: string, over: Partial<RepoPullRequest> = {}) => ({ number: n, title: 'PR', state: 'open', isDraft: false, author: 'me', headRef: branch, baseRef: 'master', url: `https://gh/${n}`, ...over } as RepoPullRequest);
  act(() => {
    useJobStore.setState((s) => {
      const jobs = new Map(s.jobs);
      for (const id of ['a', 'b', 'c']) jobs.set(id, { ...jobs.get(id)!, status: 'completed', todoId: `t${id}`, gitBranch: `br-t${id}` });
      return { jobs };
    });
    useTodoStore.setState({ todos: new Map(['ta', 'tb', 'tc'].map((id) => [id, todo(id)])), todoIndex: null } as never);
    useBranchStatusStore.setState({
      pulls: new Map([['p1', {
        byHeadRef: new Map([['br-ta', [pr(11, 'br-ta')]], ['br-tb', [pr(12, 'br-tb')]], ['br-tc', [pr(13, 'br-tc', { isDraft: true })]]]),
        fetchedAt: Date.now(), fetching: false, stale: false, pushed: new Map(),
      }]]),
      branches: new Map(['br-ta', 'br-tb', 'br-tc'].map((b) => [branchKey('p1', b), {
        status: { ahead: 1, behind: 0, mergedIntoBase: false, mergedIntoBaseAt: null, conflictsWithBase: null },
        fetchedAt: Date.now(), fetching: false, stale: false, hasConflicts: false, epoch: 0,
      }])),
    } as never);
  });
}

describe('JobsSidebar — merging several jobs', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    usePrMergeStore.setState({ merges: new Map() } as never);
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: { merged: true, message: 'ok', baseSync: null } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    (window as unknown as { server: { connection: unknown } }).server.connection = {
      serverUrl: 'https://ws', getToken: () => 'tok', buildUrl: (p: string) => `https://ws${p}`, getHeaders: () => ({}),
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useBranchStatusStore.setState({ pulls: new Map(), branches: new Map() } as never);
  });

  it('merges only the selected jobs waiting to be merged, one after another', async () => {
    waitForMerge();
    fireEvent.click(row('a'));
    fireEvent.click(row('d'), { shiftKey: true });
    fireEvent.contextMenu(row('b'));
    const menu = screen.getByRole('menu', { name: '4 selected' });
    // c's PR is a draft and d has no ticket or branch: neither is offered.
    await act(async () => { fireEvent.click(within(menu).getByText('Merge 2 jobs')); });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://ws/api/projects/p1/github/pulls/11/merge',
      'https://ws/api/projects/p1/github/pulls/12/merge',
    ]);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(selectedRows()).toHaveLength(0);
    expect(useJobNoticeStore.getState().notices).toEqual([]);
  });

  it('offers no Merge when nothing selected is waiting to be merged', () => {
    fireEvent.click(row('a'));
    fireEvent.click(row('b'), { shiftKey: true });
    fireEvent.contextMenu(row('a'));
    expect(within(screen.getByRole('menu')).queryByText(/^Merge/)).toBeNull();
  });

  it('offers no Merge without manage_project', () => {
    waitForMerge();
    act(() => { useConnectionStore.setState({ isOwner: false, myPermissions: { manage_jobs: true } } as never); });
    fireEvent.click(row('a'));
    fireEvent.click(row('b'), { shiftKey: true });
    fireEvent.contextMenu(row('a'));
    expect(within(screen.getByRole('menu')).queryByText(/^Merge/)).toBeNull();
  });
});

describe('bulkJobActions', () => {
  const rights = { me: 'me', admin: false, manageJobs: false, manageProject: false };
  const noMerge = { waiting: new Set<string>(), caches: { pulls: new Map(), branches: new Map() } };
  it('applies the one-job menu\'s rules to each job', () => {
    const mine = job('m', { ownerUserId: 'me' });
    const theirs = job('t', { ownerUserId: 'other' });
    const archived = job('x', { ownerUserId: 'me', archivedAt: 3 });
    const theirBrowser = job('br', { ownerUserId: 'me', browserOf: 'other' } as Partial<Job>);
    const out = bulkJobActions([mine, theirs, archived, theirBrowser], rights, new Map(), noMerge);
    expect(out).toEqual({ merge: [], archive: ['m'], unarchive: ['x'], remove: [] });
  });
  it('lets manage_jobs delete, except a job already being ended or deleted', () => {
    const out = bulkJobActions([job('a'), job('b')], { ...rights, manageJobs: true }, new Map([['b', 'ending' as const]]), noMerge);
    expect(out.remove).toEqual(['a']);
    expect(out.archive).toEqual(['a', 'b']);
  });
});
