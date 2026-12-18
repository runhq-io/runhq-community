// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import type { Project, DeployPendingPreview } from '@runhq/server-protocol';
import { DeployView } from './DeployView';
import { installViewportMatchMedia, type ViewportMatchMedia } from '@/test/viewportMatchMedia';

// DeployView mounts `useIsMobile` (its master-detail collapses to one pane at a
// time below `lg`), and jsdom ships no `matchMedia`. The default width keeps
// every test in this file on the wide, two-pane layout; the narrow behaviour
// has its own suite in DeployView.responsive.test.tsx.
let viewport: ViewportMatchMedia;
beforeEach(() => { viewport = installViewportMatchMedia(1280); });
afterEach(() => viewport.restore());

// TerminalViewport pulls in xterm/WebGL which does not initialize in jsdom and is
// irrelevant to the staged-ticket preview. Stub it out.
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
      { id: 'env-stg', name: 'staging', branch: 'develop', command: './stg.sh' },
    ],
  },
} as unknown as Project;

const prodPreview: DeployPendingPreview = {
  environmentId: 'env-prod',
  environmentName: 'prod',
  branch: 'main',
  commitSha: 'abc123',
  tickets: [
    { canonicalTaskId: 'c1', todoId: 't1', title: 'Fix login redirect' },
    { canonicalTaskId: 'c2', todoId: 't2', title: 'Add CSV export' },
  ],
};
const stgPreview: DeployPendingPreview = {
  environmentId: 'env-stg',
  environmentName: 'staging',
  branch: 'develop',
  commitSha: 'def456',
  tickets: [{ canonicalTaskId: 'c9', todoId: 't9', title: 'Staging only ticket' }],
};

let pendingMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  pendingMock = vi.fn().mockImplementation(async (_pid: string, envId: string) =>
    envId === 'env-stg' ? stgPreview : prodPreview,
  );
  (window as unknown as { server: unknown }).server = {
    deploy: {
      history: vi.fn().mockResolvedValue([]),
      trigger: vi.fn(),
      interrupt: vi.fn(),
      pending: pendingMock,
      onUpdate: () => () => {},
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DeployView — Next deploy staged-tickets preview', () => {
  it('selects the pinned "Next deploy" row by default and lists the staged tickets', async () => {
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    // Sidebar teaser reflects the staged count for the selected env.
    expect(await screen.findByText(/2 tickets staged/i)).toBeTruthy();
    // The row is selected by default and opens on its Tickets pane.
    expect(await screen.findByText('Fix login redirect')).toBeTruthy();
    expect(screen.getByText('Add CSV export')).toBeTruthy();
    expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-prod');
  });

  it('opens the pinned Deploy row on the launcher (not a log): env, steps, staged tickets, Deploy', async () => {
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await screen.findByText('Fix login redirect');

    expect(screen.getByTestId('deploy-launcher')).toBeTruthy();
    expect((screen.getByRole('combobox', { name: 'Deploy environment' }) as HTMLSelectElement).value).toBe('env-prod');
    expect(screen.getByRole('button', { name: /^deploy to prod$/i })).toBeTruthy();
    expect(screen.queryByTestId('terminal-viewport')).toBeNull();
  });

  it('refetches the preview when the target environment changes', async () => {
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await screen.findByText('Fix login redirect');

    fireEvent.change(screen.getByTestId('deploy-env-select'), { target: { value: 'env-stg' } });

    expect(await screen.findByText('Staging only ticket')).toBeTruthy();
    expect(await screen.findByText(/1 ticket staged/i)).toBeTruthy();
    expect(screen.queryByText('Fix login redirect')).toBeNull();
    expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-stg');
  });

  it('does not show the pending row (or fetch it) for a non-admin viewer', async () => {
    render(<DeployView project={project} isAdmin={false} onOpenTicket={() => {}} />);

    await waitFor(() => expect(screen.queryByTestId('deploy-row-pending')).toBeNull());
    expect(pendingMock).not.toHaveBeenCalled();
  });

  it('applies only the latest env-switch fetch when the stale (first) response resolves last (F4)', async () => {
    // Two deferred `pending()` calls: the first (prod, from mount) resolves
    // AFTER the second (staging, from the env switch) — simulating a slow prod
    // request outraced by a faster staging one.
    let resolveProd: (v: DeployPendingPreview) => void = () => {};
    let resolveStg: (v: DeployPendingPreview) => void = () => {};
    const deferredProd = new Promise<DeployPendingPreview>((res) => { resolveProd = res; });
    const deferredStg = new Promise<DeployPendingPreview>((res) => { resolveStg = res; });
    pendingMock.mockImplementation(async (_pid: string, envId: string) =>
      envId === 'env-stg' ? deferredStg : deferredProd,
    );

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await waitFor(() => expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-prod'));

    fireEvent.change(screen.getByTestId('deploy-env-select'), { target: { value: 'env-stg' } });
    await waitFor(() => expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-stg'));

    // The SECOND (staging) request resolves first...
    await act(async () => { resolveStg(stgPreview); await deferredStg; });
    // ...then the STALE (first, prod) request finally resolves.
    await act(async () => { resolveProd(prodPreview); await deferredProd; });

    // The latest env (staging) must win — the stale prod response must not
    // overwrite it just because it resolved later.
    expect(await screen.findByText('Staging only ticket')).toBeTruthy();
    expect(screen.queryByText('Fix login redirect')).toBeNull();
  });

  it('does not show the old env\'s tickets when its in-flight pending() resolves right after an env switch (F4)', async () => {
    // Regression guard for the same-tick env-switch window: env-prod's staged
    // request is still in flight when the operator switches to env-staging, then
    // prod's request resolves. Staging is left unresolved so a wrongly-applied
    // prod value would persist and be observable. The "latest env wins"
    // invariant is enforced by TWO layers — the request-sequence guard AND the
    // synchronous `pendingReqRef` bump in the environment dropdown's onChange; the onChange
    // bump specifically closes the production window where a discrete event
    // commits but its passive `refreshPending` effect (which also bumps the
    // sequence) hasn't run yet. (In this test harness React flushes that passive
    // effect synchronously with the discrete change event, so the two layers are
    // not individually isolable here — see the report for why the onChange bump
    // is a production-timing hardening rather than a separately RED-provable one.)
    let resolveProd: (v: DeployPendingPreview) => void = () => {};
    const deferredProd = new Promise<DeployPendingPreview>((res) => { resolveProd = res; });
    const neverStg = new Promise<DeployPendingPreview>(() => {});
    pendingMock.mockImplementation(async (_pid: string, envId: string) =>
      envId === 'env-stg' ? neverStg : deferredProd,
    );

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await waitFor(() => expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-prod'));

    fireEvent.change(screen.getByTestId('deploy-env-select'), { target: { value: 'env-stg' } });
    await waitFor(() => expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-stg'));

    // The old env's (prod) in-flight request now resolves — must be dropped.
    await act(async () => { resolveProd(prodPreview); await deferredProd; });

    expect(screen.queryByText('Fix login redirect')).toBeNull();
    expect(screen.queryByText('Add CSV export')).toBeNull();
  });

  it('does not apply a stale in-flight pending() after the selected env is REMOVED from config (F4)', async () => {
    // The programmatic valid-env effect switches away when the current env
    // disappears from config (e.g. an admin deletes it elsewhere). Its
    // `setSelectedEnvId` must also invalidate any in-flight old-env request.
    let resolveProd: (v: DeployPendingPreview) => void = () => {};
    const deferredProd = new Promise<DeployPendingPreview>((res) => { resolveProd = res; });
    const neverStg = new Promise<DeployPendingPreview>(() => {});
    pendingMock.mockImplementation(async (_pid: string, envId: string) =>
      envId === 'env-stg' ? neverStg : deferredProd,
    );

    const { rerender } = render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await waitFor(() => expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-prod'));

    // env-prod is removed from config → the valid-env effect switches to env-stg.
    const projectNoProd = {
      ...project,
      deployConfig: { environments: [{ id: 'env-stg', name: 'staging', branch: 'develop', command: './stg.sh' }] },
    } as unknown as Project;
    rerender(<DeployView project={projectNoProd} isAdmin onOpenTicket={() => {}} />);
    await waitFor(() => expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-stg'));

    // The now-orphaned prod request resolves — must not be applied under staging.
    await act(async () => { resolveProd(prodPreview); await deferredProd; });

    expect(screen.queryByText('Fix login redirect')).toBeNull();
    expect(screen.queryByText('Add CSV export')).toBeNull();
  });

  it('ignores a pending preview whose environmentId does not match the selected env (F4 render guard)', async () => {
    // A response carrying a different environmentId than the selected env (e.g.
    // the env changed out from under an in-flight request) must never render its
    // tickets or inflate the staged count — the render-time guard drops it
    // regardless of request-sequence timing.
    pendingMock.mockResolvedValue({ ...prodPreview, environmentId: 'env-removed' });
    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    await screen.findByTestId('deploy-row-pending');
    await waitFor(() => expect(pendingMock).toHaveBeenCalledWith('proj-1', 'env-prod'));

    expect(await screen.findByText(/0 tickets staged/i)).toBeTruthy();
    expect(screen.queryByText('Fix login redirect')).toBeNull();
    expect(screen.queryByText('Add CSV export')).toBeNull();
  });
});
