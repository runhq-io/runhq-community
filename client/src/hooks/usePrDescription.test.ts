// @vitest-environment jsdom
/**
 * The PR description resolver.
 *
 * The contract that matters here is where a description may come from: the PR
 * list NEVER carries one (the cloud API omits bodies from the history crawl),
 * the single-PR route always does. So a list-sourced PR must trigger exactly
 * one fetch, an already-bodied PR must trigger none, and the hand-over between
 * the two — which happens on every `?pr=N` deep link — must not blink the
 * description off screen.
 */
import { describe, it, expect, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { RepoPullRequest } from '@runhq/server-protocol';
import { usePrDescription, type PrDescriptionState } from './usePrDescription';

const PR = (over: Partial<RepoPullRequest> = {}): RepoPullRequest => {
  const number = over.number ?? 7;
  return {
    number,
    title: 'PR title',
    state: 'open',
    isDraft: false,
    author: 'octo',
    headRef: 'feature',
    baseRef: 'main',
    url: `https://github.com/o/r/pull/${number}`,
    ...over,
  };
};

describe('usePrDescription', () => {
  it('fetches the description for a list-sourced PR (which never carries one)', async () => {
    const fetchPullRequest = vi.fn().mockResolvedValue(PR({ body: 'Fixes the thing.' }));
    const { result } = renderHook(() => usePrDescription(fetchPullRequest, PR()));

    expect(result.current.state).toEqual({ status: 'loading' });
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', body: 'Fixes the thing.' }));
    expect(fetchPullRequest).toHaveBeenCalledOnce();
    expect(fetchPullRequest).toHaveBeenCalledWith(7);
  });

  it('uses a body the PR already carries instead of fetching again', async () => {
    const fetchPullRequest = vi.fn();
    const { result } = renderHook(() => usePrDescription(fetchPullRequest, PR({ body: 'Already here.' })));

    expect(result.current.state).toEqual({ status: 'ready', body: 'Already here.' });
    expect(fetchPullRequest).not.toHaveBeenCalled();
  });

  it('keeps the description on screen when the list entry replaces the deep-linked PR', async () => {
    // The deep-link fast path renders a PR object WITH a body; seconds later the
    // list crawl finishes and the same PR — bodyless — takes its place. The
    // refetch that follows must not drop the reader back to nothing.
    let resolveFetch: (pr: RepoPullRequest) => void = () => {};
    const fetchPullRequest = vi.fn(() => new Promise<RepoPullRequest>((res) => { resolveFetch = res; }));
    const { result, rerender } = renderHook(
      ({ pull }: { pull: RepoPullRequest }) => usePrDescription(fetchPullRequest, pull),
      { initialProps: { pull: PR({ body: 'Deep-linked body.' }) } },
    );
    expect(result.current.state).toEqual({ status: 'ready', body: 'Deep-linked body.' });

    rerender({ pull: PR() }); // the list entry — same PR, no body
    expect(result.current.state).toEqual({ status: 'ready', body: 'Deep-linked body.' });
    expect(fetchPullRequest).toHaveBeenCalledOnce();

    await act(async () => { resolveFetch(PR({ body: 'Fresh body.' })); });
    expect(result.current.state).toEqual({ status: 'ready', body: 'Fresh body.' });
  });

  it('shows a spinner-free reload when a DIFFERENT PR is selected', async () => {
    const fetchPullRequest = vi.fn(async (n: number) => PR({ number: n, body: `body ${n}` }));
    const { result, rerender } = renderHook(
      ({ pull }: { pull: RepoPullRequest }) => usePrDescription(fetchPullRequest, pull),
      { initialProps: { pull: PR({ number: 7 }) } },
    );
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', body: 'body 7' }));

    rerender({ pull: PR({ number: 8 }) });
    // Another PR's description must never linger under this one's title.
    expect(result.current.state).toEqual({ status: 'loading' });
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', body: 'body 8' }));
  });

  it('never COMMITS the previous description under the newly selected PR', async () => {
    // Passive effects flush after paint, so resetting in one would let PR #8's
    // title render with #7's description for a frame. Layout effects run on
    // every commit — recording there catches any such frame, which asserting on
    // the post-`act` result (effects already flushed) cannot.
    const fetchPullRequest = vi.fn(async (n: number) => PR({ number: n, body: `body ${n}` }));
    const commits: Array<{ number: number; state: PrDescriptionState }> = [];
    const { rerender } = renderHook(
      ({ pull }: { pull: RepoPullRequest }) => {
        const { state } = usePrDescription(fetchPullRequest, pull);
        useLayoutEffect(() => { commits.push({ number: pull.number, state }); });
      },
      { initialProps: { pull: PR({ number: 7 }) } },
    );
    await waitFor(() => expect(commits.at(-1)?.state).toEqual({ status: 'ready', body: 'body 7' }));

    rerender({ pull: PR({ number: 8 }) });
    await waitFor(() => expect(commits.at(-1)?.state).toEqual({ status: 'ready', body: 'body 8' }));
    expect(commits.filter((c) => c.number === 8).map((c) => c.state)).not.toContainEqual({ status: 'ready', body: 'body 7' });
  });

  it('does not caption a relinked repository’s PR with the old repository’s description', async () => {
    // Relinking the project to another repo keeps `fetchPullRequest` (it is
    // keyed by project, not repo) and can land on the same PR number — the URL
    // is what actually says which pull request this is.
    const fetchPullRequest = vi.fn(async () => PR({ url: 'https://github.com/o/NEW/pull/42', body: 'new repo body' }));
    const { result, rerender } = renderHook(
      ({ pull }: { pull: RepoPullRequest }) => usePrDescription(fetchPullRequest, pull),
      { initialProps: { pull: PR({ number: 42, url: 'https://github.com/o/OLD/pull/42', body: 'old repo body' }) } },
    );
    expect(result.current.state).toEqual({ status: 'ready', body: 'old repo body' });

    rerender({ pull: PR({ number: 42, url: 'https://github.com/o/NEW/pull/42' }) });
    expect(result.current.state).toEqual({ status: 'loading' });
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', body: 'new repo body' }));
  });

  it('reports "no description" (not an error) for a PR without one', async () => {
    const fetchPullRequest = vi.fn().mockResolvedValue(PR({ body: null }));
    const { result } = renderHook(() => usePrDescription(fetchPullRequest, PR()));
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', body: null }));
  });

  it('degrades to "no description" against a server too old to send bodies', async () => {
    const fetchPullRequest = vi.fn().mockResolvedValue(PR()); // no `body` key at all
    const { result } = renderHook(() => usePrDescription(fetchPullRequest, PR()));
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', body: null }));
  });

  it('surfaces a failure and re-fetches on retry', async () => {
    const fetchPullRequest = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(PR({ body: 'Second time lucky.' }));
    const { result } = renderHook(() => usePrDescription(fetchPullRequest, PR()));
    await waitFor(() => expect(result.current.state).toEqual({ status: 'error' }));

    act(() => { result.current.retry(); });
    await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', body: 'Second time lucky.' }));
    expect(fetchPullRequest).toHaveBeenCalledTimes(2);
  });

  it('is idle with no PR selected', () => {
    const fetchPullRequest = vi.fn();
    const { result } = renderHook(() => usePrDescription(fetchPullRequest, null));
    expect(result.current.state).toEqual({ status: 'idle' });
    expect(fetchPullRequest).not.toHaveBeenCalled();
  });

  it('ignores a fetch that resolves after the selection moved on', async () => {
    // A slow crawl for PR 7 landing after the user opened PR 8 would otherwise
    // caption PR 8's diff with PR 7's description.
    const pending = new Map<number, (pr: RepoPullRequest) => void>();
    const fetchPullRequest = vi.fn((n: number) => new Promise<RepoPullRequest>((res) => pending.set(n, res)));
    const { result, rerender } = renderHook(
      ({ pull }: { pull: RepoPullRequest }) => usePrDescription(fetchPullRequest, pull),
      { initialProps: { pull: PR({ number: 7 }) } },
    );
    rerender({ pull: PR({ number: 8 }) });

    await act(async () => { pending.get(7)?.(PR({ number: 7, body: 'STALE' })); });
    expect(result.current.state).toEqual({ status: 'loading' });

    await act(async () => { pending.get(8)?.(PR({ number: 8, body: 'CURRENT' })); });
    expect(result.current.state).toEqual({ status: 'ready', body: 'CURRENT' });
  });
});
