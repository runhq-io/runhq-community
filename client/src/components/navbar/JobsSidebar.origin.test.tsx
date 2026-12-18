// @vitest-environment jsdom
/**
 * A system job — one a tool started — carries that tool's icon before its
 * name, and stays in its owner's group; a person's own job carries none.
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

const makeJob = (over: Partial<Job>): Job => ({
  id: 'job-x', serverId: WS_ID, projectId: PROJECT_ID, agentId: null, name: 'Job X', status: 'idle',
  ownerUserId: null, channelId: null, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
} as Job);

describe('JobsSidebar — system jobs', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    usePresenceStore.setState({ users: [] });
    useJobStore.setState({
      jobs: new Map([
        ['job-deploy', makeJob({ id: 'job-deploy', name: 'Fix the failed deploy', origin: 'deploy', sortOrder: 0 })],
        ['job-sdk', makeJob({ id: 'job-sdk', name: 'Set up RunHQ in this app', origin: 'settings', sortOrder: 1 })],
        ['job-own', makeJob({ id: 'job-own', name: 'Fix the header', origin: null, sortOrder: 2 })],
      ]),
      selectedJobId: null,
      quickTaskProjectId: null,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
  });

  const row = (name: string) => [...container.querySelectorAll('li[draggable]')].find((li) => li.textContent?.includes(name))!;

  it('marks each system job with the icon of the tool that started it, named for the tool', () => {
    act(() => { root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />); });
    const deploy = row('Fix the failed deploy').querySelector('[data-testid="job-origin-icon"]');
    expect(deploy?.getAttribute('data-origin')).toBe('deploy');
    expect(deploy?.getAttribute('aria-label')).toBe('Started from Deploy');
    expect(row('Set up RunHQ').querySelector('[data-testid="job-origin-icon"]')?.getAttribute('aria-label')).toBe('Started from Settings');
    expect(row('Fix the header').querySelector('[data-testid="job-origin-icon"]')).toBeNull();
  });
});
