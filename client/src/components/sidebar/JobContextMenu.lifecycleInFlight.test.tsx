// @vitest-environment jsdom
/**
 * Ending or deleting a job while the request is still out.
 *
 * The right-click menu used to stay mounted — invisible — until the End
 * Session / Delete request answered, holding the job list's only menu slot:
 * right-clicking any other job in the meantime opened nothing, so clearing out
 * several finished jobs meant waiting out each teardown in turn. And the job
 * being ended looked untouched the whole time.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSidebar } from '../navbar/JobsSidebar';
import { JobNoticeHost, useJobNoticeStore } from './JobConfirmDialog';
import { useConnectionStore, useJobStore, useAuthStore } from '@runhq/ui';
import type { Job } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

const WS_ID = 'ws-123';
const PROJECT_ID = 'proj-abc';

function makeJob(over: Partial<Job>): Job {
  return {
    id: 'job-a',
    serverId: WS_ID,
    projectId: PROJECT_ID,
    agentId: null,
    name: 'Alpha Job',
    status: 'working',
    ownerUserId: null,
    gitBranch: null,
    gitWorktreePath: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as unknown as Job;
}

describe('a job lifecycle request in flight', () => {
  let container: HTMLDivElement;
  let root: Root;
  let answerClose: (v: unknown) => void;
  let answerDelete: (v: unknown) => void;
  let close: ReturnType<typeof vi.fn<unknown[], Promise<unknown>>>;
  let del: ReturnType<typeof vi.fn<unknown[], Promise<unknown>>>;

  const alpha = makeJob({ id: 'job-a', name: 'Alpha Job', sortOrder: 0 } as Partial<Job>);
  const beta = makeJob({ id: 'job-b', name: 'Beta Job', sortOrder: 1 } as Partial<Job>);
  const done = makeJob({ id: 'job-c', name: 'Gamma Job', status: 'completed', sortOrder: 2 } as Partial<Job>);

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    // The REAL store actions, against a workspace that has not answered yet.
    close = vi.fn((..._args: unknown[]) => new Promise((r) => { answerClose = r; }));
    del = vi.fn((..._args: unknown[]) => new Promise((r) => { answerDelete = r; }));
    (window as any).server = {
      jobs: {
        close,
        delete: del,
        update: vi.fn(async (id: string, patch: Partial<Job>) => ({ ...useJobStore.getState().jobs.get(id)!, ...patch })),
        setArchived: vi.fn(async () => true),
      },
    };
    useJobStore.setState({
      jobs: new Map([[alpha.id, alpha], [beta.id, beta], [done.id, done]]),
      pendingLifecycle: new Map(),
      selectedJobId: null,
      quickTaskProjectId: null,
    });
    useJobNoticeStore.setState({ notices: [] });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root.render(<><JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} /><JobNoticeHost /></>); });
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    delete (window as any).server;
  });

  const row = (name: string) => Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes(name))!;
  const button = (label: string) =>
    Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
  const rightClick = (name: string) => act(() => {
    row(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
  const click = async (el: HTMLElement) => {
    await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); await Promise.resolve(); });
  };

  it('opens another job’s menu while one job is still being ended', async () => {
    rightClick('Alpha Job');
    await click(button('endSession')!);
    await click(button('Confirm')!);
    expect(close).toHaveBeenCalledWith('job-a', { cleanupWorktree: false, discardWork: false });

    rightClick('Beta Job');
    expect(button('Rename'), "Beta's menu should open while Alpha's close is out").toBeTruthy();
    expect(button('endSession'), 'with its own End session').toBeTruthy();
  });

  it('marks the job being ended on its row until the close answers', async () => {
    rightClick('Alpha Job');
    await click(button('endSession')!);
    await click(button('Confirm')!);

    const badge = row('Alpha Job').querySelector('[data-testid="job-lifecycle-badge"]');
    expect(badge, 'the row should say it is ending').toBeTruthy();
    expect(badge!.textContent).toContain('jobEnding');
    expect(row('Beta Job').querySelector('[data-testid="job-lifecycle-badge"]')).toBeFalsy();

    await act(async () => { answerClose({ job: { ...alpha, status: 'completed' }, worktree: null }); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    // Ended means archived: the row leaves the live list, and nothing anywhere still says "ending".
    expect(useJobStore.getState().pendingLifecycle.has('job-a')).toBe(false);
    expect(container.querySelector('[data-testid="job-lifecycle-badge"]'), 'gone once it answered').toBeFalsy();
  });

  it('marks the job being deleted, and lets the next one be deleted meanwhile', async () => {
    rightClick('Gamma Job');
    await click(button('Delete')!);
    await click(button('Confirm')!);
    expect(del).toHaveBeenCalledWith('job-c', { cleanupWorktree: false, discardWork: false });
    expect(row('Gamma Job').querySelector('[data-testid="job-lifecycle-badge"]')!.textContent).toContain('jobDeleting');

    rightClick('Beta Job');
    expect(button('Rename')).toBeTruthy();

    await act(async () => { answerDelete(true); await Promise.resolve(); await Promise.resolve(); });
    expect(Array.from(container.querySelectorAll('a')).some((a) => a.textContent?.includes('Gamma Job')), 'deleted job leaves the list').toBe(false);
  });

  it('offers no second End session for a job already being ended', async () => {
    rightClick('Alpha Job');
    await click(button('endSession')!);
    await click(button('Confirm')!);

    rightClick('Alpha Job');
    expect(button('endSession'), 'not offered twice').toBeFalsy();
    const pending = button('jobEnding');
    expect(pending, 'says it is already ending').toBeTruthy();
    expect(pending!.disabled).toBe(true);
  });

  it('still shows what the action had to say after the menu is long gone', async () => {
    rightClick('Alpha Job');
    await click(button('endSession')!);
    await click(button('Confirm')!);

    // The close failed (a concurrent close won, 503, …).
    await act(async () => { answerClose(null); await Promise.resolve(); await Promise.resolve(); });

    const notice = document.body.querySelector('[data-testid="cleanup-notice"]');
    expect(notice, 'the failure must still be surfaced').toBeTruthy();
    expect(notice!.textContent).toMatch(/couldn.t be ended/i);
  });
});
