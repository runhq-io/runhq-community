// @vitest-environment jsdom
/**
 * Reports has two scopes. As a project tool everything it reads is scoped to
 * its project, a row opens its task over the tool (no navigation away), and a
 * live event — which names no project — re-reads the scoped first page
 * instead of being prepended as-is. As the server-wide page it reads the
 * whole server, names each row's project, and opens a task in its project.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useConnectionStore, useProjectStore, useTodoStore } from '@runhq/ui';
import type { ActivityLogEntry, Project } from '@runhq/server-protocol';
import { ReportsView, type ReportsScope } from './ReportsView';

// recharts measures its container; jsdom has none to measure.
vi.mock('./MemberActivityCharts', () => ({ MemberActivityCharts: () => null }));
// The Errors section's own behaviour is ErrorsView's test; here only where it mounts.
const errorsView = vi.fn((_props: { projectId: string; serverId?: string; embedded?: boolean }) => <div data-testid="errors-view" />);
vi.mock('../errors/ErrorsView', () => ({ ErrorsView: (props: { projectId: string; serverId?: string; embedded?: boolean }) => errorsView(props) }));

const PROJECT = { id: 'proj_a', name: 'A', serverId: 'srv_1' } as unknown as Project;

const PROJECT_B = { id: 'proj_b', name: 'Bravo', serverId: 'srv_1' } as unknown as Project;

const entry = (id: string, todoId: string, todoProjectId?: string): ActivityLogEntry => ({
  id, todoId, type: 'task_created', createdBy: 'u1', createdByName: 'Ann', createdAt: Date.now(), todoTitle: `Task ${todoId}`,
  ...(todoProjectId ? { todoProjectId } : {}),
});

let liveListener: ((data: unknown) => void) | null = null;
const api = {
  list: vi.fn(),
  memberStats: vi.fn(),
  memberActivity: vi.fn(),
  onCreated: vi.fn((cb: (data: unknown) => void) => { liveListener = cb; return () => { liveListener = null; }; }),
};

let root: Root | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

async function mount(scope: ReportsScope = { kind: 'project', project: PROJECT }) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ReportsView scope={scope} />); });
  await flush();
}

function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

beforeEach(() => {
  api.list.mockReset().mockResolvedValue({ entries: [entry('e1', 't1')], total: 1 });
  api.memberStats.mockReset().mockResolvedValue([]);
  api.memberActivity.mockReset().mockResolvedValue({ buckets: [] });
  api.onCreated.mockClear();
  (window as any).server = {
    activityLog: api,
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
  };
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  useTodoStore.setState({ viewTaskRequest: null });
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('ReportsView', () => {
  it('reads member stats and activity for its own project only', async () => {
    await mount();
    expect(api.memberStats).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), 'proj_a');
    expect(api.memberActivity).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), 'day', 'proj_a');
    expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'proj_a' }));
  });

  it('has no way "back" — the strip is how you leave a tool', async () => {
    await mount();
    expect(container!.querySelector('h2')?.textContent).toBe('Reports');
    const labels = Array.from(container!.querySelectorAll('button')).map((b) => b.textContent?.trim() || b.getAttribute('aria-label'));
    expect(labels).toEqual(expect.arrayContaining(['Members', 'Activity']));
    expect(labels.some((l) => !l)).toBe(false);
  });

  it('has an Errors section for its project, mounted on first visit and kept after', async () => {
    errorsView.mockClear();
    await mount();
    expect(errorsView).not.toHaveBeenCalled();
    click(container!.querySelector('[data-testid="reports-section-errors"]'));
    await flush();
    expect(errorsView).toHaveBeenCalledWith({ projectId: 'proj_a', serverId: 'srv_1', embedded: true });
    click(container!.querySelector('[data-testid="reports-section-members"]'));
    await flush();
    const section = container!.querySelector<HTMLElement>('[data-testid="reports-errors"]');
    expect(section).not.toBeNull();
    expect(section!.style.display).toBe('none');
  });

  it('opens an activity row’s task over the tool', async () => {
    await mount();
    click(container!.querySelector('[data-testid="reports-section-activity"]'));
    await flush();
    click(Array.from(container!.querySelectorAll('tbody tr')).find((tr) => tr.textContent?.includes('Task t1')));
    expect(useTodoStore.getState().viewTaskRequest).toEqual({ todoId: 't1' });
  });

  it('re-reads the scoped first page on a live event instead of prepending it', async () => {
    await mount();
    click(container!.querySelector('[data-testid="reports-section-activity"]'));
    await flush();
    api.list.mockClear();
    api.list.mockResolvedValue({ entries: [entry('e2', 't2'), entry('e1', 't1')], total: 2 });
    await act(async () => { liveListener?.({ entry: entry('other-project', 'tx') }); });
    await flush();
    expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'proj_a', offset: 0 }));
    expect(container!.textContent).toContain('Task t2');
    expect(container!.textContent).not.toContain('Task tx');
  });
});

describe('ReportsView — server-wide', () => {
  const onOpenTask = vi.fn();
  const SERVER: ReportsScope = { kind: 'server', onOpenTask };

  beforeEach(() => {
    onOpenTask.mockReset();
    api.list.mockResolvedValue({ entries: [entry('e1', 't1', 'proj_b')], total: 1 });
    useProjectStore.setState({ projects: new Map([[PROJECT_B.id, PROJECT_B]]) } as never);
  });

  async function openActivity() {
    await mount(SERVER);
    click(container!.querySelector('[data-testid="reports-section-activity"]'));
    await flush();
  }

  it('reads the whole server — no project narrows any read', async () => {
    await mount(SERVER);
    expect(container!.querySelector('h2')?.textContent).toBe('Server Reports');
    expect(api.memberStats).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), undefined);
    expect(api.memberActivity).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), 'day', undefined);
    expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ projectId: undefined }));
  });

  it('has no Errors section: errors belong to one project’s app', async () => {
    await mount(SERVER);
    expect(container!.querySelector('[data-testid="reports-section-errors"]')).toBeNull();
  });

  it('names each row’s project', async () => {
    await openActivity();
    expect(Array.from(container!.querySelectorAll('thead th')).map((th) => th.textContent)).toContain('Project');
    const row = Array.from(container!.querySelectorAll('tbody tr')).find((tr) => tr.textContent?.includes('Task t1'));
    expect(row?.textContent).toContain('Bravo');
  });

  it('opens a row’s task in its own project, not over the page', async () => {
    await openActivity();
    click(Array.from(container!.querySelectorAll('tbody tr')).find((tr) => tr.textContent?.includes('Task t1')));
    expect(onOpenTask).toHaveBeenCalledWith('proj_b', 't1');
    expect(useTodoStore.getState().viewTaskRequest).toBeNull();
  });
});
