// @vitest-environment jsdom
/**
 * Searching the Jobs list reaches the ARCHIVED jobs too.
 *
 * The reported bug: type a job's name into the search box and the list answers
 * "No matching jobs" — while the Archived section immediately below it is open,
 * unfiltered, and has that very job in it. Search only ever narrowed the live
 * list; the archive it sat on top of was left showing all 427 of its rows.
 *
 * The rule these tests pin: a search is asked of the project's jobs, not of the
 * live half of them. So while a query is running the Archived section is
 * narrowed by the same query, it is fetched whether or not it has been opened
 * (nothing can be searched that was never loaded), it opens itself onto its
 * hits — the same discipline the owner groups already follow under a narrowing,
 * where a fold must not hide a match — and "No matching jobs" is only said when
 * neither half matched.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useTodoStore } from '@runhq/ui';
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

const liveJob = makeJob({ id: 'job-live', name: 'Deploy pipeline', sortOrder: 0 });
const archivedHit = makeJob({ id: 'job-arch-hit', name: 'agent selection clarity', archivedAt: 1700 });
const archivedMiss = makeJob({ id: 'job-arch-miss', name: 'korean filename download', archivedAt: 1600 });

describe('JobsSidebar — search reaches archived jobs', () => {
  let container: HTMLDivElement;
  let root: Root;
  let loadArchivedJobs: ReturnType<typeof vi.fn>;

  const render = () => {
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
  };

  /** Open the search box and type `q`, letting the archived fetch settle. */
  const search = async (q: string) => {
    const toggle = container.querySelector('button[aria-label="Search jobs"]') as HTMLButtonElement;
    if (!container.querySelector('input[type="text"]')) {
      act(() => { toggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    }
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, q);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const archivedSectionButton = () =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Archived'));

  beforeEach(() => {
    localStorage.clear();
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    // The archive is not in the store until it is fetched — exactly as in the
    // app, where the rows are excluded from every hydration.
    loadArchivedJobs = vi.fn(async () => {
      useJobStore.setState((state) => ({
        jobs: new Map(state.jobs)
          .set(archivedHit.id, archivedHit)
          .set(archivedMiss.id, archivedMiss),
      }));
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

  it('fetches the archive when a search starts, even though the section was never opened', async () => {
    render();
    expect(loadArchivedJobs).not.toHaveBeenCalled();
    await search('agent');
    expect(loadArchivedJobs).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('finds an archived job by name and does not claim there are no matches', async () => {
    render();
    await search('agent selection');
    expect(container.textContent, 'the archived job matching the query must be on screen')
      .toContain('agent selection clarity');
    expect(container.textContent, 'the hit is right there — nothing matched is false')
      .not.toContain('No matching jobs');
  });

  it('narrows the archived section to the query instead of listing the whole archive', async () => {
    render();
    await search('agent selection');
    expect(container.textContent).not.toContain('korean filename download');
    expect(container.textContent).not.toContain('Deploy pipeline');
  });

  it('still says "No matching jobs" when neither the live list nor the archive matches', async () => {
    render();
    await search('zzzz-nope');
    await vi.waitFor(() => expect(container.textContent).toContain('No matching jobs'));
  });

  it('says no match only once the archive and the server search have answered', async () => {
    let finishArchive = () => {};
    useJobStore.setState({
      loadArchivedJobs: vi.fn(() => new Promise<void>((resolve) => { finishArchive = resolve; })),
    } as any);
    let finishSearch: (ids: Set<string>) => void = () => {};
    const searchTodos = useTodoStore.getState().searchTodos;
    useTodoStore.setState({
      searchTodos: vi.fn(() => new Promise<Set<string>>((resolve) => { finishSearch = resolve; })),
    } as any);
    try {
      render();
      await search('zzzz-nope');
      expect(container.textContent, 'the archive has not answered').not.toContain('No matching jobs');
      await act(async () => { finishArchive(); });
      await vi.waitFor(() => expect(useTodoStore.getState().searchTodos).toHaveBeenCalled());
      expect(container.textContent, 'the server search has not answered').not.toContain('No matching jobs');
      await act(async () => { finishSearch(new Set()); });
      expect(container.textContent).toContain('No matching jobs');
    } finally {
      useTodoStore.setState({ searchTodos } as any);
    }
  });

  it('answers under the Archived label, with how many matched', async () => {
    render();
    await search('agent');
    const label = Array.from(container.querySelectorAll('div')).find((d) => d.textContent?.startsWith('Archived') && d.children.length === 2);
    expect(label?.textContent).toMatch(/^Archived\d+$/);
  });

  it('gives the tabs back once the search is cleared', async () => {
    render();
    await search('agent');
    expect(container.querySelector('[role="tablist"]'), 'a search answers across all three').toBeNull();
    await search('');
    expect(container.querySelector('[role="tablist"]')).not.toBeNull();
  });

  it('surfaces an archived job the server matched by CHAT content, not just by name', async () => {
    // The server half of the search: `jobs.searchChat` returns the ids of jobs
    // whose conversation contains the query. An archived job's chat is chat
    // too, so its id arriving here has to land somewhere visible.
    vi.useFakeTimers();
    try {
      (globalThis as any).window.server = {
        jobs: { searchChat: vi.fn(async () => [archivedMiss.id]) },
      };
      render();
      await search('reticulating');
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(container.textContent).toContain('korean filename download');
    } finally {
      delete (globalThis as any).window.server;
      vi.useRealTimers();
    }
  });
});
