// @vitest-environment jsdom
/**
 * The "Next deploy" preview must follow the tickets it is made of.
 *
 * The Deploy tab is a keep-alive pane: once visited it stays mounted while the
 * operator works elsewhere. Its preview used to be read only on mount, on an
 * env switch and when a deploy finished — so a ticket merged afterwards never
 * appeared ("0 tickets staged" with a merged ticket waiting), until a reload.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, renderHook, screen, waitFor, cleanup, act } from '@testing-library/react';
import type { Project, DeployPendingPreview } from '@runhq/server-protocol';
import { DeployView } from './DeployView';
import { installViewportMatchMedia, type ViewportMatchMedia } from '@/test/viewportMatchMedia';

let viewport: ViewportMatchMedia;
beforeEach(() => { viewport = installViewportMatchMedia(1280); });
afterEach(() => viewport.restore());

vi.mock('../TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => (
    <div data-testid="terminal-viewport" data-terminal-id={terminalId} />
  ),
}));

// Two envs on one branch, beta before production — the reporter's pipeline.
const project: Project = {
  id: 'proj-1',
  serverId: 's1',
  name: 'Development',
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  deployConfig: {
    environments: [
      { id: 'env-beta', name: 'beta', branch: 'main', command: './deploy.sh' },
      { id: 'env-prod', name: 'production', branch: 'main', command: './deploy.sh' },
    ],
  },
} as unknown as Project;

const empty: DeployPendingPreview = {
  environmentId: 'env-beta',
  environmentName: 'beta',
  branch: 'main',
  commitSha: 'abc',
  tickets: [],
};
const withTicket: DeployPendingPreview = {
  ...empty,
  commitSha: 'def',
  tickets: [{ canonicalTaskId: 't1', todoId: 't1', title: 'all possible aspect ratios' }],
};

type Listener = (data: unknown) => void;
let listeners: Record<string, Listener[]>;
const on = (name: string) => (cb: Listener) => {
  (listeners[name] ??= []).push(cb);
  return () => { listeners[name] = listeners[name].filter((l) => l !== cb); };
};
const fire = (name: string, data?: unknown) => act(async () => { for (const l of listeners[name] ?? []) l(data); });

let pendingMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  listeners = {};
  pendingMock = vi.fn().mockResolvedValue(empty);
  (window as unknown as { server: unknown }).server = {
    deploy: {
      history: vi.fn().mockResolvedValue([]),
      trigger: vi.fn(),
      interrupt: vi.fn(),
      pending: pendingMock,
      onUpdate: on('deploy'),
    },
    todos: {
      onCreated: on('todo:created'),
      onUpdated: on('todo:updated'),
      onDeleted: on('todo:deleted'),
    },
    connection: { onConnected: on('connected') },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const todo = (over: Record<string, unknown>) => ({ todo: { id: 't1', projectId: 'proj-1', status: 'in_progress', isArchived: false, ...over } });

async function mountWithEmptyPreview() {
  render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
  expect(await screen.findByText(/0 tickets staged/i)).toBeTruthy();
  expect(pendingMock).toHaveBeenCalledTimes(1);
}

describe('DeployView — the staged preview follows ticket status', () => {
  it('re-reads the preview when a ticket of the project is merged while the pane is open', async () => {
    await mountWithEmptyPreview();
    pendingMock.mockResolvedValue(withTicket);

    await fire('todo:updated', todo({ status: 'merged' }));

    expect(await screen.findByText(/1 ticket staged/i)).toBeTruthy();
    expect(screen.getByText('all possible aspect ratios')).toBeTruthy();
  });

  it('re-reads the preview when a staged ticket leaves the set (deployed to the target env)', async () => {
    pendingMock.mockResolvedValue(withTicket);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    expect(await screen.findByText(/1 ticket staged/i)).toBeTruthy();
    pendingMock.mockResolvedValue(empty);

    await fire('todo:updated', todo({ status: 'deployed:env-beta' }));

    expect(await screen.findByText(/0 tickets staged/i)).toBeTruthy();
  });

  it('re-reads the preview when a staged ticket is deleted', async () => {
    pendingMock.mockResolvedValue(withTicket);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    expect(await screen.findByText(/1 ticket staged/i)).toBeTruthy();
    pendingMock.mockResolvedValue(empty);

    await fire('todo:deleted', { todoId: 't1' });

    expect(await screen.findByText(/0 tickets staged/i)).toBeTruthy();
  });

  it('re-reads the preview after the connection comes back (events may have been missed)', async () => {
    await mountWithEmptyPreview();
    pendingMock.mockResolvedValue(withTicket);

    await fire('connected');

    expect(await screen.findByText(/1 ticket staged/i)).toBeTruthy();
  });

  it('does not re-read for changes that cannot move the staged set', async () => {
    await mountWithEmptyPreview();

    await fire('todo:updated', todo({ status: 'in_progress' }));        // not staged before or after
    await fire('todo:updated', todo({ status: 'merged', projectId: 'other' })); // another project
    await fire('todo:updated', todo({ status: 'merged', isArchived: true }));   // archived never ships
    await fire('todo:deleted', { todoId: 'not-previewed' });

    expect(pendingMock).toHaveBeenCalledTimes(1);
  });

  it('coalesces a burst of changes into one follow-up read while a read is in flight', async () => {
    await mountWithEmptyPreview();
    let resolve: (v: DeployPendingPreview) => void = () => {};
    pendingMock.mockImplementation(() => new Promise<DeployPendingPreview>((r) => { resolve = r; }));

    await fire('todo:updated', todo({ id: 'a', status: 'merged' }));
    await fire('todo:updated', todo({ id: 'b', status: 'merged' }));
    await fire('todo:updated', todo({ id: 'c', status: 'merged' }));
    expect(pendingMock).toHaveBeenCalledTimes(2); // the in-flight read; b and c wait for it

    pendingMock.mockResolvedValue(withTicket);
    await act(async () => { resolve(empty); });

    await waitFor(() => expect(pendingMock).toHaveBeenCalledTimes(3)); // ONE follow-up for b and c
    expect(await screen.findByText(/1 ticket staged/i)).toBeTruthy();
  });
});

describe('useDeployPanel — a re-selected env never strands the preview', () => {
  it('keeps re-reading after the current env is re-selected while a read is in flight', async () => {
    // The mobile env picker calls selectEnv for every row, the checked one included.
    const { useDeployPanel } = await import('@runhq/ui');
    const environments = project.deployConfig!.environments;
    const { result } = renderHook(() => useDeployPanel({ projectId: 'proj-1', environments, isAdmin: true }));
    await waitFor(() => expect(result.current.previewPending).toEqual(empty));

    let resolve: (v: DeployPendingPreview) => void = () => {};
    pendingMock.mockImplementation(() => new Promise<DeployPendingPreview>((r) => { resolve = r; }));
    await fire('todo:updated', todo({ id: 'a', status: 'merged' })); // a read goes out
    act(() => { result.current.selectEnv('env-beta'); });           // same env: no new read
    pendingMock.mockResolvedValue(withTicket);
    await act(async () => { resolve(empty); });

    // The dropped answer is re-read, and later changes still trigger reads.
    await waitFor(() => expect(result.current.previewPending).toEqual(withTicket));
    pendingMock.mockResolvedValue(empty);
    await fire('todo:updated', todo({ id: 't1', status: 'deployed:env-beta' })); // leaves the set
    await waitFor(() => expect(result.current.previewPending).toEqual(empty));
  });
});
