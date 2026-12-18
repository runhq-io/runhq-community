import { describe, it, expect, vi } from 'vitest';
import { applyConflictResolutionResult, runConflictResolution, BASE_SYNC_MESSAGES, serverSupportsGithubJobDispatch, shouldOfferConflictResolutionJob } from './resolveConflicts';
import { GithubApiError } from '../api/githubApi';
import type { ResolveConflictsResult } from './useProjectGithub';

function handlers() {
  return { wsId: 'ws1', setError: vi.fn(), navigateToCoder: vi.fn() };
}

describe('serverSupportsGithubJobDispatch', () => {
  it('is true only when the server advertises the capability in /info', () => {
    expect(serverSupportsGithubJobDispatch({ githubJobDispatch: true })).toBe(true);
  });

  it('fails closed for a legacy server that omits the flag, so the action is never offered', () => {
    // The whole point: a server too old to have the routes also omits this flag.
    // Without it we must NOT offer the one-click actions ("Fix issues" / "Sync in
    // a job") and then blame a 404 on the server being an older version — we simply
    // don't offer them.
    expect(serverSupportsGithubJobDispatch({})).toBe(false);
    expect(serverSupportsGithubJobDispatch({ githubJobDispatch: false })).toBe(false);
    expect(serverSupportsGithubJobDispatch(null)).toBe(false);
    expect(serverSupportsGithubJobDispatch(undefined)).toBe(false);
  });
});

describe('shouldOfferConflictResolutionJob', () => {
  it('does NOT offer the button when the server cannot dispatch, even with a conflict', () => {
    // Regression: "Resolve conflicts" did nothing when clicked — an older
    // workspace server still reports conflictsWithBase (or GitHub's verdict is a
    // conflict), but it lacks the dispatch route. Offering the button anyway just
    // 404s on every click. Fail-closed — the user resolves on GitHub instead.
    expect(
      shouldOfferConflictResolutionJob({
        canDispatchGithubJob: false,
        conflictsWithBase: true,
        mergeErrorIndicatesConflict: false,
      }),
    ).toBe(false);
    expect(
      shouldOfferConflictResolutionJob({
        canDispatchGithubJob: false,
        conflictsWithBase: null,
        mergeErrorIndicatesConflict: true,
      }),
    ).toBe(false);
  });

  it('offers the button when the server can dispatch AND there is a real conflict', () => {
    // Either signal of a real conflict is enough once the server supports it: the
    // local probe (conflictsWithBase) or GitHub's own merge-refusal verdict.
    expect(
      shouldOfferConflictResolutionJob({
        canDispatchGithubJob: true,
        conflictsWithBase: true,
        mergeErrorIndicatesConflict: false,
      }),
    ).toBe(true);
    expect(
      shouldOfferConflictResolutionJob({
        canDispatchGithubJob: true,
        conflictsWithBase: false,
        mergeErrorIndicatesConflict: true,
      }),
    ).toBe(true);
  });

  it('does not offer the button when there is no conflict to resolve', () => {
    expect(
      shouldOfferConflictResolutionJob({
        canDispatchGithubJob: true,
        conflictsWithBase: null,
        mergeErrorIndicatesConflict: false,
      }),
    ).toBe(false);
  });
});

describe('applyConflictResolutionResult', () => {
  it('on a real dispatch: clears the error and opens the coder chat', () => {
    const h = handlers();
    applyConflictResolutionResult({ jobId: 'j1', channelId: 'c1', dispatched: true }, h);
    expect(h.setError).toHaveBeenCalledWith(null);
    // Hands the caller BOTH ids so it can open the coder's job on its canonical
    // route (right project every time) rather than a bare-channel navigation.
    expect(h.navigateToCoder).toHaveBeenCalledWith({ jobId: 'j1', channelId: 'c1' });
  });

  it('does NOT silently succeed when the coder could not be driven (dispatched=false)', () => {
    const h = handlers();
    applyConflictResolutionResult({ jobId: 'j1', channelId: 'c1', dispatched: false }, h);
    // The old bug: this path used to clear the error and look done. Now it must
    // surface an honest, actionable message and NOT navigate.
    expect(h.navigateToCoder).not.toHaveBeenCalled();
    expect(h.setError).toHaveBeenCalledTimes(1);
    expect(h.setError.mock.calls[0][0]).toMatch(/couldn’t be started automatically/i);
  });

  it('does not navigate on a dispatch with no workspace id', () => {
    const h = { ...handlers(), wsId: null };
    applyConflictResolutionResult({ jobId: 'j1', channelId: 'c1', dispatched: true }, h);
    expect(h.setError).toHaveBeenCalledWith(null);
    expect(h.navigateToCoder).not.toHaveBeenCalled();
  });

  it('tells the user to assign an agent when none exists', () => {
    const h = handlers();
    applyConflictResolutionResult({ needsAgent: true, todoId: 't1' }, h);
    expect(h.navigateToCoder).not.toHaveBeenCalled();
    expect(h.setError.mock.calls[0][0]).toMatch(/assign an agent/i);
  });

  it('reports a generic failure for a null / unrecognized result', () => {
    const h = handlers();
    applyConflictResolutionResult(null, h);
    expect(h.setError.mock.calls[0][0]).toMatch(/couldn’t start/i);
  });
});

describe('runConflictResolution', () => {
  it('awaits the request and applies its outcome', async () => {
    const h = handlers();
    const res: ResolveConflictsResult = { jobId: 'j1', channelId: 'c9', dispatched: true };
    await runConflictResolution(async () => res, h);
    expect(h.navigateToCoder).toHaveBeenCalledWith({ jobId: 'j1', channelId: 'c9' });
  });

  it('maps a 404 to the older-version-server message', async () => {
    const h = handlers();
    await runConflictResolution(async () => {
      throw new GithubApiError('Not found', 404);
    }, h);
    // No jargon: says the server is on an older version and what to do about it.
    expect(h.setError.mock.calls[0][0]).toMatch(/older version/i);
    expect(h.setError.mock.calls[0][0]).toMatch(/restart the server/i);
  });

  it('maps any other thrown error to a generic failure', async () => {
    const h = handlers();
    await runConflictResolution(async () => {
      throw new Error('network blip');
    }, h);
    expect(h.setError.mock.calls[0][0]).toMatch(/couldn’t start/i);
  });
});

describe('base-sync message override', () => {
  it('uses the base-sync copy for a non-dispatched result', () => {
    const h = { ...handlers(), messages: BASE_SYNC_MESSAGES };
    applyConflictResolutionResult({ jobId: 'j1', channelId: 'c1', dispatched: false }, h);
    expect(h.setError.mock.calls[0][0]).toMatch(/pull or rebase the local branch by hand/i);
  });

  it('uses the base-sync needs-agent copy', () => {
    const h = { ...handlers(), messages: BASE_SYNC_MESSAGES };
    applyConflictResolutionResult({ needsAgent: true, todoId: 't1' }, h);
    expect(h.setError.mock.calls[0][0]).toMatch(/assign an agent to this branch/i);
  });

  it('maps a 404 to the base-sync older-version message', async () => {
    const h = { ...handlers(), messages: BASE_SYNC_MESSAGES };
    await runConflictResolution(async () => {
      throw new GithubApiError('Not found', 404);
    }, h);
    expect(h.setError.mock.calls[0][0]).toMatch(/older version.*branch-sync/i);
    expect(h.setError.mock.calls[0][0]).toMatch(/pull\/rebase the local branch/i);
  });
});
