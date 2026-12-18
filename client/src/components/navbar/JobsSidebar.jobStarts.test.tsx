// @vitest-environment jsdom
/**
 * A job being started shows in the Jobs list the moment New job closes —
 * "Starting…" — and a failed start says why, with Retry, in the same place.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSidebar } from './JobsSidebar';
import { clearJobStarts, startJobInBackground, useAuthStore, useConnectionStore, useJobStore, usePresenceStore } from '@runhq/ui';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const PROJECT_ID = 'proj-abc';

describe('JobsSidebar — jobs being started', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearJobStarts();
    useConnectionStore.setState({ serverId: 'ws-1', isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null, quickTaskProjectId: null, loadArchivedJobs: vi.fn(async () => {}) as any });
    usePresenceStore.setState({ users: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />); });
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
  });

  it('shows "Starting…" in place of the empty line while the start is in flight', async () => {
    let finish!: (id: string) => void;
    act(() => {
      startJobInBackground({ projectId: PROJECT_ID, title: 'Fix the banner', run: () => new Promise((r) => { finish = r; }) });
    });
    const row = container.querySelector('[data-testid="job-start-row"]');
    expect(row?.textContent).toContain('Fix the banner');
    expect(row?.textContent).toContain('jobStarting');
    expect(container.textContent).not.toContain('No jobs yet');
    await act(async () => { finish('job-1'); await Promise.resolve(); });
    expect(container.querySelector('[data-testid="job-start-row"]')).toBeNull();
  });

  it('a start for another project is not shown here', () => {
    act(() => {
      startJobInBackground({ projectId: 'proj-other', title: 'Elsewhere', run: () => new Promise(() => {}) });
    });
    expect(container.querySelector('[data-testid="job-start-row"]')).toBeNull();
  });

  it('a failed start says why and Retry runs it again', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error('Couldn’t start the job.')).mockReturnValue(new Promise(() => {}));
    await act(async () => {
      startJobInBackground({ projectId: PROJECT_ID, title: 'Doomed', run });
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Couldn’t start the job.');
    const retry = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'jobStartRetry')!;
    act(() => { retry.click(); });
    expect(run).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="job-start-row"]')?.textContent).toContain('jobStarting');
  });
});
