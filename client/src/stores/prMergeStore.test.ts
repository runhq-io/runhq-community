// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { MERGE_UNCONFIRMED_CODE } from '@runhq/server-protocol';
import { GithubApiError } from '@runhq/ui';
import { usePrMergeStore, usePrMerge, runPrMerge, prMergeKey, type PrMergeRef } from './prMergeStore';

const refA: PrMergeRef = { serverId: 'srv_1', projectId: 'proj_1', prNumber: 40 };
const refB: PrMergeRef = { serverId: 'srv_1', projectId: 'proj_1', prNumber: 41 };

const stateOf = (ref: PrMergeRef) => usePrMergeStore.getState().merges.get(prMergeKey(ref));
/** The derived read-side view, as components see it. */
const viewOf = (ref: PrMergeRef) => renderHook(() => usePrMerge(ref)).result.current;

beforeEach(() => usePrMergeStore.setState({ merges: new Map() }));

describe('prMergeKey', () => {
  it('separates the same project id in different workspaces', () => {
    // The ship cockpit renders tickets from several workspaces at once, and
    // project ids are per-workspace — so the workspace has to be in the key.
    expect(prMergeKey({ serverId: 'srv_1', projectId: 'p', prNumber: 1 }))
      .not.toBe(prMergeKey({ serverId: 'srv_2', projectId: 'p', prNumber: 1 }));
  });

  it('separates every other component of the ref too', () => {
    const base = { serverId: 's', projectId: 'p', prNumber: 1 };
    expect(prMergeKey(base)).not.toBe(prMergeKey({ ...base, projectId: 'p2' }));
    expect(prMergeKey(base)).not.toBe(prMergeKey({ ...base, prNumber: 2 }));
    expect(prMergeKey(base)).toBe(prMergeKey({ ...base })); // and is stable
  });

  it('cannot be spoofed by a component that contains the separator', () => {
    // The separator is NUL precisely because no id or number can contain one;
    // this pins that no concatenation of adjacent fields collides.
    expect(prMergeKey({ serverId: 'a', projectId: 'b', prNumber: 1 }))
      .not.toBe(prMergeKey({ serverId: 'a\u0000b', projectId: '', prNumber: 1 }));
  });

  it('is built from a NUL ESCAPE, never a literal NUL byte in the source', () => {
    // A raw NUL byte in the file makes git classify the whole module as binary,
    // which renders it as zero content in a diff — the module silently becomes
    // unreviewable. `branchStatusStore` uses the same '\u0000' escape for the
    // same reason. Assert on the source text so a regression is caught here
    // rather than in a code review that cannot see the file.
    // cwd is `client/` under vitest; jsdom makes `import.meta.url` an http URL.
    // The store itself now lives in @runhq/ui (shared with the mobile Git tab);
    // `./prMergeStore` here is the re-export shim, so read the REAL module.
    const src = readFileSync('../packages/ui/src/git/prMergeStore.ts', 'utf8');
    expect(src).not.toContain('\u0000');       // no literal NUL character
    expect(src).toContain(String.raw`'\u0000'`); // written as an escape
  });
});

describe('store internals', () => {
  it('replaces the Map on every mutation so Zustand’s identity check fires', () => {
    // Zustand compares with Object.is; mutating the Map in place would leave
    // subscribers stale and no surface would ever re-render on a merge.
    const seen: Map<string, unknown>[] = [];
    const snap = () => seen.push(usePrMergeStore.getState().merges);

    snap();
    usePrMergeStore.getState().begin(refA);
    snap();
    usePrMergeStore.getState().setError(refA, 'boom');
    snap();
    usePrMergeStore.getState().settle(refA, 'nope');
    snap();
    usePrMergeStore.getState().setError(refA, null);
    snap();

    expect(new Set(seen).size).toBe(seen.length); // every step a fresh identity
  });

  it('leaves an untouched PR’s state object identical across another PR’s updates', () => {
    // Entry identity must be stable for PRs that did not change, or `usePrMerge`
    // would report a change for every unrelated merge in the app.
    usePrMergeStore.getState().begin(refB);
    const before = stateOf(refB);
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().settle(refA, 'unrelated failure');
    expect(stateOf(refB)).toBe(before);
  });

  it('admits only one claimant when two merges race for the same PR', () => {
    // `begin` is the concurrency guard: check-then-set must be a single
    // synchronous step, or two surfaces clicking at once both get through.
    const claims = [refA, refA, refA].map((r) => usePrMergeStore.getState().begin(r));
    expect(claims).toEqual([true, false, false]);
  });
});

describe('runPrMerge', () => {
  it('publishes the in-flight flag for the duration and drops the entry on success', async () => {
    let finish!: (v: string) => void;
    const pending = runPrMerge(refA, () => new Promise<string>((res) => { finish = res; }));

    expect(viewOf(refA).merging).toBe(true);
    expect(stateOf(refB)).toBeUndefined(); // scoped to the one PR

    finish('done');
    await expect(pending).resolves.toEqual({ status: 'merged', result: 'done' });
    // Nothing left to remember: the PR is merged, and every surface reads that
    // from the PR itself.
    expect(stateOf(refA)).toBeUndefined();
  });

  it('records the refusal and clears the in-flight flag when the merge throws', async () => {
    const outcome = await runPrMerge(refA, async () => { throw new Error('Pull Request is not mergeable'); });

    expect(outcome).toEqual({ status: 'failed', error: expect.any(Error) });
    expect(stateOf(refA)).toEqual({ localMerging: false, serverInFlight: null, error: 'Pull Request is not mergeable', errorCode: null });
  });

  it('keeps the server\'s error code, so an outage reads differently from a refusal', async () => {
    // What the workspace answers when GitHub 502s the merge and the PR still reads open.
    const unconfirmed = new GithubApiError('We couldn’t confirm the merge with GitHub.', 400, MERGE_UNCONFIRMED_CODE);
    await runPrMerge(refA, async () => { throw unconfirmed; });

    expect(viewOf(refA)).toMatchObject({ merging: false, error: 'We couldn’t confirm the merge with GitHub.', errorCode: MERGE_UNCONFIRMED_CODE });

    // A later, unrelated failure recorded beside it must not inherit the code.
    usePrMergeStore.getState().setError(refA, 'could not start the conflict-resolution job');
    expect(viewOf(refA).errorCode).toBeNull();
  });

  it('refuses a second merge for a PR that is already merging, without sending it', async () => {
    let finish!: (v: string) => void;
    let calls = 0;
    const first = runPrMerge(refA, () => { calls++; return new Promise<string>((res) => { finish = res; }); });

    // The exact hazard the old view-local flag allowed: a second surface (or a
    // stale, re-enabled button) firing the same merge again.
    await expect(runPrMerge(refA, async () => { calls++; return 'second'; })).resolves.toEqual({ status: 'busy' });
    expect(calls).toBe(1);

    finish('done');
    await first;
  });

  it('clears the previous failure when a new attempt starts', async () => {
    await runPrMerge(refA, async () => { throw new Error('conflicts'); });
    expect(stateOf(refA)?.error).toBe('conflicts');

    let finish!: (v: string) => void;
    const retry = runPrMerge(refA, () => new Promise<string>((res) => { finish = res; }));
    expect(stateOf(refA)).toEqual({ localMerging: true, serverInFlight: null, error: null, errorCode: null });

    finish('done');
    await retry;
  });
});

describe('setError', () => {
  it('keeps a running merge running while recording an adjacent failure', () => {
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().setError(refA, 'could not start the conflict-resolution job');
    expect(stateOf(refA)).toEqual({ localMerging: true, serverInFlight: null, error: 'could not start the conflict-resolution job', errorCode: null });
  });

  it('drops the entry when the last error is dismissed and nothing is running', () => {
    usePrMergeStore.getState().setError(refA, 'boom');
    usePrMergeStore.getState().setError(refA, null);
    expect(stateOf(refA)).toBeUndefined();
  });
});

describe('usePrMerge', () => {
  it('reads as idle for a PR with no entry — including a branch with no PR yet', () => {
    // Views call this unconditionally, before they know whether the branch even
    // has a pull request (prNumber 0), so it must not need a guard at every site.
    const { result } = renderHook(() => usePrMerge({ serverId: null, projectId: '', prNumber: 0 }));
    expect(result.current).toEqual({ merging: false, mergedBy: null, error: null, errorCode: null });
  });

  it('reports the live state of the PR it was asked about', () => {
    usePrMergeStore.getState().begin(refA);
    expect(renderHook(() => usePrMerge(refA)).result.current).toEqual({ merging: true, mergedBy: null, error: null, errorCode: null });
    expect(renderHook(() => usePrMerge(refB)).result.current).toEqual({ merging: false, mergedBy: null, error: null, errorCode: null });
  });
});

describe('server-reported merges', () => {
  const inFlight = { userId: 'u2', userName: 'Alex', startedAt: 500 };

  it('marks a PR busy from the server even though we never clicked', () => {
    usePrMergeStore.getState().applyServerState(refA, inFlight);
    expect(viewOf(refA).merging).toBe(true);
    expect(viewOf(refA).mergedBy).toEqual({ userId: 'u2', userName: 'Alex' });
  });

  it('clears the busy state when the server says the merge ended', () => {
    usePrMergeStore.getState().applyServerState(refA, inFlight);
    usePrMergeStore.getState().applyServerState(refA, null);
    expect(viewOf(refA).merging).toBe(false);
    expect(stateOf(refA)).toBeUndefined(); // nothing left to remember
  });

  it('treats undefined as NO INFORMATION and leaves local state alone', () => {
    // A cockpit PR comes from the BE, which never sets the field. It must not
    // wipe the spinner of a merge we are genuinely running.
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().applyServerState(refA, undefined);
    expect(viewOf(refA).merging).toBe(true);
  });

  it('keeps our own optimistic spinner when the server has not echoed yet', () => {
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().applyServerState(refA, null);
    expect(viewOf(refA).merging).toBe(true);
  });

  it('keeps a local failure visible when the server clears the in-flight flag', () => {
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().settle(refA, 'Pull Request is not mergeable');
    usePrMergeStore.getState().applyServerState(refA, null);
    expect(viewOf(refA).error).toBe('Pull Request is not mergeable');
  });

  it('scopes server state to the PR it names', () => {
    usePrMergeStore.getState().applyServerState(refA, inFlight);
    expect(viewOf(refB).merging).toBe(false);
  });

  it('marks the PR busy so every surface disables its button', async () => {
    // Their merge gates our BUTTON — that is what the user actually runs into.
    // The request itself is gated by the server (409), not here: a stale local
    // flag must never be able to strand us. See "the server’s opinion" below.
    usePrMergeStore.getState().applyServerState(refA, inFlight);
    expect(viewOf(refA).merging).toBe(true);
    expect(viewOf(refA).mergedBy).toEqual({ userId: 'u2', userName: 'Alex' });
  });
});

describe('the server’s opinion is only ever changed by the server', () => {
  const theirs = { userId: 'u2', userName: 'Alex', startedAt: 900 };

  it('does not invent a release when OUR request died without a response', () => {
    // A merge can run 75s server-side. If our connection drops at 60s, `fetch`
    // rejects with a TypeError and we hold NO response — so we have learned
    // nothing about whether the server is still merging. Clearing its flag here
    // would re-enable the button and assert a failure for a merge that is very
    // likely still running, and may yet succeed.
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().applyServerState(refA, { userId: 'me', userName: 'Me', startedAt: 500 });
    usePrMergeStore.getState().settle(refA, 'Failed to fetch');

    expect(viewOf(refA).merging).toBe(true); // still busy — the server never said otherwise
    expect(viewOf(refA).error).toBe('Failed to fetch');
  });

  it('does not wipe somebody else’s claim with our own late failure', () => {
    // Our merge fails, the server releases, B claims 200ms later, and B's claim
    // event beats our own delayed HTTP 400 back to us. The two streams are
    // independent, so "their claim event will re-mark it" cannot be assumed.
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().applyServerState(refA, theirs); // B's claim lands first
    usePrMergeStore.getState().settle(refA, 'Pull Request is not mergeable');

    expect(viewOf(refA).mergedBy).toEqual({ userId: 'u2', userName: 'Alex' });
    expect(viewOf(refA).merging).toBe(true);
  });

  it('never lets a stale server flag strand the user, because begin gates on OUR merge only', () => {
    // The server is the real authority — it refuses a concurrent merge with 409.
    // Gating locally on somebody else's flag as well would mean a lost release
    // event could refuse every retry until the next poll.
    usePrMergeStore.getState().applyServerState(refA, theirs);
    expect(usePrMergeStore.getState().begin(refA)).toBe(true);
  });

  it('still refuses a second merge while OUR OWN request is in flight', () => {
    usePrMergeStore.getState().begin(refA);
    expect(usePrMergeStore.getState().begin(refA)).toBe(false);
  });

  it('clears our merge on success and leaves nothing behind when the server agrees', () => {
    usePrMergeStore.getState().begin(refA);
    usePrMergeStore.getState().settle(refA, null);
    expect(usePrMergeStore.getState().merges.get(prMergeKey(refA))).toBeUndefined();
  });
});
