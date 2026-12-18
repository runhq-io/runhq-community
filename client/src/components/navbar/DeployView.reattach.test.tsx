// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, act, cleanup, fireEvent } from '@testing-library/react';
import { within } from '@testing-library/react';
import type { Project, DeployRecord } from '@runhq/server-protocol';
import { DeployView } from './DeployView';
import { installViewportMatchMedia, type ViewportMatchMedia } from '@/test/viewportMatchMedia';

// DeployView mounts `useIsMobile` (its master-detail collapses to one pane at a
// time below `lg`), and jsdom ships no `matchMedia`. The default width keeps
// every test in this file on the wide, two-pane layout; the narrow behaviour
// has its own suite in DeployView.responsive.test.tsx.
let viewport: ViewportMatchMedia;
beforeEach(() => { viewport = installViewportMatchMedia(1280); });
afterEach(() => viewport.restore());

// TerminalViewport mounts a real xterm instance (WebGL, fonts, ResizeObserver)
// that does not initialize in jsdom and is irrelevant here. Stub it to a marker
// that surfaces the terminalId it was asked to attach to, so the test asserts on
// *which* terminal DeployView re-attaches to — the whole point of the fix.
vi.mock('../TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => (
    <div data-testid="terminal-viewport" data-terminal-id={terminalId} />
  ),
}));

const project: Project = {
  id: 'proj-1',
  serverId: 's1',
  name: 'Vandelay',
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  deployConfig: {
    environments: [
      { id: 'env-prod', name: 'prod', branch: 'main', command: './deploy.sh' },
    ],
  },
} as unknown as Project;

function runningRecord(over: Partial<DeployRecord> = {}): DeployRecord {
  return {
    id: 'deploy-1',
    projectId: 'proj-1',
    environmentId: 'env-prod',
    environmentName: 'prod',
    branch: 'main',
    command: './deploy.sh',
    triggeredByUserId: 'u1',
    triggeredByUserName: 'Admin',
    startedAt: 1000,
    finishedAt: null,
    outcome: 'running',
    exitCode: null,
    // A running deploy is, by default here, streaming its DEPLOY phase — so its
    // live terminal renders under the Deploy tab (the default tab for a
    // deploying-phase run). Tests that exercise the test phase override `phase`.
    phase: 'deploying',
    commitSha: 'abc123',
    terminalId: 'term-xyz',
    terminalAgentId: 'deploy-proj-1',
    logTail: null,
    updatedTaskIds: [],
    ...over,
  } as DeployRecord;
}

let historyMock: ReturnType<typeof vi.fn>;
let interruptMock: ReturnType<typeof vi.fn>;
let onUpdateHandlers: Array<(p: { projectId: string; record: DeployRecord }) => void>;

beforeEach(() => {
  onUpdateHandlers = [];
  historyMock = vi.fn().mockResolvedValue([]);
  interruptMock = vi.fn().mockImplementation(async (_pid: string, id: string) => runningRecord({ id }));
  (window as unknown as { server: unknown }).server = {
    deploy: {
      history: historyMock,
      trigger: vi.fn(),
      interrupt: interruptMock,
      onUpdate: (cb: (p: { projectId: string; record: DeployRecord }) => void) => {
        onUpdateHandlers.push(cb);
        return () => {
          onUpdateHandlers = onUpdateHandlers.filter((h) => h !== cb);
        };
      },
    },
    connection: { onConnected: () => () => {} },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function emitUpdate(record: DeployRecord) {
  act(() => {
    onUpdateHandlers.forEach((h) => h({ projectId: 'proj-1', record }));
  });
}

describe('DeployView — re-attach to a background deploy session', () => {
  it('restores the live terminal from a still-running deploy in history on mount', async () => {
    // Simulates reopening the window while a deploy started earlier is still
    // running server-side: history returns the running record with its terminalId.
    historyMock.mockResolvedValue([runningRecord()]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    const viewport = await screen.findByTestId('terminal-viewport');
    expect(viewport.getAttribute('data-terminal-id')).toBe('term-xyz');
    expect(screen.queryByText(/Live deploy output appears here/i)).toBeNull();
  });

  it('shows the captured log (not a live terminal) for a finished deploy', async () => {
    historyMock.mockResolvedValue([
      runningRecord({ id: 'old', outcome: 'success', terminalId: null, finishedAt: 2000, logTail: 'done' }),
    ]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    // Selecting the finished deploy replays its captured logTail rather than
    // mounting a live terminal. (The "Next deploy" preview is the default view.)
    fireEvent.click(await screen.findByTestId('deploy-row-old'));
    expect(await screen.findByText('done')).toBeTruthy();
    expect(screen.queryByTestId('terminal-viewport')).toBeNull();
  });

  it('drops the live terminal when the watched deploy finishes', async () => {
    historyMock.mockResolvedValue([runningRecord()]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await screen.findByTestId('terminal-viewport');

    // Same deploy transitions to success — session is torn down server-side.
    emitUpdate(runningRecord({ outcome: 'success', exitCode: 0, terminalId: null, finishedAt: 2000, logTail: 'ok' }));

    await waitFor(() => {
      expect(screen.queryByTestId('terminal-viewport')).toBeNull();
    });
    // The now-finished deploy's Log tab shows its captured output.
    expect(screen.getByText('ok')).toBeTruthy();
  });

  it('shows each running deploy its OWN terminal, not the last-attached one', async () => {
    // Two concurrent running deploys (a stuck old one + a new one).
    historyMock.mockResolvedValue([
      runningRecord({ id: 'new', terminalId: 'term-new', startedAt: 2000 }),
      runningRecord({ id: 'stuck', terminalId: 'term-stuck', startedAt: 1000 }),
    ]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    // Selecting the stuck deploy must show term-stuck, never term-new.
    fireEvent.click(await screen.findByTestId('deploy-row-stuck'));
    const viewport = await screen.findByTestId('terminal-viewport');
    expect(viewport.getAttribute('data-terminal-id')).toBe('term-stuck');
  });

  it('renders the live terminal for a running record with an undefined phase (F3, legacy record)', async () => {
    // A legacy running record may have no `phase` at all (pre-dates the
    // test/deploy phase split). It must still show its live deploy terminal
    // rather than falling through to the "Waiting for tests to pass…" branch,
    // which is reached only when phase === 'testing'.
    historyMock.mockResolvedValue([
      runningRecord({ id: 'legacy', phase: undefined, terminalId: 'term-legacy' }),
    ]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    const viewport = await screen.findByTestId('terminal-viewport');
    expect(viewport.getAttribute('data-terminal-id')).toBe('term-legacy');
    expect(screen.queryByText(/Waiting for tests to pass/i)).toBeNull();
  });

  it('adopts a deploy started from another window via a live running update', async () => {
    // Mounts with no running deploy, then a running update arrives (e.g. a deploy
    // triggered in a different browser/viewer for the same project).
    historyMock.mockResolvedValue([]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    // With nothing running, the "Next deploy" preview row is the default view.
    await screen.findByTestId('deploy-row-pending');

    emitUpdate(runningRecord({ terminalId: 'term-live' }));

    const viewport = await screen.findByTestId('terminal-viewport');
    expect(viewport.getAttribute('data-terminal-id')).toBe('term-live');
  });

  it('refetches deploy history when the socket reconnects', async () => {
    const onConnectedHandlers: Array<() => void> = [];
    (window as any).server.connection = {
      onConnected: (cb: () => void) => { onConnectedHandlers.push(cb); return () => {}; },
    };
    historyMock.mockResolvedValue([]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await screen.findByTestId('deploy-row-pending');
    expect(historyMock).toHaveBeenCalledTimes(1);

    // A running deploy finished while we were disconnected; on reconnect we refetch.
    historyMock.mockResolvedValue([
      runningRecord({ id: 'd1', outcome: 'success', terminalId: null, finishedAt: 2000, logTail: 'done' }),
    ]);
    act(() => { onConnectedHandlers.forEach((h) => h()); });

    await waitFor(() => expect(historyMock).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByTestId('deploy-row-d1'));
    expect(await screen.findByText('done')).toBeTruthy();
  });

  it('drops a reconnect refetch that resolves after a project switch (no stale clobber)', async () => {
    // DeployView is NOT remounted on project switch, so a reconnect fetch for the
    // old project can still be in flight when the operator switches projects. Its
    // late resolution must be dropped by the cancellation guard, not applied over
    // the new project's state.
    const onConnectedHandlers: Array<() => void> = [];
    (window as any).server.connection = {
      onConnected: (cb: () => void) => { onConnectedHandlers.push(cb); return () => {}; },
    };

    let resolveStaleA: (recs: DeployRecord[]) => void = () => {};
    const staleAFetch = new Promise<DeployRecord[]>((res) => { resolveStaleA = res; });
    let projA1Calls = 0;
    historyMock.mockImplementation(async (pid: string) => {
      if (pid === 'proj-1') {
        projA1Calls += 1;
        // Mount → empty; the subsequent reconnect fetch is deferred so we can
        // resolve it *after* the project has switched away.
        return projA1Calls === 1 ? [] : staleAFetch;
      }
      // Project B's own history load.
      return [runningRecord({ id: 'd-b', outcome: 'success', terminalId: null, finishedAt: 2000, logTail: 'b-built' })];
    });

    const projectB = { ...project, id: 'proj-2' } as Project;

    const { rerender } = render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await screen.findByTestId('deploy-row-pending');

    // Reconnect fires for project A; its history fetch is now in flight (deferred).
    act(() => { onConnectedHandlers.forEach((h) => h()); });

    // Operator switches to project B before A's reconnect fetch resolves.
    rerender(<DeployView project={projectB} isAdmin onOpenTicket={() => {}} />);
    await screen.findByTestId('deploy-row-d-b');

    // A's orphaned reconnect fetch finally resolves with a (now stale) running deploy.
    await act(async () => {
      resolveStaleA([runningRecord({ id: 'd-stale-a', terminalId: 'term-A-stale', outcome: 'running' })]);
      await staleAFetch;
    });

    // The guard must drop the stale project-A result: no stale row, no stale live
    // terminal, and project B's state is intact.
    expect(screen.queryByTestId('deploy-row-d-stale-a')).toBeNull();
    expect(screen.queryByTestId('terminal-viewport')).toBeNull();
    expect(screen.getByTestId('deploy-row-d-b')).toBeTruthy();
  });
});

describe('DeployView — halt a running deploy', () => {
  it('shows a Stop button only while a deploy is running and calls interrupt', async () => {
    historyMock.mockResolvedValue([runningRecord()]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    const stop = await screen.findByRole('button', { name: /stop/i });
    fireEvent.click(stop);

    await waitFor(() => expect(interruptMock).toHaveBeenCalledWith('proj-1', 'deploy-1'));
    // Optimistic affordance: the button reflects the in-flight halt.
    expect(await screen.findByRole('button', { name: /stopping/i })).toBeTruthy();
  });

  it('hides the Stop button when no deploy is running', async () => {
    historyMock.mockResolvedValue([
      runningRecord({ id: 'old', outcome: 'success', terminalId: null, finishedAt: 2000, logTail: 'done' }),
    ]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    await screen.findByTestId('deploy-row-pending');
    expect(screen.queryByRole('button', { name: /stop/i })).toBeNull();
  });

  it('removes the Stop button once the halted deploy finalizes as cancelled', async () => {
    historyMock.mockResolvedValue([runningRecord()]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await screen.findByRole('button', { name: /stop/i });

    emitUpdate(runningRecord({ outcome: 'cancelled', exitCode: 130, terminalId: null, finishedAt: 2000, logTail: 'aborted' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: /stop/i })).toBeNull());
    // The open run's header now says how it ended, where Stop was.
    expect(within(screen.getByTestId('deploy-run-header')).getByText(/Cancelled/i)).toBeTruthy();
  });

  it('does not render the Stop button for a non-admin viewer', async () => {
    historyMock.mockResolvedValue([runningRecord()]);
    render(<DeployView project={project} isAdmin={false} onOpenTicket={() => {}} />);

    // The button renders but is disabled for non-admins.
    const stop = await screen.findByRole('button', { name: /stop/i });
    expect((stop as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('DeployView — vertical deploy tabs + Log/Tickets detail', () => {
  const recent = runningRecord({
    id: 'd-recent',
    outcome: 'success',
    branch: 'main',
    terminalId: null,
    startedAt: 3000,
    finishedAt: 3500,
    logTail: 'built recent',
    updatedTasks: [
      { canonicalTaskId: 'c1', todoId: 't1', title: 'Fix login bug' },
      { canonicalTaskId: 'c2', todoId: 't2', title: 'Add dark mode' },
    ],
  });
  const older = runningRecord({
    id: 'd-older',
    outcome: 'success',
    branch: 'release',
    terminalId: null,
    startedAt: 1000,
    finishedAt: 1500,
    logTail: 'built older',
  });

  it('lands on the "Next deploy" preview by default; selecting a deploy shows its Log', async () => {
    historyMock.mockResolvedValue([recent, older]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    // Default view is the staged-ticket preview, not a past deploy's log.
    await screen.findByTestId('deploy-row-pending');
    expect(screen.queryByText('built recent')).toBeNull();

    fireEvent.click(screen.getByTestId('deploy-row-d-recent'));
    expect(await screen.findByText('built recent')).toBeTruthy();
    expect(screen.queryByText('built older')).toBeNull();
  });

  it('shows shipped tickets when the Tickets horizontal tab is selected', async () => {
    historyMock.mockResolvedValue([recent, older]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    // Select the recent deploy, then open its Tickets pane.
    fireEvent.click(await screen.findByTestId('deploy-row-d-recent'));
    await screen.findByText('built recent');
    fireEvent.click(screen.getByRole('button', { name: /^tickets/i }));

    expect(await screen.findByText('Fix login bug')).toBeTruthy();
    expect(screen.getByText('Add dark mode')).toBeTruthy();
  });

  it('switches the detail pane when another deploy tab is selected', async () => {
    historyMock.mockResolvedValue([recent, older]);
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    fireEvent.click(await screen.findByTestId('deploy-row-d-recent'));
    expect(await screen.findByText('built recent')).toBeTruthy();

    fireEvent.click(screen.getByTestId('deploy-row-d-older'));
    expect(await screen.findByText('built older')).toBeTruthy();
    expect(screen.queryByText('built recent')).toBeNull();
  });
});
