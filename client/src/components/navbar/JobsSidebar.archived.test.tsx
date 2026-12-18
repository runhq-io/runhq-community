// @vitest-environment jsdom
/**
 * Archived jobs and the Jobs-tab list.
 *
 * The regression: some jobs were only reachable through a todo's "View
 * Process" link. A todo's "View Process" deep link fetches ONE job
 * straight into the store (`ensureJob`), archived or not, and the list used to
 * render whatever the store held — so an archived job appeared as an ordinary
 * row in the tab that opened it, in no other tab, and vanished on reload.
 *
 * The list's rule is now explicit: archived jobs are out of the list proper,
 * except the one that is selected, which stays so the selection is never
 * orphaned and is marked archived so the row explains itself.
 *
 * They are not out of REACH, though — the second half of these tests covers the
 * Archived section, the way back to a job an automatic sweep took away.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSidebar } from './JobsSidebar';
import { useConnectionStore, useJobStore, useAuthStore, usePresenceStore } from '@runhq/ui';
import type { Job } from '@runhq/server-protocol';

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
    status: 'idle',
    ownerUserId: null,
    channelId: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as Job;
}

const liveJob = makeJob({ id: 'job-live', name: 'Live Job', sortOrder: 0 });
const archivedJob = makeJob({ id: 'job-archived', name: 'Archived Job', sortOrder: 1, archivedAt: 1700 });

describe('JobsSidebar — archived jobs', () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = (selectedJobId: string | null) => {
    useJobStore.setState({
      jobs: new Map([[liveJob.id, liveJob], [archivedJob.id, archivedJob]]),
      selectedJobId,
    });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
  };

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null, quickTaskProjectId: null });
    usePresenceStore.setState({ users: [] });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  it('keeps an archived job out of the list — and out of the header count — when it is not selected', () => {
    render(null);
    expect(container.textContent).toContain('Live Job');
    expect(container.textContent).not.toContain('Archived Job');
    // "Jobs 1", not 2: the count has to agree with the rows under it.
    expect(container.querySelector('.sticky')?.textContent).toContain('1');
  });

  it('keeps the SELECTED archived job, so a job opened from a todo is not an orphaned selection', () => {
    render(archivedJob.id);
    expect(container.textContent).toContain('Archived Job');
    expect(container.querySelector('[aria-label="Archived job"]'), 'the row says it is archived').toBeTruthy();
  });

  it('does not mark a live job archived', () => {
    render(liveJob.id);
    const liveRow = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes('Live Job'));
    expect(liveRow, 'the live job renders a row').toBeTruthy();
    expect(liveRow!.querySelector('[aria-label="Archived job"]')).toBeNull();
  });

  it('shows the empty state when the only job in the project is archived and unselected', () => {
    useJobStore.setState({ jobs: new Map([[archivedJob.id, archivedJob]]), selectedJobId: null });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    expect(container.textContent).toContain('No jobs yet');
  });
});

describe('JobsSidebar — the Archived section', () => {
  let container: HTMLDivElement;
  let root: Root;
  let loadArchivedJobs: ReturnType<typeof vi.fn>;

  /** The way to the archive: Archived in the list's [⋯] (the menu opens to show it). */
  const archivedSectionButton = () => {
    const trigger = container.querySelector('button[aria-label="Filter jobs"]') as HTMLButtonElement | null;
    if (!trigger) return undefined;
    if (!document.body.querySelector('[role="menu"]')) act(() => { trigger.click(); });
    return Array.from(document.body.querySelectorAll('[role="menuitemcheckbox"]'))
      .find((b) => b.textContent?.includes('Archived')) as HTMLButtonElement | undefined;
  };

  const render = () => {
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
  };

  beforeEach(() => {
    localStorage.clear();
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    loadArchivedJobs = vi.fn(async () => {
      useJobStore.setState((state) => ({ jobs: new Map(state.jobs).set(archivedJob.id, archivedJob) }));
    });
    useJobStore.setState({
      jobs: new Map([[liveJob.id, liveJob]]),
      selectedJobId: null,
      quickTaskProjectId: null,
      loadArchivedJobs,
    } as any);
    usePresenceStore.setState({ users: [] });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  it('offers a collapsed Archived section without fetching anything', () => {
    render();
    expect(archivedSectionButton(), 'the way in must exist before anything is loaded').toBeTruthy();
    expect(loadArchivedJobs).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Archived Job');
  });

  it('fetches and lists the archived jobs when the section is expanded', async () => {
    render();
    // Two steps, each its own act: the menu has to be on screen before its row
    // can be pressed.
    const archivedRow = archivedSectionButton()!;
    await act(async () => { archivedRow.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    expect(loadArchivedJobs).toHaveBeenCalledWith(PROJECT_ID);
    expect(container.textContent).toContain('Archived Job');
  });

  it('keeps the archived rows out of the live list and its count', async () => {
    render();
    // Two steps, each its own act: the menu has to be on screen before its row
    // can be pressed.
    const archivedRow = archivedSectionButton()!;
    await act(async () => { archivedRow.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    expect(container.querySelector('.sticky')?.textContent).toContain('1');
  });

  it('is reachable on a project whose live list is empty', () => {
    useJobStore.setState({ jobs: new Map(), selectedJobId: null });
    render();
    expect(container.textContent).toContain('No jobs yet');
    expect(archivedSectionButton(), 'an empty live list must not hide the archive').toBeTruthy();
  });

  it('lists a selected archived job once, not twice, when the section holding it is open', async () => {
    useJobStore.setState({ jobs: new Map([[liveJob.id, liveJob]]), selectedJobId: archivedJob.id });
    render();
    // Two steps, each its own act: the menu has to be on screen before its row
    // can be pressed.
    const archivedRow = archivedSectionButton()!;
    await act(async () => { archivedRow.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

    const rows = Array.from(container.querySelectorAll('a')).filter((a) => a.textContent?.includes('Archived Job'));
    expect(rows.length, 'the selected archived job must not appear in both lists').toBe(1);
  });

  it('remembers that the section was open and loads it on the next mount', async () => {
    render();
    // Two steps, each its own act: the menu has to be on screen before its row
    // can be pressed.
    const archivedRow = archivedSectionButton()!;
    await act(async () => { archivedRow.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    act(() => { root.unmount(); });

    loadArchivedJobs.mockClear();
    root = createRoot(container);
    render();

    expect(loadArchivedJobs).toHaveBeenCalledWith(PROJECT_ID);
  });
});
