// @vitest-environment jsdom
/**
 * The Storage section over a fake workspace bridge: a survey renders with its
 * verdicts, the headline action removes exactly the safe worktrees in safe
 * mode, a metrics push re-derives a row's verdict, and a first visit with no
 * survey asks for one.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { StorageSurvey, StorageWorktree, WorktreeMetricsUpdatedPayload } from '@runhq/server-protocol';
import { ServerStorageSection } from './ServerStorageSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, def?: string) => def ?? _k }),
}));

function worktree(over: Partial<StorageWorktree>): StorageWorktree {
  return {
    projectId: 'p1',
    projectName: 'Alpha',
    branch: 'ticket-aaaa1111',
    worktreePath: '/wt/ticket-aaaa1111',
    headCommit: 'a',
    task: { id: 't1', title: 'Fix the login page', channelId: 'c1' },
    sizeBytes: 120 * 1024 * 1024,
    sizePending: false,
    mergedIntoBase: true,
    aheadOfBase: 2,
    divergencePending: false,
    dirtyFiles: 0,
    inUseByJobId: null,
    createdAt: Date.now() - 3 * 24 * 3600 * 1000,
    updatedAt: null,
    verdict: 'safe',
    ...over,
  };
}

function survey(over: Partial<StorageSurvey> = {}): StorageSurvey {
  return {
    surveyedAt: Date.now() - 60_000,
    durationMs: 1200,
    volume: { path: '/app/data', totalBytes: 100 * 1024 ** 3, usedBytes: 61 * 1024 ** 3, freeBytes: 39 * 1024 ** 3 },
    worktrees: [
      worktree({}),
      worktree({ branch: 'ticket-bbbb2222', worktreePath: '/wt/ticket-bbbb2222', task: null, dirtyFiles: 3, verdict: 'uncommitted', sizeBytes: 50 * 1024 * 1024 }),
      worktree({ branch: 'ticket-cccc3333', worktreePath: '/wt/ticket-cccc3333', projectId: 'p2', projectName: 'Beta', task: { id: 't3', title: 'Add billing', channelId: 'c3' }, mergedIntoBase: false, aheadOfBase: 4, verdict: 'unmerged', sizeBytes: null, sizePending: true }),
      worktree({ branch: 'ticket-dddd4444', worktreePath: '/wt/ticket-dddd4444', task: { id: 't4', title: 'Rename the tabs', channelId: 'c4' }, inUseByJobId: 'job-9', verdict: 'in_use' }),
    ],
    orphans: [{ path: '/wt/ticket-orphan99', name: 'ticket-orphan99', sizeBytes: 30 * 1024 * 1024 }],
    caches: [
      { id: 'npm', label: 'npm cache', description: 'Downloaded packages.', path: '/root/.npm/_cacache', present: true, sizeBytes: 4 * 1024 ** 3, cleanable: true, reclaimableBytes: 4 * 1024 ** 3 },
      { id: 'tmp', label: 'Temporary files', description: 'Scratch.', path: '/app/data/tmp', present: true, sizeBytes: 1024, cleanable: false, reclaimableBytes: 0 },
    ],
    docker: {
      images: { total: 7, active: 2, sizeBytes: 4_572_000_000, reclaimableBytes: 2_213_000_000 },
      containers: { total: 2, active: 1, sizeBytes: 334_900_000, reclaimableBytes: 63 },
      volumes: { total: 8, active: 1, sizeBytes: 1_201_000_000, reclaimableBytes: 1_130_000_000 },
      buildCache: { total: 0, active: 0, sizeBytes: 0, reclaimableBytes: 0 },
    },
    warnings: [],
    ...over,
  };
}

interface Bridge {
  storage: {
    get: ReturnType<typeof vi.fn>;
    survey: ReturnType<typeof vi.fn>;
    removeWorktrees: ReturnType<typeof vi.fn>;
    removeOrphans: ReturnType<typeof vi.fn>;
    cleanCache: ReturnType<typeof vi.fn>;
    pruneDocker: ReturnType<typeof vi.fn>;
    onChanged: ReturnType<typeof vi.fn>;
  };
  github: { onWorktreeMetricsUpdated: ReturnType<typeof vi.fn> };
  connection: { onConnected: ReturnType<typeof vi.fn> };
}

let bridge: Bridge;
let metricsListener: ((push: WorktreeMetricsUpdatedPayload) => void) | null;
let changedListener: (() => void) | null;

function installBridge(initial: StorageSurvey | null, surveying = false) {
  let held = initial;
  metricsListener = null;
  changedListener = null;
  bridge = {
    storage: {
      get: vi.fn(async () => ({ survey: held, surveying })),
      survey: vi.fn(async () => undefined),
      removeWorktrees: vi.fn(async (req: { worktrees: Array<{ projectId: string; worktreePath: string }> }) => {
        // The server prunes what it removed from the held survey.
        const volume = { path: '/app/data', totalBytes: 100 * 1024 ** 3, usedBytes: 40 * 1024 ** 3, freeBytes: 60 * 1024 ** 3 };
        if (held) held = { ...held, volume, worktrees: held.worktrees.filter((w) => !req.worktrees.some((r) => r.projectId === w.projectId && r.worktreePath === w.worktreePath)) };
        return { deleted: req.worktrees, failed: [], volume };
      }),
      removeOrphans: vi.fn(async (paths: string[]) => ({ deleted: paths, failed: [], volume: null })),
      cleanCache: vi.fn(async () => ({ freedBytes: 4 * 1024 ** 3, volume: null })),
      pruneDocker: vi.fn(async () => ({ freedBytes: 2_213_000_000, volume: null })),
      onChanged: vi.fn((cb: () => void) => { changedListener = cb; return () => { changedListener = null; }; }),
    },
    github: { onWorktreeMetricsUpdated: vi.fn((cb: (p: WorktreeMetricsUpdatedPayload) => void) => { metricsListener = cb; return () => { metricsListener = null; }; }) },
    connection: { onConnected: vi.fn(() => () => {}) },
  };
  (window as unknown as { server: unknown }).server = bridge;
}

beforeEach(() => { installBridge(survey()); });

describe('ServerStorageSection', () => {
  it('renders the volume, every worktree with its verdict, leftovers, caches and Docker', async () => {
    render(<ServerStorageSection />);
    // How full the disk is lives in StorageDiskCard; this section says what can be freed.
    expect((await screen.findByTestId('storage-cleanup')).textContent).toMatch(/can be freed/);
    expect(screen.getByText('Fix the login page')).toBeTruthy();
    // A worktree with no task is titled by its branch, and the mono line repeats it.
    expect(screen.getAllByText('ticket-bbbb2222')).toHaveLength(2);
    expect(screen.getByRole('tab', { name: 'Safe to remove (1)' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Uncommitted changes (1)' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Unmerged (1)' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'In use (1)' })).toBeTruthy();
    expect(screen.getByText('measuring…')).toBeTruthy();
    expect(screen.getByText('ticket-orphan99')).toBeTruthy();
    expect(screen.getByText('npm cache')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Prune unused/ })).toBeTruthy();
    // No survey was requested: one was already held.
    expect(bridge.storage.survey).not.toHaveBeenCalled();
  });

  it('never surveys on its own: a first visit with nothing held waits for the button, then re-reads when it lands', async () => {
    installBridge(null);
    render(<ServerStorageSection />);
    const scan = await screen.findByRole('button', { name: 'Find what to clean up' });
    // Opening the page must not start a minute-long scan nobody asked for.
    expect(bridge.storage.survey).not.toHaveBeenCalled();
    fireEvent.click(scan);
    await waitFor(() => expect(bridge.storage.survey).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: /Scanning/ })).toBeTruthy();
    // The push arrives; the page re-reads.
    bridge.storage.get.mockResolvedValue({ survey: survey(), surveying: false });
    act(() => { changedListener?.(); });
    expect(await screen.findByText('Fix the login page')).toBeTruthy();
  });

  it('removes exactly the safe worktrees, in safe mode, after a confirmation', async () => {
    render(<ServerStorageSection />);
    const button = await screen.findByRole('button', { name: /Remove 1 safe worktree \(120 MB\)/ });
    fireEvent.click(button);
    expect(screen.getByText(/Remove 1 worktree whose branches landed/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bridge.storage.removeWorktrees).toHaveBeenCalledTimes(1));
    expect(bridge.storage.removeWorktrees).toHaveBeenCalledWith({
      worktrees: [{ projectId: 'p1', worktreePath: '/wt/ticket-aaaa1111' }],
      mode: 'safe',
    });
    expect(await screen.findByText(/Removed 1 worktree, freeing about 120 MB\./)).toBeTruthy();
    // The re-read reflects the server's pruned survey.
    await waitFor(() => expect(screen.queryByText('Fix the login page')).toBeNull());
  });

  it('removes a detached-HEAD tree — named by its commit, addressed by its path — and says so beside the button', async () => {
    installBridge(survey({
      worktrees: [worktree({ branch: null, worktreePath: '/wt/scratch', headCommit: 'e4740636832bd4b2', task: null })],
    }));
    render(<ServerStorageSection />);
    expect(await screen.findByText('detached at e474063')).toBeTruthy();
    expect(screen.getByText('/wt/scratch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Remove 1 safe worktree/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bridge.storage.removeWorktrees).toHaveBeenCalledWith({
      worktrees: [{ projectId: 'p1', worktreePath: '/wt/scratch' }],
      mode: 'safe',
    }));
    const said = await screen.findByText(/Removed 1 worktree, freeing about 120 MB\./);
    // The outcome sits under the card's header, ahead of the (possibly long) table.
    const table = screen.getByRole('table');
    expect(said.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('names what the server refused, with its reason', async () => {
    bridge.storage.removeWorktrees.mockResolvedValue({
      deleted: [],
      failed: [{ projectId: 'p1', worktreePath: '/wt/ticket-aaaa1111', error: 'The worktree has uncommitted changes' }],
      volume: null,
    });
    render(<ServerStorageSection />);
    fireEvent.click(await screen.findByRole('button', { name: /Remove 1 safe worktree/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText(/Nothing was removed\. 1 left alone:/)).toBeTruthy();
    expect(screen.getByText(/Fix the login page \(ticket-aaaa1111\): The worktree has uncommitted changes/)).toBeTruthy();
  });

  it('a selection that is not all safe confirms inline and forces', async () => {
    render(<ServerStorageSection />);
    await screen.findByText('Fix the login page');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select ticket-bbbb2222' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select ticket-aaaa1111' }));
    expect(screen.getByText(/includes worktrees that are not safe/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Remove selected/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/Remove 2 worktrees and their local branches\? Unpushed commits are lost\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bridge.storage.removeWorktrees).toHaveBeenCalledTimes(1));
    expect(bridge.storage.removeWorktrees.mock.calls[0][0].mode).toBe('force');
    expect(bridge.storage.removeWorktrees.mock.calls[0][0].worktrees).toHaveLength(2);
  });

  it('a selection of only safe rows removes on one click, on the safe path', async () => {
    render(<ServerStorageSection />);
    await screen.findByText('Fix the login page');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select ticket-aaaa1111' }));
    fireEvent.click(screen.getByRole('button', { name: /Remove selected/ }));
    await waitFor(() => expect(bridge.storage.removeWorktrees).toHaveBeenCalledTimes(1));
    expect(bridge.storage.removeWorktrees.mock.calls[0][0].mode).toBe('safe');
  });

  it('removal runs in the background: rows say Removing… and the page stays usable', async () => {
    let finish: (v: unknown) => void = () => {};
    bridge.storage.removeWorktrees.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<ServerStorageSection />);
    await screen.findByText('Fix the login page');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select ticket-aaaa1111' }));
    fireEvent.click(screen.getByRole('button', { name: /Remove selected/ }));
    expect(await screen.findByText('Removing…')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect((screen.getByRole('checkbox', { name: 'Select ticket-aaaa1111' }) as HTMLInputElement).disabled).toBe(true);
    // Other rows and other cards still work while it runs.
    const other = screen.getByRole('checkbox', { name: 'Select ticket-bbbb2222' }) as HTMLInputElement;
    expect(other.disabled).toBe(false);
    fireEvent.click(other);
    expect(other.checked).toBe(true);
    fireEvent.click(screen.getAllByRole('button', { name: /^Clean$/ })[0]);
    await waitFor(() => expect(bridge.storage.cleanCache).toHaveBeenCalledWith('npm'));
    await act(async () => {
      finish({ deleted: [{ projectId: 'p1', worktreePath: '/wt/ticket-aaaa1111' }], failed: [], volume: null });
    });
    await waitFor(() => expect(screen.queryByText('Removing…')).toBeNull());
  });

  it('re-derives a row’s verdict when its metrics land', async () => {
    installBridge(survey({
      worktrees: [worktree({ mergedIntoBase: null, aheadOfBase: null, divergencePending: true, verdict: 'unknown', sizeBytes: null, sizePending: true })],
    }));
    render(<ServerStorageSection />);
    expect(await screen.findByRole('tab', { name: 'Unknown (1)' })).toBeTruthy();
    act(() => {
      metricsListener?.({
        projectId: 'p1', worktreePath: '/wt/ticket-aaaa1111',
        sizeBytes: 2048, sizePending: false, mergedIntoBase: true, aheadOfBase: 1, divergencePending: false,
      });
    });
    expect(screen.getByRole('tab', { name: 'Safe to remove (1)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Remove 1 safe worktree \(2.0 KB\)/ })).toBeTruthy();
  });

  it('cleans a cache with one click and refuses to offer the temp dir', async () => {
    render(<ServerStorageSection />);
    await screen.findByText('npm cache');
    const buttons = screen.getAllByRole('button', { name: /^Clean$/ });
    expect(buttons).toHaveLength(2);
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(bridge.storage.cleanCache).toHaveBeenCalledWith('npm'));
    expect(await screen.findByText('npm cache: freed 4.0 GB.')).toBeTruthy();
  });

  it('deletes leftover folders and prunes Docker after their confirmations', async () => {
    render(<ServerStorageSection />);
    fireEvent.click(await screen.findByRole('button', { name: /Delete all \(30 MB\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bridge.storage.removeOrphans).toHaveBeenCalledWith(['/wt/ticket-orphan99']));
    fireEvent.click(screen.getByRole('button', { name: /Prune unused \(up to 2.1 GB\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bridge.storage.pruneDocker).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Docker reclaimed 2.1 GB.')).toBeTruthy();
  });

  it('says so when the server does not report storage', async () => {
    (window as unknown as { server: unknown }).server = { github: bridge.github, connection: bridge.connection };
    render(<ServerStorageSection />);
    expect(await screen.findByText(/does not report storage yet/)).toBeTruthy();
  });
});
