// @vitest-environment jsdom
/**
 * "Not merged": a filter in the Jobs list's [⋯], over the jobs whose ticket is
 * finished and whose branch nobody has merged. It replaced a red count on the
 * tab and a red strip over the list, which drew the eye on every visit: the
 * number is still there, beside the filter, for whoever asks for it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSidebar } from './JobsSidebar';
import { useConnectionStore, useJobStore, useAuthStore, usePresenceStore, useUserDirectoryStore, countProjectToolCounts } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import { useBranchStatusStore } from '../../stores/branchStatusStore';
import type { Job, RepoPullRequest, Todo } from '@runhq/server-protocol';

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
 * The reporter's list, shrunk: two jobs whose ticket is finished with a branch
 * still unmerged (one at `done`, one at `reviewed` — both count), beside the
 * shipped and the running ones they were invisible among.
 */
const JOBS: Job[] = [
  makeJob({ id: 'job-shipped', name: 'Shipped Job', todoId: 'todo-shipped', gitBranch: 'ticket-shipped', sortOrder: 0 }),
  makeJob({ id: 'job-done', name: 'Done Job', todoId: 'todo-done', gitBranch: 'ticket-done', sortOrder: 1 }),
  makeJob({ id: 'job-running', name: 'Running Job', status: 'working', sortOrder: 2 }),
  makeJob({ id: 'job-reviewed', name: 'Reviewed Job', todoId: 'todo-reviewed', gitBranch: 'ticket-reviewed', sortOrder: 3 }),
];

/** One pull request on a branch, as the branch-status store holds it. */
function makePr(over: Partial<RepoPullRequest>): RepoPullRequest {
  return {
    number: 1, title: 'PR', state: 'open', isDraft: false, author: 'me',
    headRef: 'ticket-done', baseRef: 'master', url: 'https://gh/1', ...over,
  } as RepoPullRequest;
}

/** Publish a loaded PR list for the project — `fetchedAt` is what makes it an answer. */
function setPulls(...prs: RepoPullRequest[]): void {
  const byHeadRef = new Map<string, RepoPullRequest[]>();
  for (const pr of prs) byHeadRef.set(pr.headRef, [...(byHeadRef.get(pr.headRef) ?? []), pr]);
  useBranchStatusStore.setState({
    pulls: new Map([[PROJECT_ID, { byHeadRef, fetchedAt: Date.now(), fetching: false, stale: false, pushed: new Map() }]]),
  });
}

const TODOS: Todo[] = [
  makeTodo({ id: 'todo-shipped', status: 'deployed:production' as Todo['status'], gitBranch: 'ticket-shipped' }),
  makeTodo({ id: 'todo-done', status: 'done', gitBranch: 'ticket-done' }),
  makeTodo({ id: 'todo-reviewed', status: 'reviewed', gitBranch: 'ticket-reviewed' }),
];


describe('JobsSidebar — the jobs waiting to be merged', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    useJobStore.setState({ jobs: new Map(JOBS.map((j) => [j.id, j])), selectedJobId: null, quickTaskProjectId: null });
    useTodoStore.setState({ todos: new Map(TODOS.map((t) => [t.id, t])), todoIndex: null });
    usePresenceStore.setState({ users: [] });
    // No branch knowledge by default: every verdict below is one a test states.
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

  /** The job names the list is currently showing, in order. */
  const rowNames = (): string[] =>
    Array.from(container.querySelectorAll('a[href^="/server/"]'))
      .map((a) => a.textContent ?? '')
      .map((text) => JOBS.find((job) => !!job.name && text.includes(job.name))?.name ?? null)
      .filter((name): name is string => !!name);

  /**
   * The owner headers currently drawn, in list order. A group header is the
   * only button that is a direct child of a list item; its first span is the
   * owner's name.
   */
  const ownerHeaders = (): string[] =>
    Array.from(container.querySelectorAll('li > button'))
      .map((b) => b.querySelector('span')?.textContent ?? '');

  const openFilter = () => act(() => {
    (container.querySelector('button[aria-label="Filter jobs"]') as HTMLButtonElement).click();
  });
  const notMergedItem = () => Array.from(document.body.querySelectorAll('[role="menuitemcheckbox"]'))
    .find((b) => (b.textContent ?? '').includes('Not merged')) as HTMLButtonElement | undefined;
  /** Turn the filter on or off from the menu, as a person would. */
  const toggleNotMerged = () => {
    openFilter();
    act(() => { notMergedItem()!.click(); });
  };
  const filterNamed = () => Array.from(container.querySelectorAll('span'))
    .some((el) => el.textContent === 'Not merged');

  it('offers the filter with the same count the store counts', () => {
    const counts = countProjectToolCounts([PROJECT_ID], {
      jobs: new Map(JOBS.map((j) => [j.id, j])),
      todos: new Map(TODOS.map((t) => [t.id, t])),
      mergeSettled: new Set<string>(),
    });
    expect(counts.get(PROJECT_ID)?.jobs?.waiting).toBe(2);
    render();
    openFilter();
    expect(notMergedItem()!.textContent).toContain('2');
    expect(notMergedItem()!.getAttribute('aria-checked')).toBe('false');
  });

  it('narrows the list to exactly those jobs, names the filter, and back', () => {
    render();
    expect(rowNames()).toEqual(['Shipped Job', 'Done Job', 'Running Job', 'Reviewed Job']);
    toggleNotMerged();
    expect(rowNames()).toEqual(['Done Job', 'Reviewed Job']);
    expect(filterNamed(), 'a narrowed list says why').toBe(true);
    toggleNotMerged();
    expect(rowNames()).toEqual(['Shipped Job', 'Done Job', 'Running Job', 'Reviewed Job']);
    expect(filterNamed()).toBe(false);
  });

  it('raises no alert over the list, whatever is waiting', () => {
    render();
    expect(container.textContent).not.toContain('waiting to be merged');
  });

  it('shows a waiting job whose owner group is folded away', () => {
    // The two jobs are in the list all along — inside a group someone
    // collapsed. A narrowing that still answered "which ones?" with an empty
    // column would be the reported bug again, one click later.
    useUserDirectoryStore.setState({
      byServer: new Map([[WS_ID, new Map([
        ['u-1', { name: 'Me', avatarUrl: null }],
        ['u-2', { name: 'Pat', avatarUrl: null }],
      ])]]),
    });
    useJobStore.setState({
      jobs: new Map(JOBS.map((j) => [j.id, { ...j, ownerUserId: j.id === 'job-done' ? 'u-2' : 'u-1' }])),
    });
    localStorage.setItem(`runhq:jobs-groups-collapsed:${PROJECT_ID}`, JSON.stringify(['u-2']));
    render();
    expect(rowNames()).not.toContain('Done Job');

    toggleNotMerged();
    expect(rowNames()).toEqual(['Reviewed Job', 'Done Job']);
  });

  it('keeps the owner headers when the narrowing leaves one owner', () => {
    // Reported on the narrowed list: the row that survives the filter stops
    // saying whose job it is. Whether a row needs naming is a fact about the
    // PROJECT — this one has jobs from two people — not about how many owners
    // happen to be left on screen after a filter runs.
    useUserDirectoryStore.setState({
      byServer: new Map([[WS_ID, new Map([
        ['u-1', { name: 'Me', avatarUrl: null }],
        ['u-2', { name: 'Pat', avatarUrl: null }],
      ])]]),
    });
    // Both waiting jobs are Pat's; the other two are mine.
    useJobStore.setState({
      jobs: new Map(JOBS.map((j) => [j.id, {
        ...j,
        ownerUserId: j.id === 'job-done' || j.id === 'job-reviewed' ? 'u-2' : 'u-1',
      }])),
    });
    render();
    expect(ownerHeaders()).toEqual(['Me', 'Pat']);

    toggleNotMerged();
    expect(rowNames()).toEqual(['Done Job', 'Reviewed Job']);
    expect(ownerHeaders()).toEqual(['Pat']);
  });

  it('draws no owner headers when every job in the project has one owner', () => {
    // The other half of the same rule: one owner, nothing to distinguish, so
    // the narrowing must not conjure a header the full list never had.
    useUserDirectoryStore.setState({
      byServer: new Map([[WS_ID, new Map([['u-1', { name: 'Me', avatarUrl: null }]])]]),
    });
    useJobStore.setState({
      jobs: new Map(JOBS.map((j) => [j.id, { ...j, ownerUserId: 'u-1' }])),
    });
    render();
    expect(ownerHeaders()).toEqual([]);

    toggleNotMerged();
    expect(rowNames()).toEqual(['Done Job', 'Reviewed Job']);
    expect(ownerHeaders()).toEqual([]);
  });

  it('refuses to persist a reorder while the list is narrowed', () => {
    // `reorder` writes sortOrder = position for every id it is handed, so
    // committing the order of a filtered list would renumber two jobs around
    // the ones it cannot see.
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs } as any);
    render();
    toggleNotMerged();

    const rows = Array.from(container.querySelectorAll<HTMLLIElement>('li[draggable="true"]'));
    rows.forEach((li, i) => {
      li.getBoundingClientRect = () => ({ top: i * 20, height: 20, bottom: i * 20 + 20, left: 0, right: 200, width: 200, x: 0, y: i * 20, toJSON: () => ({}) }) as DOMRect;
    });
    const drag = (type: string, init: MouseEventInit = {}) => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
      Object.defineProperty(ev, 'dataTransfer', { value: { effectAllowed: '', dropEffect: '', setData: () => undefined } });
      return ev;
    };
    act(() => { rows[0].dispatchEvent(drag('dragstart')); });
    act(() => { rows[1].dispatchEvent(drag('dragover', { clientY: 39 })); });
    act(() => { rows[1].parentElement!.closest('li')!.dispatchEvent(drag('drop')); });

    expect(reorderJobs).not.toHaveBeenCalled();
  });

  /**
   * The second report on this strip: "closed PR job is showing when jobs
   * waiting to be merged is selected". A ticket stays at `done` when its pull
   * request is CLOSED rather than merged — the BE deliberately never rewinds
   * the task — so the ticket alone says "finished, has a branch" forever, and
   * the job sat in the pill's count and in the narrowed list with nothing a
   * person could ever do to clear it. Closing the PR IS the merge decision.
   */
  it('leaves out a job whose pull request was closed — the merge decision was made', () => {
    setPulls(makePr({ number: 7, headRef: 'ticket-done', state: 'closed', closedAt: new Date().toISOString() }));
    render();

    toggleNotMerged();
    expect(rowNames()).toEqual(['Reviewed Job']);
  });

  it('leaves out a job whose branch is already in base', () => {
    // Landed by a path this PR did not drive (squash, cherry-pick, a later PR):
    // the header shows "Already merged", so the list must not ask for a merge.
    setPulls(makePr({ number: 8, headRef: 'ticket-reviewed', state: 'open' }));
    useBranchStatusStore.setState({
      branches: new Map([[`${PROJECT_ID}\u0000ticket-reviewed`, {
        status: { branch: 'ticket-reviewed', baseBranch: 'master', ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: 1, conflictsWithBase: null },
        fetchedAt: 1, fetching: false, stale: false, hasConflicts: false, epoch: 0,
      }]]),
    });
    render();

    toggleNotMerged();
    expect(rowNames()).toEqual(['Done Job']);
  });

  it('keeps a job whose pull request is open, and one that merged and moved on', () => {
    // The verdicts that leave the question OPEN. `diverged` is the subtle one:
    // the branch's last PR merged, but new commits have landed on it since —
    // that work is still unmerged, and the row says so ("new commits").
    setPulls(
      makePr({ number: 9, headRef: 'ticket-done', state: 'open' }),
      makePr({ number: 10, headRef: 'ticket-reviewed', state: 'merged', mergedAt: new Date().toISOString() }),
    );
    useBranchStatusStore.setState({
      branches: new Map([[`${PROJECT_ID}\u0000ticket-reviewed`, {
        status: { branch: 'ticket-reviewed', baseBranch: 'master', ahead: 3, mergedIntoBase: false, mergedIntoBaseAt: null, conflictsWithBase: null },
        fetchedAt: 1, fetching: false, stale: false, hasConflicts: false, epoch: 0,
      }]]),
    });
    render();

    toggleNotMerged();
    expect(rowNames()).toEqual(['Done Job', 'Reviewed Job']);
  });

  /**
   * The third report: "29 jobs waiting to be merged" on a project whose jobs
   * run in the shared checkout rather than a worktree. Every merge control a
   * job offers (Merge, Open PR, "Already merged") acts on the JOB's branch, so
   * a job without one can never be merged from here — listing it as waiting
   * points at work no action in this UI could clear.
   */
  it('leaves out a job that has no worktree branch of its own', () => {
    useJobStore.setState({
      jobs: new Map(JOBS.map((j) => [j.id, j.id === 'job-done' ? { ...j, gitBranch: null, gitWorktreePath: null } : j])),
    });
    render();

    toggleNotMerged();
    expect(rowNames()).toEqual(['Reviewed Job']);
  });

  it('says so when the last waiting job is merged, and keeps the way out', () => {
    render();
    toggleNotMerged();
    expect(rowNames()).toEqual(['Done Job', 'Reviewed Job']);
    act(() => {
      useTodoStore.setState({
        todos: new Map(TODOS.map((t) => [t.id, { ...t, status: 'merged' as Todo['status'] }])),
      });
    });
    expect(rowNames()).toEqual([]);
    expect(container.textContent).toContain('Every finished job is merged');
    expect(filterNamed()).toBe(true);
  });
});
