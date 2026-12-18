// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, act, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import type { Project, DeployRecord } from '@runhq/server-protocol';
import { LinkedDeployView } from './DeployView';
import { installViewportMatchMedia, type ViewportMatchMedia } from '@/test/viewportMatchMedia';

// The open deploy lives in the address (`/deploy?run=<id>`) so it can be
// shared and survives a reload. These drive the real router + the real
// useDeployPanel against a stubbed server bridge.

let viewport: ViewportMatchMedia;
beforeEach(() => { viewport = installViewportMatchMedia(1280); });
afterEach(() => viewport.restore());

vi.mock('../TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => (
    <div data-testid="terminal-viewport" data-terminal-id={terminalId} />
  ),
}));

const project: Project = {
  id: 'proj-1',
  serverId: 's1',
  name: 'Hooli',
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  deployConfig: { environments: [{ id: 'env-prod', name: 'prod', branch: 'main', command: './deploy.sh' }] },
} as unknown as Project;

function record(id: string, over: Partial<DeployRecord> = {}): DeployRecord {
  return {
    id,
    projectId: 'proj-1',
    environmentId: 'env-prod',
    environmentName: 'prod',
    branch: 'main',
    command: './deploy.sh',
    triggeredByUserId: 'u1',
    triggeredByUserName: 'Admin',
    startedAt: 1000,
    finishedAt: 2000,
    outcome: 'success',
    exitCode: 0,
    phase: 'deploying',
    commitSha: 'abc123',
    terminalId: null,
    terminalAgentId: null,
    logTail: 'done',
    updatedTaskIds: [],
    ...over,
  } as DeployRecord;
}

const DEPLOY_PATH = '/server/s1/project/proj-1/deploy';
const running = record('drun_live', { startedAt: 5000, finishedAt: null, outcome: 'running', exitCode: null, terminalId: 'term-1' });
const failed = record('drun_failed', { startedAt: 4000, outcome: 'failure', exitCode: 1 });
const older = record('drun_old', { startedAt: 3000 });

let historyMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  historyMock = vi.fn().mockResolvedValue([running, failed, older]);
  (window as unknown as { server: unknown }).server = {
    deploy: { history: historyMock, trigger: vi.fn(), interrupt: vi.fn(), onUpdate: () => () => {} },
    connection: { onConnected: () => () => {} },
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

let location: { pathname: string; search: string };
let navigate: NavigateFunction;
const Probe = () => {
  const loc = useLocation();
  location = loc;
  navigate = useNavigate();
  return null;
};

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Probe />
      <Routes>
        <Route path="*" element={<LinkedDeployView project={project} isAdmin={false} onOpenTicket={() => {}} />} />
      </Routes>
    </MemoryRouter>,
  );
}

const runParam = () => new URLSearchParams(location.search).get('run');
const isOpen = (id: string) => screen.getByTestId(`deploy-row-${id}`).getAttribute('aria-current') === 'true';

describe('DeployView — the open deploy in the URL', () => {
  it('opens the deploy a link names, over the running one it would default to', async () => {
    renderAt(`${DEPLOY_PATH}?run=drun_failed`);
    await waitFor(() => expect(isOpen('drun_failed')).toBe(true));
    expect(isOpen('drun_live')).toBe(false);
    expect(runParam()).toBe('drun_failed');
  });

  it('puts the default selection in a bare /deploy URL', async () => {
    renderAt(DEPLOY_PATH);
    await waitFor(() => expect(isOpen('drun_live')).toBe(true));
    await waitFor(() => expect(runParam()).toBe('drun_live'));
  });

  it('follows a click, replacing the entry rather than pushing one', async () => {
    renderAt(DEPLOY_PATH);
    await waitFor(() => expect(runParam()).toBe('drun_live'));
    fireEvent.click(screen.getByTestId('deploy-row-drun_old'));
    await waitFor(() => expect(runParam()).toBe('drun_old'));
    expect(location.pathname).toBe(DEPLOY_PATH);
    expect(isOpen('drun_old')).toBe(true);
  });

  it('opens a link followed while the tab is already open', async () => {
    renderAt(DEPLOY_PATH);
    await waitFor(() => expect(runParam()).toBe('drun_live'));
    act(() => { navigate(`${DEPLOY_PATH}?run=drun_old`); });
    await waitFor(() => expect(isOpen('drun_old')).toBe(true));
    expect(runParam()).toBe('drun_old');
  });

  it('corrects a link to a deploy the history does not hold to what is shown', async () => {
    renderAt(`${DEPLOY_PATH}?run=drun_gone`);
    await waitFor(() => expect(isOpen('drun_live')).toBe(true));
    await waitFor(() => expect(runParam()).toBe('drun_live'));
  });

  it("leaves another tool's URL alone", async () => {
    renderAt('/server/s1/project/proj-1/jobs');
    await waitFor(() => expect(isOpen('drun_live')).toBe(true));
    fireEvent.click(screen.getByTestId('deploy-row-drun_old'));
    expect(location.search).toBe('');
  });

  it('opens a link on its detail on a phone', async () => {
    viewport.restore();
    viewport = installViewportMatchMedia(390);
    renderAt(`${DEPLOY_PATH}?run=drun_failed`);
    await waitFor(() => expect(screen.getByTestId('deploy-detail-back')).toBeTruthy());
  });
});
