// @vitest-environment jsdom
/**
 * Opening a task from another tool — the Deploy tab's "View ticket" — goes to
 * the Jobs tool, on the task's job. It used to open the page-level task modal
 * (the job's Details) over the Deploy tab instead of the job itself.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { useProjectStore, useJobStore, useChannelStore, useConnectionStore, useTabStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import { TabContent } from './TabContent';

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
// The Deploy view stands in for any tool that opens a task: one button that
// asks the host for the ticket, exactly as its "View ticket" does. The app
// mounts it as LinkedDeployView (tools/toolViews.tsx).
vi.mock('./DeployView', () => ({
  LinkedDeployView: ({ onOpenTicket }: { onOpenTicket: (id: string) => void }) => (
    <button type="button" onClick={() => onOpenTicket('todo_1')}>VIEW_TICKET</button>
  ),
}));
vi.mock('../JobView', () => ({ JobView: () => null, default: () => null }));
vi.mock('./JobsSidebar', () => ({ JobsSidebar: () => null, default: () => null }));
vi.mock('../TodoView', () => ({ TodoView: () => null, default: () => null }));
vi.mock('../FilesChannelView', () => ({ FilesChannelView: () => null }));
vi.mock('../ProjectWorkspaceView', () => ({ ProjectWorkspaceView: () => null, default: () => null }));
vi.mock('../../pages/ProjectSettingsPage', () => ({ ProjectSettingsPage: () => null }));
vi.mock('./GitView', () => ({ GitView: () => null, default: () => null }));
vi.mock('../ChannelView', () => ({ ChannelView: () => null, default: () => null }));

const PROJECT_ID = 'p1';

function Location() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname + loc.search}</div>;
}

function renderDeployTab(onSelectJob: (id: string) => void) {
  return render(
    <MemoryRouter initialEntries={['/server/s1/project/p1/deploy']}>
      <TabContent
        projectId={PROJECT_ID}
        selection={{ kind: 'tab', tab: 'deploy' }}
        onSelectJob={onSelectJob}
        selectedJobId={null}
        isAdmin
      />
      <Location />
    </MemoryRouter>,
  );
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('TabContent — opening a task from another tool', () => {
  const fetchTodo = vi.fn();
  beforeEach(() => {
    fetchTodo.mockReset();
    (window as any).server = { todos: { get: fetchTodo } };
    useConnectionStore.setState({ serverId: 's1' } as any);
    useProjectStore.setState({
      projects: new Map([[PROJECT_ID, { id: PROJECT_ID, name: 'Proj', serverId: 's1', deployConfig: { environments: [] } } as any]]),
    });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null });
    useChannelStore.setState({ channels: new Map() });
    useTodoStore.setState({ todos: new Map(), todoIndex: null, viewTaskRequest: null });
  });

  it("opens the ticket's job in the Jobs tool, not the task modal", async () => {
    useTodoStore.getState().upsertRows([{ id: 'todo_1', channelId: 'c1', title: 'Fix', description: 'd', jobId: 'job_1' } as any]);
    const onSelectJob = vi.fn();
    renderDeployTab(onSelectJob);

    fireEvent.click(screen.getByText('VIEW_TICKET'));
    await flush();

    expect(onSelectJob).toHaveBeenCalledWith('job_1');
    expect(useTabStore.getState().getLayout(PROJECT_ID).selection).toEqual({ kind: 'tab', tab: 'jobs' });
    expect(useTodoStore.getState().viewTaskRequest).toBeNull();
  });

  it("finds the job of a ticket the task list has not loaded (archived)", async () => {
    fetchTodo.mockResolvedValue({ id: 'todo_1', channelId: 'c1', title: 'Fix', description: 'd', jobId: 'job_9' });
    const onSelectJob = vi.fn();
    renderDeployTab(onSelectJob);

    fireEvent.click(screen.getByText('VIEW_TICKET'));
    await flush();

    expect(fetchTodo).toHaveBeenCalledWith('todo_1');
    expect(onSelectJob).toHaveBeenCalledWith('job_9');
  });

  it('opens a ticket with no job yet beside the Jobs list, where its job will appear', async () => {
    useTodoStore.getState().upsertRows([{ id: 'todo_1', channelId: 'c1', title: 'Fix', description: 'd', jobId: null } as any]);
    const onSelectJob = vi.fn();
    renderDeployTab(onSelectJob);

    fireEvent.click(screen.getByText('VIEW_TICKET'));
    await flush();

    expect(onSelectJob).not.toHaveBeenCalled();
    expect(screen.getByTestId('location').textContent).toBe('/server/s1/project/p1/jobs?todo=todo_1');
    expect(useTodoStore.getState().viewTaskRequest).toBeNull();
  });
});
