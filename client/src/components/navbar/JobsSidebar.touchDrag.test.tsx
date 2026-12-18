// @vitest-environment jsdom
//
// Drag-to-reorder in the Jobs sidebar with a finger, in a phone's browser.
//
// The bug these tests pin: on a phone a long press on a job opened its context
// menu and nothing ever dragged. The app turns every touch hold into a
// `contextmenu` (useLongPressContextMenu), and the rows only moved through
// HTML5 drag-and-drop, which mobile browsers do not start from a touch the way
// a mouse does — so a hold could only ever mean "menu". The platform standard
// (iOS and Android home screens, SortableJS, dnd-kit's TouchSensor): the hold
// lifts the row and shows its menu; moving the finger after that puts the menu
// away and drags; letting go without moving leaves the menu up.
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
import { useLongPressContextMenu } from '../../hooks/useLongPressContextMenu';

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

const ROW_H = 20;

/** A touch event with one finger at (x, y); jsdom has no Touch constructor. */
function touchEvent(type: string, x: number, y: number): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  const touch = { clientX: x, clientY: y, screenX: x, screenY: y, identifier: 0 };
  const touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch];
  Object.defineProperty(ev, 'touches', { value: touches });
  Object.defineProperty(ev, 'changedTouches', { value: [touch] });
  return ev;
}

/** The app mounts the long-press hook once at its root; so does this harness. */
function App() {
  useLongPressContextMenu();
  return <JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />;
}

describe('JobsSidebar touch drag', () => {
  let container: HTMLDivElement;
  let root: Root;
  const realElementFromPoint = document.elementFromPoint;

  beforeEach(() => {
    vi.useFakeTimers();
    // A touch device, as the long-press hook detects one.
    (window as unknown as { ontouchstart: null }).ontouchstart = null;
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
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    // As `#root` in index.css: UI chrome is not selectable text, so a long
    // press on it belongs to the app, not to the browser's selection.
    container.setAttribute('style', 'user-select: none');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    document.elementFromPoint = realElementFromPoint;
    delete (window as unknown as { ontouchstart?: null }).ontouchstart;
    vi.useRealTimers();
  });

  function render() {
    act(() => { root.render(<App />); });
    layOut();
  }

  /**
   * jsdom has no layout: give every job row a box, stacked ROW_H apart in DOM
   * order, and answer hit tests from those boxes.
   */
  function layOut() {
    const lis = rows();
    lis.forEach((li, i) => {
      li.getBoundingClientRect = () => ({ top: i * ROW_H, height: ROW_H, bottom: (i + 1) * ROW_H, left: 0, right: 200, width: 200, x: 0, y: i * ROW_H, toJSON: () => ({}) });
    });
    document.elementFromPoint = (_x: number, y: number) => {
      const li = rows()[Math.floor(y / ROW_H)];
      return li?.querySelector('a') ?? null;
    };
  }
  const rows = () => Array.from(container.querySelectorAll<HTMLLIElement>('li[draggable="true"]'));
  const rowIndex = (name: string) => rows().findIndex((li) => li.textContent?.includes(name));
  const rowNamed = (name: string) => rows()[rowIndex(name)];
  /** A point in the top or bottom half of a row. */
  const at = (name: string, edge: 'top' | 'bottom') => rowIndex(name) * ROW_H + (edge === 'top' ? 3 : ROW_H - 3);

  const fire = (target: EventTarget, ev: Event) => { act(() => { target.dispatchEvent(ev); }); return ev; };
  const press = (name: string) => fire(rowNamed(name).querySelector('a')!, touchEvent('touchstart', 50, at(name, 'top')));
  const hold = () => act(() => { vi.advanceTimersByTime(600); });
  const moveTo = (name: string, edge: 'top' | 'bottom') => fire(rowNamed(name).querySelector('a')!, touchEvent('touchmove', 50, at(name, edge)));
  const menuOpen = () => Array.from(document.body.querySelectorAll('button')).some((b) => b.textContent === 'Rename');

  it('hold, then move: the menu goes away and the job is dragged to where the finger lets go', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs } as any);
    seedJobs(4, null);
    render();
    const origin = rowNamed('job 0').querySelector('a')!;
    press('job 0');
    hold();
    expect(menuOpen()).toBe(true);

    moveTo('job 1', 'bottom');
    const move = moveTo('job 2', 'bottom');
    // The finger is dragging, not scrolling the list.
    expect(move.defaultPrevented).toBe(true);
    expect(menuOpen()).toBe(false);

    fire(origin, touchEvent('touchend', 50, at('job 2', 'bottom')));
    expect(reorderJobs).toHaveBeenCalledWith(['job-1', 'job-2', 'job-0', 'job-3']);
  });

  it('dropped on another owner group, the job is reassigned to it', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    const setJobOwner = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs, setJobOwner } as any);
    seedJobs(2, ME, 'mine');
    seedJobs(2, PAT, 'pats');
    render();
    const origin = rowNamed('mine 0').querySelector('a')!;
    press('mine 0');
    hold();
    moveTo('mine 1', 'bottom');
    moveTo('pats 1', 'top');
    fire(origin, touchEvent('touchend', 50, at('pats 1', 'top')));
    expect(setJobOwner).toHaveBeenCalledWith('mine-0', PAT);
    expect(reorderJobs).not.toHaveBeenCalled();
  });

  it('hold and let go without moving: the menu stays and nothing moves', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs } as any);
    seedJobs(3, null);
    render();
    const origin = rowNamed('job 0').querySelector('a')!;
    press('job 0');
    hold();
    fire(origin, touchEvent('touchend', 50, at('job 0', 'top')));
    expect(menuOpen()).toBe(true);
    expect(reorderJobs).not.toHaveBeenCalled();
  });

  it('a finger that moves before the hold is a scroll: no drag, no menu', () => {
    const reorderJobs = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ reorderJobs } as any);
    seedJobs(4, null);
    render();
    const origin = rowNamed('job 0').querySelector('a')!;
    press('job 0');
    const move = moveTo('job 2', 'bottom');
    expect(move.defaultPrevented).toBe(false);
    hold();
    fire(origin, touchEvent('touchend', 50, at('job 2', 'bottom')));
    expect(menuOpen()).toBe(false);
    expect(reorderJobs).not.toHaveBeenCalled();
  });

  it('the first tap after a touch drag selects a job — it is not eaten as a long press\'s ghost click', () => {
    useJobStore.setState({ reorderJobs: vi.fn().mockResolvedValue(undefined) } as any);
    seedJobs(3, null);
    const onSelectJob = vi.fn();
    function SelectingApp() {
      useLongPressContextMenu();
      return <JobsSidebar projectId={PROJECT_ID} onSelectJob={onSelectJob} />;
    }
    act(() => { root.render(<SelectingApp />); });
    layOut();
    const origin = rowNamed('job 0').querySelector('a')!;
    press('job 0');
    hold();
    moveTo('job 2', 'bottom');
    fire(origin, touchEvent('touchend', 50, at('job 2', 'bottom')));

    const target = rowNamed('job 1').querySelector('a')!;
    fire(target, touchEvent('touchstart', 50, at('job 1', 'top')));
    fire(target, touchEvent('touchend', 50, at('job 1', 'top')));
    fire(target, new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(onSelectJob).toHaveBeenCalledWith('job-1');
  });
});
