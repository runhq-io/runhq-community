// @vitest-environment jsdom
//
// Drag-to-reorder in the Jobs sidebar, and the render cost it is allowed to
// have.
//
// The bug these tests pin: dragging a job froze the client. Chrome fires
// `dragover` on every pointer move during a drag, and each one rebuilt the
// drag state and re-rendered EVERY row — a few hundred rows, each with its own
// badges and store subscriptions, tens of times a second. The list must be
// priced so that a drag costs O(1) row renders per event, not O(rows).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { useConnectionStore, useJobStore, useAuthStore, useUserDirectoryStore, usePresenceStore } from '@runhq/ui';
import type { Job } from '@runhq/server-protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

// Count row renders through the row's trailing badge group: it renders once
// per row render and nowhere else, so its call count IS the row render count.
const badgeRenders = vi.fn();
vi.mock('../sidebar/JobRowBadges', () => ({
  JobRowBadges: (props: { todoId: string | null }) => { badgeRenders(props); return null; },
}));

import { JobsSidebar } from './JobsSidebar';

const WS_ID = 'ws-123';
const PROJECT_ID = 'proj-abc';
const ME = 'u-1';
const PAT = 'u-2';

function makeJob(over: Partial<Job>): Job {
  return {
    id: 'job-x',
    serverId: WS_ID,
    projectId: PROJECT_ID,
    agentId: null,
    name: 'Job X',
    status: 'idle',
    ownerUserId: null,
    channelId: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as Job;
}

/** `n` jobs, all owned by `owner`, sortOrder = index. */
function seedJobs(n: number, owner: string | null, prefix = 'job'): Job[] {
  const jobs = Array.from({ length: n }, (_, i) => makeJob({ id: `${prefix}-${i}`, name: `${prefix} ${i}`, ownerUserId: owner, sortOrder: i }));
  const map = new Map(useJobStore.getState().jobs);
  for (const j of jobs) map.set(j.id, j);
  useJobStore.setState({ jobs: map });
  return jobs;
}

/**
 * jsdom has no DragEvent; React's synthetic drag events read `dataTransfer`
 * off the native event, so a MouseEvent carrying one is enough.
 */
function dragEvent(type: string, init: MouseEventInit = {}): MouseEvent {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(ev, 'dataTransfer', { value: { effectAllowed: '', dropEffect: '', setData: () => undefined } });
  return ev;
}

describe('JobsSidebar drag', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: ME, name: 'Me' } as any });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null, quickTaskProjectId: null });
    usePresenceStore.setState({ users: [] });
    useUserDirectoryStore.setState({
      byServer: new Map([[WS_ID, new Map([
        [ME, { name: 'Me', avatarUrl: null }],
        [PAT, { name: 'Pat', avatarUrl: null }],
      ])]]),
    });
    badgeRenders.mockClear();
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
    act(() => { root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />); });
  }

  /** The draggable row elements in DOM order, each given a real box so the top/bottom-half test has something to measure. */
  function rows(): HTMLLIElement[] {
    const lis = Array.from(container.querySelectorAll<HTMLLIElement>('li[draggable="true"]'));
    lis.forEach((li, i) => {
      li.getBoundingClientRect = () => ({ top: i * 20, height: 20, bottom: i * 20 + 20, left: 0, right: 200, width: 200, x: 0, y: i * 20, toJSON: () => ({}) });
    });
    return lis;
  }
  const rowNamed = (name: string) => rows().find((li) => li.textContent?.includes(name))!;
  /** Fire dragover on a row at its top half (`edge: 'top'`) or bottom half. */
  function dragOver(li: HTMLLIElement, edge: 'top' | 'bottom') {
    const box = li.getBoundingClientRect();
    act(() => { li.dispatchEvent(dragEvent('dragover', { clientY: edge === 'top' ? box.top + 2 : box.top + box.height - 2 })); });
  }
  /** The nearest owner-group `<li>` above a row — the drop target. */
  const groupOf = (li: HTMLLIElement) => li.parentElement!.closest('li')!;

  it('within one group, dropping a job below another reorders and persists the full project order', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs } as any);
    seedJobs(4, null);
    render();
    act(() => { rowNamed('job 0').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('job 2'), 'bottom');
    act(() => { groupOf(rowNamed('job 2')).dispatchEvent(dragEvent('drop')); });
    expect(reorderJobs).toHaveBeenCalledWith(['job-1', 'job-2', 'job-0', 'job-3']);
  });

  it('dropping a job onto another owner group reassigns it instead of reordering', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    const setJobOwner = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs, setJobOwner } as any);
    seedJobs(2, ME, 'mine');
    seedJobs(2, PAT, 'pats');
    render();
    act(() => { rowNamed('mine 0').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('pats 1'), 'top');
    act(() => { groupOf(rowNamed('pats 1')).dispatchEvent(dragEvent('drop')); });
    expect(setJobOwner).toHaveBeenCalledWith('mine-0', PAT);
    expect(reorderJobs).not.toHaveBeenCalled();
  });

  // A widget user's group (jobs their tickets started) names a person who is
  // not a member: nobody a job can be given to. Its group key is no owner id.
  function seedWidgetJobs(n: number, starter: { id: string; name: string }, prefix: string): void {
    const map = new Map(useJobStore.getState().jobs);
    for (let i = 0; i < n; i++) {
      map.set(`${prefix}-${i}`, makeJob({ id: `${prefix}-${i}`, name: `${prefix} ${i}`, sortOrder: 10 + i, startedByWidgetUser: starter }));
    }
    useJobStore.setState({ jobs: map });
  }

  it('groups widget-started jobs under the widget user\'s name, not System', () => {
    seedJobs(1, ME, 'mine');
    seedWidgetJobs(1, { id: 'app:42', name: 'Jane Visitor' }, 'janes');
    render();
    expect(container.textContent).toContain('Jane Visitor');
    expect(container.textContent).not.toContain('System');
  });

  it('dropping a member\'s job onto a widget user\'s group neither reassigns nor unassigns it', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    const setJobOwner = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs, setJobOwner } as any);
    seedJobs(1, ME, 'mine');
    seedWidgetJobs(2, { id: 'app:42', name: 'Jane Visitor' }, 'janes');
    render();
    act(() => { rowNamed('mine 0').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('janes 1'), 'top');
    expect(groupOf(rowNamed('janes 1')).className).not.toContain('ring-');
    act(() => { groupOf(rowNamed('janes 1')).dispatchEvent(dragEvent('drop')); });
    expect(setJobOwner).not.toHaveBeenCalled();
    expect(reorderJobs).not.toHaveBeenCalled();
  });

  it('a widget-started job dropped on a member\'s group is given to them', () => {
    const setJobOwner = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ setJobOwner } as any);
    seedJobs(1, PAT, 'pats');
    seedWidgetJobs(1, { id: 'app:42', name: 'Jane Visitor' }, 'janes');
    render();
    act(() => { rowNamed('janes 0').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('pats 0'), 'top');
    act(() => { groupOf(rowNamed('pats 0')).dispatchEvent(dragEvent('drop')); });
    expect(setJobOwner).toHaveBeenCalledWith('janes-0', PAT);
  });

  it('widget-started jobs reorder within their own group', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs } as any);
    seedJobs(1, ME, 'mine');
    seedWidgetJobs(3, { id: 'app:42', name: 'Jane Visitor' }, 'janes');
    render();
    act(() => { rowNamed('janes 0').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('janes 2'), 'bottom');
    act(() => { groupOf(rowNamed('janes 2')).dispatchEvent(dragEvent('drop')); });
    expect(reorderJobs).toHaveBeenCalledWith(['mine-0', 'janes-1', 'janes-2', 'janes-0']);
  });

  it('a drop that lands the job where it started persists nothing', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs } as any);
    seedJobs(3, null);
    render();
    act(() => { rowNamed('job 1').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('job 1'), 'top');
    act(() => { groupOf(rowNamed('job 1')).dispatchEvent(dragEvent('drop')); });
    expect(reorderJobs).not.toHaveBeenCalled();
  });

  // ── Render cost ────────────────────────────────────────────────────────────

  it('dragover events that leave the drop slot where it is re-render no rows', () => {
    seedJobs(30, null);
    render();
    act(() => { rowNamed('job 0').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('job 10'), 'top');
    badgeRenders.mockClear();
    // Chrome fires dragover on every pointer move; a hand resting on one slot
    // produces dozens of these with nothing new to show.
    for (let i = 0; i < 10; i++) dragOver(rowNamed('job 10'), 'top');
    expect(badgeRenders).toHaveBeenCalledTimes(0);
  });

  it('moving the drop slot re-renders no rows — only the indicator between them moves', () => {
    seedJobs(30, null);
    render();
    act(() => { rowNamed('job 0').dispatchEvent(dragEvent('dragstart')); });
    badgeRenders.mockClear();
    for (let i = 1; i < 30; i++) dragOver(rowNamed(`job ${i}`), 'top');
    // 29 slot changes across 30 rows; a full-list re-render per event would be 870.
    expect(badgeRenders).toHaveBeenCalledTimes(0);
  });

  it('resting on a group header or the indicator line re-renders nothing', () => {
    // Two owner groups so the headers exist; the pointer parks on the dragged
    // job's own group header and on the indicator, where the row handler is
    // not in play and the group handler is.
    seedJobs(3, ME, 'mine');
    seedJobs(3, PAT, 'pat');
    let sidebarRenders = 0;
    act(() => {
      root.render(
        <React.Profiler id="sidebar" onRender={() => { sidebarRenders++; }}>
          <JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />
        </React.Profiler>,
      );
    });
    act(() => { rowNamed('mine 0').dispatchEvent(dragEvent('dragstart')); });
    dragOver(rowNamed('mine 2'), 'top');
    const group = groupOf(rowNamed('mine 0'));
    const indicator = group.querySelector('li[aria-hidden]')!;
    expect(indicator).not.toBeNull();
    sidebarRenders = 0;
    badgeRenders.mockClear();
    for (let i = 0; i < 10; i++) {
      act(() => { group.querySelector('button')!.dispatchEvent(dragEvent('dragover', { clientY: 0 })); });
      act(() => { indicator.dispatchEvent(dragEvent('dragover', { clientY: 0 })); });
    }
    // React renders once before it can bail out an updater that returns the
    // same state eagerly; every event after that is free. Before the guard,
    // this was one render per event (20).
    expect(sidebarRenders).toBeLessThanOrEqual(1);
    expect(badgeRenders).toHaveBeenCalledTimes(0);
    // Entering ANOTHER group over its header is a change: the slot parks at its end.
    sidebarRenders = 0;
    const patGroup = groupOf(rowNamed('pat 0'));
    act(() => { patGroup.querySelector('button')!.dispatchEvent(dragEvent('dragover', { clientY: 0 })); });
    expect(sidebarRenders).toBe(1);
    expect(patGroup.className).toContain('ring-1');
  });

  it('a store update to one job re-renders only that row', () => {
    const jobs = seedJobs(30, null);
    render();
    badgeRenders.mockClear();
    act(() => {
      const next = new Map(useJobStore.getState().jobs);
      next.set(jobs[7].id, { ...jobs[7], statusSummary: 'thinking…' } as Job);
      useJobStore.setState({ jobs: next });
    });
    expect(badgeRenders).toHaveBeenCalledTimes(1);
  });
});
