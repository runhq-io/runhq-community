// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import type { Project, DeployRecord } from '@runhq/server-protocol';
import { DeployView, formatDeployDuration, deployDurationMs, testPhaseDurationMs, deployPhaseDurationMs } from './DeployView';
import { installViewportMatchMedia, type ViewportMatchMedia } from '@/test/viewportMatchMedia';

// DeployView mounts `useIsMobile` (its master-detail collapses to one pane at a
// time below `lg`), and jsdom ships no `matchMedia`. The default width keeps
// every test in this file on the wide, two-pane layout; the narrow behaviour
// has its own suite in DeployView.responsive.test.tsx.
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
  name: 'Vandelay',
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  deployConfig: {
    environments: [{ id: 'env-prod', name: 'prod', branch: 'main', command: './deploy.sh' }],
  },
} as unknown as Project;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

function record(over: Partial<DeployRecord> = {}): DeployRecord {
  return {
    id: 'deploy-1',
    projectId: 'proj-1',
    environmentId: 'env-prod',
    environmentName: 'prod',
    branch: 'main',
    command: './deploy.sh',
    triggeredByUserId: 'u1',
    triggeredByUserName: 'Admin',
    startedAt: 1_000_000,
    finishedAt: 1_000_000 + 2 * MINUTE + 14 * SECOND,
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

describe('formatDeployDuration', () => {
  it('renders sub-minute runs in whole seconds', () => {
    expect(formatDeployDuration(1 * SECOND)).toBe('1s');
    expect(formatDeployDuration(42 * SECOND)).toBe('42s');
    expect(formatDeployDuration(59 * SECOND + 400)).toBe('59s');
  });

  it('never renders a zero duration — a run that happened took some time', () => {
    expect(formatDeployDuration(0)).toBe('1s');
    expect(formatDeployDuration(120)).toBe('1s');
  });

  it('renders minute-scale runs as "Xm Ys", dropping a zero seconds remainder', () => {
    expect(formatDeployDuration(60 * SECOND)).toBe('1m');
    expect(formatDeployDuration(2 * MINUTE + 14 * SECOND)).toBe('2m 14s');
    expect(formatDeployDuration(59 * MINUTE + 59 * SECOND)).toBe('59m 59s');
  });

  it('renders hour-scale runs as "Xh Ym" — seconds are noise at that scale', () => {
    expect(formatDeployDuration(HOUR)).toBe('1h');
    expect(formatDeployDuration(HOUR + 4 * MINUTE + 30 * SECOND)).toBe('1h 4m');
    expect(formatDeployDuration(3 * HOUR + 12 * MINUTE)).toBe('3h 12m');
  });

  it('rounds seconds rather than truncating, and carries into the next minute', () => {
    expect(formatDeployDuration(59 * SECOND + 600)).toBe('1m');
  });
});

describe('deployDurationMs', () => {
  const NOW = 5_000_000;

  it('is the finished-minus-started span for a completed deploy', () => {
    expect(deployDurationMs(record(), NOW)).toBe(2 * MINUTE + 14 * SECOND);
  });

  it('measures a running deploy against the caller-supplied clock', () => {
    const rec = record({ outcome: 'running', finishedAt: null, exitCode: null });
    expect(deployDurationMs(rec, rec.startedAt + 42 * SECOND)).toBe(42 * SECOND);
  });

  it('is null for an interrupted run — finishedAt is the reap time, not the end', () => {
    // The orphan reaper stamps finishedAt when it *notices* a dead deploy, which
    // can be hours after the process actually died. That span is not a duration.
    const rec = record({
      outcome: 'failure',
      exitCode: null,
      interrupted: true,
      finishedAt: 1_000_000 + 3 * HOUR,
    });
    expect(deployDurationMs(rec, NOW)).toBeNull();
  });

  it('is null when finishedAt was never recorded', () => {
    expect(deployDurationMs(record({ finishedAt: null }), NOW)).toBeNull();
    expect(deployDurationMs(record({ finishedAt: undefined }), NOW)).toBeNull();
  });

  it('is null rather than negative when the clock ran backwards', () => {
    expect(deployDurationMs(record({ finishedAt: 999_000 }), NOW)).toBeNull();
    const running = record({ outcome: 'running', finishedAt: null });
    expect(deployDurationMs(running, running.startedAt - SECOND)).toBeNull();
  });

  it('still reports a duration for an observed failure or cancellation', () => {
    expect(deployDurationMs(record({ outcome: 'failure', exitCode: 1 }), NOW)).toBe(2 * MINUTE + 14 * SECOND);
    expect(deployDurationMs(record({ outcome: 'cancelled', exitCode: 130 }), NOW)).toBe(2 * MINUTE + 14 * SECOND);
  });
});

describe('DeployView — deploy duration in the history list', () => {
  let historyMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    historyMock = vi.fn().mockResolvedValue([]);
    (window as unknown as { server: unknown }).server = {
      deploy: {
        history: historyMock,
        trigger: vi.fn(),
        interrupt: vi.fn(),
        pending: vi.fn().mockResolvedValue(null),
        onUpdate: () => () => {},
      },
      connection: { onConnected: () => () => {} },
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    // "stops ticking" spies on the global setInterval; leaving that spy in
    // place breaks Testing Library's async polling in every later test file
    // block, so the global has to be handed back intact.
    vi.restoreAllMocks();
  });

  it('shows how long a finished deploy took, next to its outcome', async () => {
    historyMock.mockResolvedValue([record()]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    const duration = await screen.findByTestId('deploy-duration-deploy-1');
    expect(duration.textContent).toBe('2m 14s');
  });

  it('omits the duration for an interrupted deploy instead of inventing one', async () => {
    historyMock.mockResolvedValue([
      record({ outcome: 'failure', exitCode: null, interrupted: true, finishedAt: 1_000_000 + 3 * HOUR }),
    ]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    await screen.findByTestId('deploy-row-deploy-1');
    expect(screen.queryByTestId('deploy-duration-deploy-1')).toBeNull();
  });

  it('ticks the elapsed time of a running deploy once a second', async () => {
    // The clock is frozen at `startedAt` and only moves when we advance it, so
    // every assertion below is an exact elapsed span with no real-time drift.
    const startedAt = 1_700_000_000_000;
    vi.useFakeTimers({ now: startedAt });
    historyMock.mockResolvedValue([
      record({ outcome: 'running', exitCode: null, finishedAt: null, startedAt, terminalId: 'term-1' }),
    ]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    // Flush the mocked `deploy.history` promise without moving the clock.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    const duration = screen.getByTestId('deploy-duration-deploy-1');
    expect(duration.textContent).toBe('1s'); // zero elapsed floors at 1s

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * SECOND); });
    expect(duration.textContent).toBe('5s');

    await act(async () => { await vi.advanceTimersByTimeAsync(90 * SECOND); });
    expect(duration.textContent).toBe('1m 35s');
  });

  it('stops ticking once no deploy is running', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    historyMock.mockResolvedValue([record()]); // finished
    const setInterval = vi.spyOn(globalThis, 'setInterval');

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(screen.getByTestId('deploy-duration-deploy-1').textContent).toBe('2m 14s');
    expect(setInterval).not.toHaveBeenCalled();
  });
});

describe('testPhaseDurationMs / deployPhaseDurationMs — the per-phase split', () => {
  const NOW = 5_000_000;
  /** A two-phase run: 30s of tests, a 1s handover, then 60s of deploy. */
  const twoPhase = (over: Partial<DeployRecord> = {}) =>
    record({
      testOutcome: 'passed',
      testFinishedAt: 1_000_000 + 30 * SECOND,
      deployStartedAt: 1_000_000 + 31 * SECOND,
      finishedAt: 1_000_000 + 91 * SECOND,
      ...over,
    });

  it('splits a finished two-phase run into its test and deploy spans', () => {
    const rec = twoPhase();
    expect(testPhaseDurationMs(rec, NOW)).toBe(30 * SECOND);
    expect(deployPhaseDurationMs(rec, NOW)).toBe(60 * SECOND);
    // The cumulative span is neither, and stays what it always was: it also
    // covers the handover between the two commands.
    expect(deployDurationMs(rec, NOW)).toBe(91 * SECOND);
  });

  it('reports no test span for a run that had no test phase', () => {
    const rec = record({ testOutcome: 'skipped', deployStartedAt: 1_000_000 });
    expect(testPhaseDurationMs(rec, NOW)).toBeNull();
    // …while its deploy span is the whole run, since the deploy IS the run.
    expect(deployPhaseDurationMs(rec, NOW)).toBe(2 * MINUTE + 14 * SECOND);
  });

  it('reports no deploy span when tests blocked the deploy — the command never ran', () => {
    const rec = record({
      outcome: 'failure',
      exitCode: 1,
      phase: 'testing',
      testOutcome: 'failed',
      testFinishedAt: 1_000_000 + 12 * SECOND,
      deployStartedAt: null,
      finishedAt: 1_000_000 + 12 * SECOND,
    });
    expect(testPhaseDurationMs(rec, NOW)).toBe(12 * SECOND);
    expect(deployPhaseDurationMs(rec, NOW)).toBeNull();
  });

  it('ticks the test span while the tests are still running', () => {
    const rec = record({ outcome: 'running', phase: 'testing', exitCode: null, finishedAt: null, testFinishedAt: null, deployStartedAt: null });
    expect(testPhaseDurationMs(rec, rec.startedAt + 8 * SECOND)).toBe(8 * SECOND);
    expect(deployPhaseDurationMs(rec, rec.startedAt + 8 * SECOND)).toBeNull();
  });

  it('freezes the test span and ticks the deploy span once the deploy phase starts', () => {
    const rec = twoPhase({ outcome: 'running', phase: 'deploying', exitCode: null, finishedAt: null });
    const now = rec.deployStartedAt! + 20 * SECOND;
    expect(testPhaseDurationMs(rec, now)).toBe(30 * SECOND); // fixed, already measured
    expect(deployPhaseDurationMs(rec, now)).toBe(20 * SECOND);
  });

  it('keeps an observed test span on an interrupted run, but voids the deploy span', () => {
    // The reaper's finishedAt is when it NOTICED the dead deploy — meaningless
    // as a deploy duration. The test PTY's exit, though, was really observed.
    const rec = twoPhase({
      outcome: 'failure',
      exitCode: null,
      interrupted: true,
      finishedAt: 1_000_000 + 3 * HOUR,
    });
    expect(testPhaseDurationMs(rec, NOW)).toBe(30 * SECOND);
    expect(deployPhaseDurationMs(rec, NOW)).toBeNull();
    expect(deployDurationMs(rec, NOW)).toBeNull();
  });

  it('reports nothing for records predating per-phase timing', () => {
    const legacy = record({ testOutcome: 'passed' }); // no testFinishedAt / deployStartedAt
    expect(testPhaseDurationMs(legacy, NOW)).toBeNull();
    expect(deployPhaseDurationMs(legacy, NOW)).toBeNull();
    // The cumulative duration such a record already had is unaffected.
    expect(deployDurationMs(legacy, NOW)).toBe(2 * MINUTE + 14 * SECOND);
  });

  it('is null rather than negative when a clock ran backwards', () => {
    expect(testPhaseDurationMs(twoPhase({ testFinishedAt: 999_000 }), NOW)).toBeNull();
    expect(deployPhaseDurationMs(twoPhase({ finishedAt: 999_000 }), NOW)).toBeNull();
  });
});

describe('DeployView — per-phase durations in the UI', () => {
  let historyMock: ReturnType<typeof vi.fn>;

  const twoPhaseRecord = (over: Partial<DeployRecord> = {}) =>
    record({
      testOutcome: 'passed',
      testLogTail: 'all green',
      testFinishedAt: 1_000_000 + 30 * SECOND,
      deployStartedAt: 1_000_000 + 31 * SECOND,
      finishedAt: 1_000_000 + 91 * SECOND,
      ...over,
    });

  beforeEach(() => {
    historyMock = vi.fn().mockResolvedValue([]);
    (window as unknown as { server: unknown }).server = {
      deploy: {
        history: historyMock,
        trigger: vi.fn(),
        interrupt: vi.fn(),
        pending: vi.fn().mockResolvedValue(null),
        onUpdate: () => () => {},
      },
      connection: { onConnected: () => () => {} },
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('breaks the history row down into tests and deploy, alongside the total', async () => {
    historyMock.mockResolvedValue([twoPhaseRecord()]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    expect((await screen.findByTestId('deploy-duration-deploy-1')).textContent).toBe('1m 31s');
    expect(screen.getByTestId('deploy-test-duration-deploy-1').textContent).toBe('Tests 30s');
    expect(screen.getByTestId('deploy-deploy-duration-deploy-1').textContent).toBe('Deploy 1m');
  });

  it('omits the breakdown for a run with no test phase — it would just repeat the total', async () => {
    historyMock.mockResolvedValue([record({ testOutcome: 'skipped', deployStartedAt: 1_000_000 })]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    await screen.findByTestId('deploy-duration-deploy-1');
    expect(screen.queryByTestId('deploy-phase-durations-deploy-1')).toBeNull();
  });

  it('omits the breakdown when tests blocked the deploy — the total IS the test span', async () => {
    historyMock.mockResolvedValue([
      record({
        outcome: 'failure',
        exitCode: 1,
        phase: 'testing',
        testOutcome: 'failed',
        testFinishedAt: 1_000_000 + 12 * SECOND,
        deployStartedAt: null,
        finishedAt: 1_000_000 + 12 * SECOND,
      }),
    ]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    expect((await screen.findByTestId('deploy-duration-deploy-1')).textContent).toBe('12s');
    expect(screen.queryByTestId('deploy-phase-durations-deploy-1')).toBeNull();
  });

  it('still shows the measured test span when the run was interrupted and has no total', async () => {
    // The reaper voided the cumulative duration, but the tests really were
    // observed to finish — that number is the only honest one left.
    historyMock.mockResolvedValue([
      twoPhaseRecord({
        outcome: 'failure',
        exitCode: null,
        interrupted: true,
        finishedAt: 1_000_000 + 3 * HOUR,
      }),
    ]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    await screen.findByTestId('deploy-row-deploy-1');
    expect(screen.queryByTestId('deploy-duration-deploy-1')).toBeNull();
    expect(screen.getByTestId('deploy-test-duration-deploy-1').textContent).toBe('Tests 30s');
    expect(screen.queryByTestId('deploy-deploy-duration-deploy-1')).toBeNull();
  });

  it('labels each detail tab with its own phase duration', async () => {
    historyMock.mockResolvedValue([twoPhaseRecord()]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    // The detail pane belongs to the deploy the operator opened — nothing is
    // selected until a row is clicked.
    const row = await screen.findByTestId('deploy-row-deploy-1');
    act(() => { row.click(); });

    expect(screen.getByTestId('deploy-tab-test-duration').textContent).toBe('30s');
    expect(screen.getByTestId('deploy-tab-deploy-duration').textContent).toBe('1m');
  });

  it('says how long the passing tests took, on the Tests panel itself', async () => {
    historyMock.mockResolvedValue([twoPhaseRecord()]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);

    const row = await screen.findByTestId('deploy-row-deploy-1');
    act(() => { row.click(); });
    // The row selection opens the Deploy tab by default; the Tests tab is one click away.
    act(() => { screen.getByText('Tests').closest('button')!.click(); });

    expect(screen.getByTestId('deploy-tests-passed-duration').textContent).toBe('in 30s');
  });

  it('ticks the deploy-phase duration while the deploy command runs', async () => {
    const startedAt = 1_700_000_000_000;
    vi.useFakeTimers({ now: startedAt + 40 * SECOND });
    historyMock.mockResolvedValue([
      twoPhaseRecord({
        outcome: 'running',
        exitCode: null,
        finishedAt: null,
        phase: 'deploying',
        terminalId: 'term-1',
        startedAt,
        testFinishedAt: startedAt + 30 * SECOND,
        deployStartedAt: startedAt + 31 * SECOND,
      }),
    ]);

    render(<DeployView project={project} isAdmin onOpenTicket={() => {}} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    // Tests are done and their span is fixed; only the deploy half moves.
    expect(screen.getByTestId('deploy-test-duration-deploy-1').textContent).toBe('Tests 30s');
    expect(screen.getByTestId('deploy-deploy-duration-deploy-1').textContent).toBe('Deploy 9s');

    await act(async () => { await vi.advanceTimersByTimeAsync(11 * SECOND); });
    expect(screen.getByTestId('deploy-test-duration-deploy-1').textContent).toBe('Tests 30s');
    expect(screen.getByTestId('deploy-deploy-duration-deploy-1').textContent).toBe('Deploy 20s');
  });
});
