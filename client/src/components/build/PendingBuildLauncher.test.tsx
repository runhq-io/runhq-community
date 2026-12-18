// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { PendingBuildLauncher } from './PendingBuildLauncher';
import { stashPendingBuild, readPendingBuild, type BuildIntent } from '@/lib/build/buildIntent';

const ME = 'user_a';
vi.mock('@runhq/ui', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: ME } }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Surface the interpolated values so assertions can see what was rendered.
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${Object.values(vars).join(',')}` : key,
  }),
}));

// Which coder can run is the workspace's answer (lib/build/launchCoder, tested there).
const resolveLaunchCoder = vi.fn(async (chosen: string) => chosen);
vi.mock('@/lib/build/launchCoder', () => ({ resolveLaunchCoder: (chosen: string) => resolveLaunchCoder(chosen) }));
vi.mock('@/lib/build/useCoderAvailability', () => ({ readCoderAvailability: vi.fn() }));

const launch = vi.fn();
let launching = false;
let error: string | null = null;
vi.mock('./useBuildLaunch', () => ({
  useBuildLaunch: () => ({ launch, launching, error, clearError: () => { error = null; }, reset: () => {} }),
}));

const INTENT: BuildIntent = {
  prompt: 'a habit tracker with streaks',
  projectName: 'Habit Tracker',
  coder: 'claude-code',
};

beforeEach(() => {
  localStorage.clear();
  resolveLaunchCoder.mockReset().mockImplementation(async (chosen: string) => chosen);
  launch.mockReset().mockResolvedValue({ projectId: 'p1', jobId: 'j1', folderName: 'habit-tracker' });
  launching = false;
  error = null;
});
afterEach(cleanup);

describe('PendingBuildLauncher', () => {
  it('renders nothing when no build is parked for this workspace', () => {
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready />);
    expect(container.firstChild).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });

  it('ignores a build parked for a DIFFERENT workspace', () => {
    stashPendingBuild('ws_other', INTENT, ME);
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready />);
    expect(container.firstChild).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });

  it('waits for the workspace before touching anything', () => {
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready={false} />);

    expect(launch).not.toHaveBeenCalled();
    // The user sees what they are waiting for, quoted back.
    expect(screen.getByText('a habit tracker with streaks')).toBeTruthy();
    expect(screen.getByText('buildLaunchWaiting')).toBeTruthy();
  });

  it('never covers the workspace while waiting', () => {
    // A workspace that never comes online shows its own error/reconnect UI.
    // A full-viewport scrim would hide exactly that, leaving the user watching
    // "waiting…" over a failure they were never shown.
    stashPendingBuild('ws_a', INTENT, ME);
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready={false} />);

    const card = container.firstElementChild as HTMLElement;
    expect(card.className).not.toContain('inset-0');
    expect(card.className).toContain('fixed');
  });

  /**
   * The chat panel runs full height down the right edge of the workspace, over
   * this corner. It publishes the strip it takes as `--runhq-corner-right`
   * (nothing there = the card's own 1rem), and the card steps around it —
   * there is no height left to lift it clear of a full-height column.
   */
  it('steps left of the chat panel when one is open', () => {
    stashPendingBuild('ws_a', INTENT, ME);
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready={false} />);

    const card = container.firstElementChild as HTMLElement;
    expect(card.className).toContain('right-[var(--runhq-corner-right,1rem)]');
    expect(card.className).not.toContain('--runhq-corner-bottom');
  });

  it('can be dismissed while still waiting, so a dead workspace never traps the user', () => {
    stashPendingBuild('ws_a', INTENT, ME);
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready={false} />);

    fireEvent.click(screen.getByLabelText('buildLaunchDiscard'));

    expect(readPendingBuild('ws_a', ME)).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it('can be dismissed while a launch is in flight', () => {
    launching = true;
    stashPendingBuild('ws_a', INTENT, ME);
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready />);

    fireEvent.click(screen.getByLabelText('buildLaunchDiscard'));
    expect(container.firstChild).toBeNull();
  });

  it('launches the parked build once the workspace is ready, then clears it', async () => {
    stashPendingBuild('ws_a', INTENT, ME);
    const { rerender } = render(<PendingBuildLauncher serverId="ws_a" ready={false} />);
    rerender(<PendingBuildLauncher serverId="ws_a" ready />);

    await waitFor(() => expect(launch).toHaveBeenCalledWith(INTENT, expect.anything()));
    // Cleared only on success — the workspace must not run the same idea twice.
    await waitFor(() => expect(readPendingBuild('ws_a', ME)).toBeNull());
  });

  it('launches exactly once across re-renders', async () => {
    stashPendingBuild('ws_a', INTENT, ME);
    const { rerender } = render(<PendingBuildLauncher serverId="ws_a" ready />);
    rerender(<PendingBuildLauncher serverId="ws_a" ready />);
    rerender(<PendingBuildLauncher serverId="ws_a" ready />);

    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
  });

  it('re-parks the build when the launch fails, so a reload can still run it', async () => {
    launch.mockResolvedValue(null);
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready />);

    await waitFor(() => expect(launch).toHaveBeenCalled());
    await waitFor(() => expect(readPendingBuild('ws_a', ME)).toEqual(INTENT));
  });

  it('claims the record BEFORE launching, so a second tab cannot run it too', async () => {
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready />);

    // The instant the launch is under way the record is gone — a second reader
    // (another tab on the same booting workspace) finds nothing to redeem.
    await waitFor(() => expect(launch).toHaveBeenCalled());
    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('launches once, not twice, under React Strict Mode', async () => {
    // Strict Mode replays effects in development: setup → cleanup → setup.
    // Redemption has to be single-consumer or every dev run starts two coding
    // agents over the same folder.
    stashPendingBuild('ws_a', INTENT, ME);
    render(
      <StrictMode>
        <PendingBuildLauncher serverId="ws_a" ready />
      </StrictMode>,
    );
    await waitFor(() => expect(launch).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('does not redeem a build another account left on this workspace', () => {
    stashPendingBuild('ws_a', INTENT, 'someone_else');
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready />);
    expect(container.firstChild).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });

  it('does not navigate into a build the user dismissed mid-flight', async () => {
    // Held open so the dismissal lands while the launch is genuinely running.
    launch.mockImplementation(() => new Promise(() => {}));
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready />);
    await waitFor(() => expect(launch).toHaveBeenCalled());

    fireEvent.click(screen.getByLabelText('buildLaunchDiscard'));
    // The project is already being written and cannot be recalled — but the
    // dismissal must not be followed by a jump into the thing just dismissed.
    const shouldReveal = launch.mock.calls[0][1]?.shouldReveal;
    expect(shouldReveal?.()).toBe(false);
  });

  describe('workspace change while a launch is in flight', () => {
    // ServerPage renders ONE launcher and only changes its `serverId` prop, so
    // the component instance survives an A→B switch. Anything scoped to the
    // component rather than to the launch leaks across that boundary.
    it('does not resurrect a prompt discarded on the workspace just left', async () => {
      let settle: (v: unknown) => void = () => {};
      launch.mockImplementation(() => new Promise((r) => { settle = r; }));
      stashPendingBuild('ws_a', INTENT, ME);
      const { rerender } = render(<PendingBuildLauncher serverId="ws_a" ready />);
      await waitFor(() => expect(launch).toHaveBeenCalled());

      fireEvent.click(screen.getByLabelText('buildLaunchDiscard'));
      rerender(<PendingBuildLauncher serverId="ws_b" ready />);
      settle(null); // A's launch fails only now
      await new Promise((r) => setTimeout(r, 20));

      expect(readPendingBuild('ws_a', ME)).toBeNull();
    });

    it("never runs the previous workspace's prompt on the new one", async () => {
      // A prop change lands a render BEFORE the effect that reloads state, so
      // the launch effect can see the OLD workspace's intent alongside the NEW
      // workspace's id. Claiming B's record and running A's prompt on it would
      // destroy B's real prompt and build the wrong thing.
      const bIntent = { ...INTENT, prompt: 'a recipe box', projectName: 'Recipe Box' };
      stashPendingBuild('ws_a', INTENT, ME);
      stashPendingBuild('ws_b', bIntent, ME);

      const { rerender } = render(<PendingBuildLauncher serverId="ws_a" ready={false} />);
      rerender(<PendingBuildLauncher serverId="ws_b" ready />);

      await waitFor(() => expect(launch).toHaveBeenCalled());
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[0][0]).toEqual(bIntent);
      // A's prompt is untouched — it was never claimed.
      expect(readPendingBuild('ws_a', ME)).toEqual(INTENT);
    });

    it("does not let a stale launch blank out the new workspace's card", async () => {
      let settleA: (v: unknown) => void = () => {};
      launch.mockImplementationOnce(() => new Promise((r) => { settleA = r; }));
      stashPendingBuild('ws_a', INTENT, ME);
      stashPendingBuild('ws_b', { ...INTENT, projectName: 'Recipe Box' }, ME);
      const { rerender } = render(<PendingBuildLauncher serverId="ws_a" ready />);
      await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));

      launch.mockImplementation(() => new Promise(() => {}));
      rerender(<PendingBuildLauncher serverId="ws_b" ready />);
      await waitFor(() => expect(launch).toHaveBeenCalledTimes(2));

      settleA({ projectId: 'p1', jobId: 'j1', folderName: 'f' }); // A succeeds late
      await new Promise((r) => setTimeout(r, 20));

      // B's card is still there — A's completion is not entitled to it.
      expect(screen.getByText('buildLaunchTitle:Recipe Box')).toBeTruthy();
    });
  });

  it('does not re-park a build the user dismissed while it was failing', async () => {
    let resolveLaunch: (v: unknown) => void = () => {};
    launch.mockImplementation(() => new Promise((r) => { resolveLaunch = r; }));
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready />);
    await waitFor(() => expect(launch).toHaveBeenCalled());

    fireEvent.click(screen.getByLabelText('buildLaunchDiscard'));
    resolveLaunch(null);
    await new Promise((r) => setTimeout(r, 20));

    expect(readPendingBuild('ws_a', ME)).toBeNull();
  });

  it('offers a retry that re-runs the same build', async () => {
    launch.mockResolvedValue(null);
    error = 'agent unavailable';
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready />);

    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(screen.getByText('buildLaunchFailedTitle')).toBeTruthy();

    launch.mockResolvedValue({ projectId: 'p1', jobId: 'j1', folderName: 'habit-tracker' });
    fireEvent.click(screen.getByText('buildLaunchRetry'));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
  });

  it('lets the user discard an idea whose launch keeps failing', async () => {
    launch.mockResolvedValue(null);
    error = 'agent unavailable';
    stashPendingBuild('ws_a', INTENT, ME);
    const { container } = render(<PendingBuildLauncher serverId="ws_a" ready />);

    await waitFor(() => expect(screen.getByText('buildLaunchDiscard')).toBeTruthy());
    fireEvent.click(screen.getByText('buildLaunchDiscard'));

    expect(readPendingBuild('ws_a', ME)).toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it('announces itself as a live status region rather than a modal', () => {
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready={false} />);
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
  });

  it('launches on the coder the workspace says can run, not the one picked before it existed', async () => {
    resolveLaunchCoder.mockResolvedValue('codex');
    stashPendingBuild('ws_a', INTENT, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready />);
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(resolveLaunchCoder).toHaveBeenCalledWith('claude-code');
    expect(launch.mock.calls[0][0]).toMatchObject({ prompt: INTENT.prompt, coder: 'codex' });
  });

  it('names the coder it is about to run', () => {
    stashPendingBuild('ws_a', { ...INTENT, coder: 'codex' }, ME);
    render(<PendingBuildLauncher serverId="ws_a" ready={false} />);
    expect(screen.getByText('buildLaunchWith:Codex')).toBeTruthy();
  });
});
