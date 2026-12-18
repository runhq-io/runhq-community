/**
 * PreviewSlotService × previewNotifier — which slot transitions reach people.
 *
 * The notifier is a pure sink here; recipient filtering (self-suppression,
 * watch lookup) is PreviewNotificationService's job and is tested there.
 */
import { describe, it, expect, vi } from 'vitest';
import { PreviewSlotService, PR_PREVIEW_IDLE_MS, type PreviewSlotServiceDeps } from './PreviewSlotService.js';

const SERVER_ID = 'srv_1';
const JOB_A = {
  id: 'job_a', projectId: 'proj_1', channelId: 'chan_a',
  gitBranch: 'ticket-aaa', gitWorktreePath: '/home/sessions/job_a',
};
const JOB_B = {
  id: 'job_b', projectId: 'proj_1', channelId: 'chan_b',
  gitBranch: 'ticket-bbb', gitWorktreePath: '/home/sessions/job_b',
};
const PROJECT = {
  id: 'proj_1',
  startingFolder: '/app/data/home/myproj',
  previewCopyPaths: [] as string[],
  prPreviewStartCommand: 'pnpm dev' as string | null,
};

function makeNotifier() {
  return {
    previewStarted: vi.fn(),
    previewTaken: vi.fn(),
    slotFreed: vi.fn(),
    watchCount: vi.fn(() => 0),
    watchList: vi.fn(() => []),
  };
}

function makeDeps(overrides: Partial<PreviewSlotServiceDeps> = {}): PreviewSlotServiceDeps & {
  notifier: ReturnType<typeof makeNotifier>;
} {
  const notifier = makeNotifier();
  let nextSession = 1;
  return {
    serverId: SERVER_ID,
    jobService: {
      getByGitBranch: vi.fn((_s: string, b: string) =>
        b === JOB_A.gitBranch ? { ...JOB_A } : b === JOB_B.gitBranch ? { ...JOB_B } : null),
      setPreview: vi.fn(),
    } as any,
    projectService: { get: vi.fn(() => ({ ...PROJECT })), update: vi.fn(), list: vi.fn(() => []) } as any,
    channelService: { list: vi.fn(() => []) } as any,
    previewManager: {
      allocatePort: vi.fn(async () => 3101),
      allocatePortBlock: vi.fn(async () => 3101),
      releasePort: vi.fn(),
    } as any,
    terminalManager: {
      createSession: vi.fn(() => `terminal-${nextSession++}`),
      write: vi.fn(),
      close: vi.fn(),
    } as any,
    eventBus: { emit: vi.fn() } as any,
    worktreeExists: vi.fn(() => true),
    copyEnvFiles: vi.fn(async () => []),
    runSetup: vi.fn(async () => ({ ok: true, output: '' })),
    setupAlreadyDone: vi.fn(() => true),
    recordSetupDone: vi.fn(async () => {}),
    probe: vi.fn(async () => true),
    sleep: vi.fn(async () => {}),
    sandboxEnabled: false,
    mkDataDir: vi.fn(async (jobId: string) => `/tmp/preview-data/${jobId}`),
    previewNotifier: notifier,
    notifier,
    ...overrides,
  } as any;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

const ALICE = { userId: 'user_alice', name: 'Alice' };
const BOB = { userId: 'user_bob', name: 'Bob' };

describe('attribution', () => {
  it('carries the starter onto every state payload', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.startedByUserId).toBe('user_alice');
    expect(result.state.startedByName).toBe('Alice');
    expect(typeof result.state.startedAt).toBe('number');
    expect(typeof result.state.lastActivityAt).toBe('number');
  });

  it('an unattributed start (automation) carries nulls, not garbage', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_1', JOB_A.gitBranch);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.startedByUserId).toBeNull();
    expect(result.state.startedByName).toBeNull();
  });

  it('clears the starter’s pending watch on start — including an idempotent re-start', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    expect(deps.notifier.previewStarted).toHaveBeenCalledWith('user_alice');

    deps.notifier.previewStarted.mockClear();
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE }); // no-op start
    expect(deps.notifier.previewStarted).toHaveBeenCalledWith('user_alice');
  });
});

describe('watchers count', () => {
  it('rides every payload and re-broadcasts on emitWatchersChanged', async () => {
    const deps = makeDeps();
    deps.notifier.watchCount.mockReturnValue(3);
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    expect(result.ok && result.state.watchersCount).toBe(3);

    const emitted: any[] = (deps as any).eventBus.emit.mock.calls;
    const before = emitted.length;
    svc.emitWatchersChanged();
    expect(emitted.length).toBe(before + 1);
    expect(emitted.at(-1)![1].watchersCount).toBe(3);
  });

  it('currentWorktreeOccupant exposes who is being waited on', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    expect(svc.currentWorktreeOccupant()).toBeNull();
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    expect(svc.currentWorktreeOccupant()).toMatchObject({
      projectId: 'proj_1', jobId: 'job_a', branch: 'ticket-aaa',
      startedByUserId: 'user_alice', startedByName: 'Alice',
    });
  });
});

describe('page context (occupantForPort / lastEndedForPort)', () => {
  it('remembers how a worktree occupancy ended, keyed to the port it served on', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    expect(svc.occupantForPort(3101)).toMatchObject({
      kind: 'worktree', jobId: 'job_a', branch: 'ticket-aaa', startedByName: 'Alice', status: 'ready',
    });
    expect(svc.lastEndedForPort(3101)).toBeNull();

    svc.stop('proj_1', 'manual', BOB);
    expect(svc.occupantForPort(3101)).toBeNull();
    expect(svc.lastEndedForPort(3101)).toMatchObject({
      jobId: 'job_a', branch: 'ticket-aaa', reason: 'manual', startedByName: 'Alice', port: 3101,
    });
  });

  it('a takeover records the displaced occupancy as ended (replaced)', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    await svc.start('proj_1', JOB_B.gitBranch, { startedBy: BOB });
    await flush();
    expect(svc.lastEndedForPort(3101)).toMatchObject({ jobId: 'job_a', reason: 'replaced' });
    expect(svc.occupantForPort(3101)).toMatchObject({ jobId: 'job_b' });
  });
});

describe('preview_taken', () => {
  it('fires for the displaced starter when another user takes the slot', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();

    await svc.start('proj_1', JOB_B.gitBranch, { startedBy: BOB });
    await flush();

    expect(deps.notifier.previewTaken).toHaveBeenCalledTimes(1);
    expect(deps.notifier.previewTaken).toHaveBeenCalledWith({
      userId: 'user_alice',
      projectId: 'proj_1',
      jobId: 'job_a',
      branch: 'ticket-aaa',
      byBranch: 'ticket-bbb',
      byJobId: 'job_b',
      byUserName: 'Bob',
      byUserId: 'user_bob',
    });
    // a handover is not a freeing — the capacity changed hands
    expect(deps.notifier.slotFreed).not.toHaveBeenCalled();
  });

  it('does not fire when the displaced occupant has no starter to tell', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch); // automation, no startedBy
    await flush();
    await svc.start('proj_1', JOB_B.gitBranch, { startedBy: BOB });
    await flush();
    expect(deps.notifier.previewTaken).not.toHaveBeenCalled();
  });

  it('a same-branch restart is not a takeover', async () => {
    const deps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 1 } as any);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush(); // fails (probe never succeeds)
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE }); // retry
    await flush();
    expect(deps.notifier.previewTaken).not.toHaveBeenCalled();
  });
});

describe('preview slot freed', () => {
  it('manual stop of the only worktree preview fires slotFreed with the actor', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();

    svc.stop('proj_1', 'manual', BOB);
    expect(deps.notifier.slotFreed).toHaveBeenCalledTimes(1);
    expect(deps.notifier.slotFreed).toHaveBeenCalledWith({
      projectId: 'proj_1',
      endedBranch: 'ticket-aaa',
      endedJobId: 'job_a',
      reason: 'manual',
      actorUserId: 'user_bob',
      // The ended preview's starter rides along so the notifier can skip
      // pinging them about their own preview ending.
      endedStartedByUserId: 'user_alice',
    });
  });

  it('an explicit main start over a worktree frees the slot, attributed to the actor', async () => {
    const deps = makeDeps({
      projectService: {
        get: vi.fn(() => ({
          ...PROJECT, previewMode: 'slot', previewBasePort: 4000,
          tabs: [{ id: 't1', type: 'terminal', command: 'pnpm dev' }],
        })),
        update: vi.fn(), list: vi.fn(() => []),
      } as any,
      previewManager: {
        allocatePort: vi.fn(async () => 4000),
        allocatePortBlock: vi.fn(async () => 4000),
        reservePortBlock: vi.fn(async () => 4000),
        releasePort: vi.fn(),
      } as any,
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    await svc.startMain('proj_1', BOB);
    await flush();
    expect(deps.notifier.slotFreed).toHaveBeenCalledWith(
      expect.objectContaining({ endedBranch: JOB_A.gitBranch, actorUserId: 'user_bob' }),
    );
  });

  it('stopForJob threads the deleting user as the actor', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    svc.stopForJob('job_a', 'worktree_deleted', BOB);
    expect(deps.notifier.slotFreed).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'worktree_deleted', actorUserId: 'user_bob' }),
    );
  });

  it('scoped stop (stopIfCurrent) fires with the actor too', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    expect(svc.stopIfCurrent('proj_1', JOB_A.gitBranch, 'manual', ALICE)).toBe(true);
    expect(deps.notifier.slotFreed).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: 'user_alice' }),
    );
  });

  it('a READY preview never times out — checkIdle fires no freed event for it', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    svc.checkIdle(Date.now() + 100 * 60 * 60_000);
    expect(deps.notifier.slotFreed).not.toHaveBeenCalled();
    expect(svc.hasWorktreeOccupant()).toBe(true);
  });

  it('FAILED-preview cleanup fires slotFreed with no actor and the idle reason', async () => {
    const deps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 1 } as any);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush(); // fails
    svc.checkIdle(Date.now() + PR_PREVIEW_IDLE_MS + 60_000);
    expect(deps.notifier.slotFreed).toHaveBeenCalledWith(
      expect.objectContaining({ endedBranch: 'ticket-aaa', actorUserId: null, reason: 'idle' }),
    );
  });

  it('a PR close fires slotFreed', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    svc.stopForBranch('proj_1', JOB_A.gitBranch, 'pr_closed');
    expect(deps.notifier.slotFreed).toHaveBeenCalledTimes(1);
  });

  it('hasWorktreeOccupant reflects the capacity the watch route checks', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    expect(svc.hasWorktreeOccupant()).toBe(false);
    await svc.start('proj_1', JOB_A.gitBranch, { startedBy: ALICE });
    await flush();
    expect(svc.hasWorktreeOccupant()).toBe(true);
    svc.stop('proj_1', 'manual', ALICE);
    expect(svc.hasWorktreeOccupant()).toBe(false);
  });
});
