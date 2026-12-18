// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { configurePlatform, useConnectionStore, useJobStore, useProjectStore, useTabStore } from '@runhq/ui';
import { useBuildLaunch } from './useBuildLaunch';

beforeAll(() => {
  // The stores persist selections through the platform's storage.
  const mem = new Map<string, string>();
  const storage = {
    get: async (k: string) => mem.get(k) ?? null,
    set: async (k: string, v: string) => { mem.set(k, v); },
    remove: async (k: string) => { mem.delete(k); },
  };
  try {
    configurePlatform({
      storage,
      secureStorage: { ...storage, isSecure: true },
      env: { apiUrl: '', consoleUrl: '', isDev: true },
      navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
      timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
    } as any);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

// The REAL hook over the REAL stores, with only the transport stubbed. The
// modal and launcher tests both mock this hook away, which is how a call into
// a store action that no longer existed shipped unnoticed: `launch` resolved
// the job and then threw on the way to revealing it.
beforeEach(() => {
  useConnectionStore.setState({ serverId: 's1' } as any);
  useProjectStore.setState({ projects: new Map(), selectedProjectId: null } as any);
  useTabStore.setState({ layouts: {} } as any);
  useTabStore.getState().setSaver(null);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
  (window as any).server = {
    projects: { create: vi.fn().mockResolvedValue({ id: 'p1', name: 'Stripe Sync', startingFolder: '/w/stripe-sync' }) },
    todos: { create: vi.fn().mockResolvedValue({ id: 't1', projectId: 'p1', channelId: 'ch_todo', title: 'Sync Stripe revenue', status: 'pending' }) },
    jobs: {
      create: vi.fn().mockResolvedValue({ id: 'j1', projectId: 'p1', updatedAt: 1 }),
      listOrThrow: vi.fn().mockResolvedValue([{ id: 'j1' }]),
    },
  };
});

describe('useBuildLaunch', () => {
  it('lands the user on the new job without error', async () => {
    const { result } = renderHook(() => useBuildLaunch());

    let launched: unknown;
    await act(async () => {
      launched = await result.current.launch({ prompt: 'Sync Stripe revenue', projectName: 'Stripe Sync', coder: 'claude-code' });
    });

    expect(launched).toEqual({ projectId: 'p1', taskId: 't1', jobId: 'j1', folderName: 'stripe-sync' });
    // Filed by PROJECT: the new project's task channel is written server-side
    // and this client may not have heard of it yet.
    const task = (window as any).server.todos.create.mock.calls[0][0];
    expect(task).toMatchObject({ projectId: 'p1', title: 'Sync Stripe revenue' });
    expect(task.channelId).toBeUndefined();
    expect((window as any).server.jobs.create.mock.calls[0][0]).toMatchObject({ projectId: 'p1', todoId: 't1' });
    expect(result.current.error).toBeNull();
    expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'jobs' });
    expect(useJobStore.getState().selectedJobId).toBe('j1');
  });
});
