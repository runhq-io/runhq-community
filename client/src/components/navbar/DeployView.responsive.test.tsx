// @vitest-environment jsdom
/**
 * The Deploy tab at phone width.
 *
 * The view is a master-detail: a fixed 288px history column beside the open
 * deploy's Tests / Deploy / Tickets panes. On a 375px viewport that column
 * left the detail ~87px and it was pushed off the screen entirely — the live
 * output, the test failures and the shipped tickets were unreachable on a
 * phone. Below `lg` the two now take turns owning the width, and these tests
 * pin that: which pane is showing when, that the way back exists, that the
 * live terminal survives the round trip, and that the wide layout is untouched.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import type { Project, DeployRecord } from '@runhq/server-protocol';
import { DeployView } from './DeployView';
import { installViewportMatchMedia, type ViewportMatchMedia } from '@/test/viewportMatchMedia';

// The real terminal needs a PTY bridge; all this suite asks of it is whether it
// is mounted and whether the view told it it is on screen.
vi.mock('../TerminalViewport', () => ({
  TerminalViewport: ({ terminalId, isActive }: { terminalId: string; isActive: boolean }) => (
    <div data-testid="terminal-viewport" data-terminal-id={terminalId} data-active={String(isActive)} />
  ),
}));

vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  useAppStore: { getState: () => ({ setProjectSettingsSection: vi.fn() }) },
  useTabStore: { getState: () => ({ selectTab: vi.fn() }) },
}));

const ENV = { id: 'env-prod', name: 'production', branch: 'master', command: './deploy.sh', onDeploySuccess: 'none' };
const project = (): Project => ({ id: 'proj-1', deployConfig: { environments: [ENV] } } as unknown as Project);

const finished = (over: Partial<DeployRecord> = {}): DeployRecord => ({
  id: 'dep-1', projectId: 'proj-1', environmentId: 'env-prod', environmentName: 'production',
  branch: 'master', command: './deploy.sh', startedAt: 1_000, finishedAt: 2_000,
  outcome: 'success', exitCode: 0, phase: 'deploying', logTail: 'built ok',
  triggeredByUserName: 'Kai',
  ...over,
} as DeployRecord);

const running = (over: Partial<DeployRecord> = {}): DeployRecord =>
  finished({ id: 'dep-live', outcome: 'running', finishedAt: null, exitCode: null, terminalId: 'term-9', ...over });

/** A pane is "showing" when the view hasn't hidden it behind the other one. */
const shows = (testId: string) => screen.getByTestId(testId).style.display !== 'none';

let viewport: ViewportMatchMedia;

function installServer(history: DeployRecord[]) {
  (window as unknown as { server: unknown }).server = {
    deploy: {
      history: vi.fn().mockResolvedValue(history),
      pending: vi.fn().mockResolvedValue(null),
      trigger: vi.fn(),
      interrupt: vi.fn(),
      onUpdate: () => () => {},
    },
    connection: { onConnected: () => () => {} },
  };
}

/** Render and let the history fetch settle, so the rows exist to click. */
async function renderView(history: DeployRecord[], isAdmin = true) {
  installServer(history);
  const utils = render(<DeployView project={project()} isAdmin={isAdmin} onOpenTicket={() => {}} />);
  await act(async () => { await Promise.resolve(); });
  return utils;
}

afterEach(() => {
  cleanup();
  viewport.restore();
  vi.clearAllMocks();
});

describe('DeployView — narrow viewport', () => {
  beforeEach(() => { viewport = installViewportMatchMedia(375); });

  it('opens on the history list, with the detail out of the way', async () => {
    await renderView([finished()]);

    expect(shows('deploy-history-pane')).toBe(true);
    expect(shows('deploy-detail-pane')).toBe(false);
  });

  it('gives the whole width to the opened deploy, and a way back to the list', async () => {
    await renderView([finished()]);

    fireEvent.click(screen.getByTestId('deploy-row-dep-1'));

    expect(shows('deploy-detail-pane')).toBe(true);
    expect(shows('deploy-history-pane')).toBe(false);
    // The detail header names what you opened — the trigger bar above only
    // names the env the NEXT deploy would target.
    expect(screen.getByTestId('deploy-detail-pane').textContent).toContain('production');

    fireEvent.click(screen.getByTestId('deploy-detail-back'));

    expect(shows('deploy-history-pane')).toBe(true);
    expect(shows('deploy-detail-pane')).toBe(false);
  });

  it('opens the pinned Deploy row the same way — onto the launcher, with the way back', async () => {
    await renderView([]);

    await waitFor(() => expect(screen.getByTestId('deploy-row-pending')).toBeTruthy());
    fireEvent.click(screen.getByTestId('deploy-row-pending'));

    expect(shows('deploy-detail-pane')).toBe(true);
    expect(shows('deploy-history-pane')).toBe(false);
    expect(screen.getByTestId('deploy-launcher')).toBeTruthy();
    expect(screen.getByTestId('deploy-trigger')).toBeTruthy();

    fireEvent.click(screen.getByTestId('deploy-detail-back'));
    expect(shows('deploy-history-pane')).toBe(true);
  });

  it('keeps the live terminal mounted across a round trip, and tells it when it is off screen', async () => {
    await renderView([running()]);

    fireEvent.click(screen.getByTestId('deploy-row-dep-live'));
    expect(screen.getByTestId('terminal-viewport').getAttribute('data-active')).toBe('true');

    fireEvent.click(screen.getByTestId('deploy-detail-back'));

    // Still mounted — tearing it down would re-attach and replay the whole
    // server-side buffer — but no longer claiming to be on screen, which is
    // what makes xterm refit when it comes back.
    expect(screen.getByTestId('terminal-viewport').getAttribute('data-terminal-id')).toBe('term-9');
    expect(screen.getByTestId('terminal-viewport').getAttribute('data-active')).toBe('false');
  });

  it('puts both panes back when the viewport widens past the breakpoint', async () => {
    await renderView([finished()]);
    fireEvent.click(screen.getByTestId('deploy-row-dep-1'));
    expect(shows('deploy-history-pane')).toBe(false);

    act(() => viewport.setWidth(1280));

    expect(shows('deploy-history-pane')).toBe(true);
    expect(shows('deploy-detail-pane')).toBe(true);
    expect(screen.queryByTestId('deploy-detail-back')).toBeNull();
  });
});

describe('DeployView — wide viewport', () => {
  beforeEach(() => { viewport = installViewportMatchMedia(1280); });

  it('shows both panes at once, with no back control', async () => {
    await renderView([finished()]);

    expect(shows('deploy-history-pane')).toBe(true);
    expect(shows('deploy-detail-pane')).toBe(true);
    expect(screen.queryByTestId('deploy-detail-back')).toBeNull();
  });

  it('selects a deploy without taking the list away', async () => {
    await renderView([finished(), finished({ id: 'dep-2', outcome: 'failure', exitCode: 1 })]);

    fireEvent.click(screen.getByTestId('deploy-row-dep-2'));

    expect(shows('deploy-history-pane')).toBe(true);
    expect(shows('deploy-detail-pane')).toBe(true);
  });
});

/**
 * The trigger bar at phone width.
 *
 * The bar is one wrapping flex row: [env select] [Deploy] [Stop] [Deploying…]
 * [gear]. The select is its only flexible item — deliberately, so a long
 * "name · branch" shrinks with the row instead of pushing Deploy onto a line of
 * its own — and the app's base `select { min-width: 0 }` rule let it shrink all
 * the way to nothing. A wrapping line only breaks once its items cannot shrink
 * any further, so once a live deploy added the Stop button and the "Deploying…"
 * indicator, flexbox paid for them out of the select instead of wrapping: it
 * collapsed to its bare chevron and the environment about to be deployed became
 * unreadable on a phone exactly while a deploy was running.
 *
 * The rule that fixes it: the one control on this row whose CONTENT is the
 * point keeps a floor, and the shortfall wraps the trailing controls instead.
 * jsdom does no layout, so this pins the two facts that layout rests on — the
 * select is a flexible item of a wrapping row, and its shrink floor is not
 * zero.
 */
describe('DeployView — a running deploy at phone width', () => {
  beforeEach(() => { viewport = installViewportMatchMedia(375); });

  it('keeps Stop and the phase indicator on the run header, which wraps instead of squeezing', async () => {
    await renderView([running()]);
    fireEvent.click(screen.getByTestId('deploy-row-dep-live'));

    const header = screen.getByTestId('deploy-run-header');
    expect(header.className).toMatch(/\bflex-wrap\b/);
    expect(within(header).getByRole('button', { name: /stop/i })).toBeTruthy();
    expect(within(header).getByTestId('deploy-phase-indicator')).toBeTruthy();
  });
});

describe('DeployView — the environment picker', () => {
  beforeEach(() => { viewport = installViewportMatchMedia(375); });

  it('is one dropdown, not every environment laid out at once', async () => {
    await renderView([]);
    await waitFor(() => expect(screen.getByTestId('deploy-row-pending')).toBeTruthy());
    fireEvent.click(screen.getByTestId('deploy-row-pending'));

    const select = screen.getByRole('combobox', { name: 'Deploy environment' }) as HTMLSelectElement;
    expect(select.options.length).toBeGreaterThan(0);
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });
});
