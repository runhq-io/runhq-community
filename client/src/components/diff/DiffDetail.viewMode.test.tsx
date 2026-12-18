// @vitest-environment jsdom
/**
 * The Diff ⇄ Editor switch on the review surface, and the lazy boundary behind
 * it. The editor arrives as a separate chunk, so these tests wait for the
 * dynamic import to resolve rather than asserting synchronously.
 */
import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { RepoCommitDiff } from '@runhq/server-protocol';
import { DiffDetail } from './DiffDetail';

const DIFF: RepoCommitDiff = {
  sha: 'abc',
  files: [{ path: 'src/app.ts', added: 1, deleted: 1 }],
  patch: [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1..2 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new',
  ].join('\n'),
};

const renderDetail = (loadKey = 'commit:abc') =>
  render(
    <DiffDetail title={<span>my commit</span>} loadKey={loadKey} load={vi.fn().mockResolvedValue(DIFF)} />,
  );

/**
 * The editor is a REAL dynamic import here, not a state flip — transforming and
 * evaluating that chunk can comfortably outlast RTL's 1s default whenever the
 * run has other suites competing for the box's cores. Waiting on a module load
 * with a state-update deadline turns a working lazy boundary into a red test,
 * so these waits are sized for what they are actually waiting on.
 */
const CHUNK_LOAD_TIMEOUT = 15_000;
const waitForEditor = () =>
  waitFor(() => expect(screen.getByTestId('review-editor')).toBeTruthy(), { timeout: CHUNK_LOAD_TIMEOUT });

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  localStorage.clear();
});

describe('DiffDetail — review surface switch', () => {
  it('starts on the unified diff, so the editor chunk is never fetched by default', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    expect(screen.getByLabelText('Unified diff').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText('Review editor').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('review-editor')).toBeNull();
  });

  it('loads and shows the review editor when the reviewer switches to it', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Review editor'));
    await waitForEditor();
    // The workspace's own surfaces are present…
    expect(screen.getByRole('navigation', { name: 'Changed files' })).toBeTruthy();
    expect(screen.getByText('0/1 files reviewed')).toBeTruthy();
  });

  it('hides the diff view’s own file column so there is only one explorer', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText('Files changed')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Review editor'));
    await waitForEditor();
    expect(screen.queryByText('Files changed')).toBeNull();
  });

  it('remembers the chosen surface for the next diff', async () => {
    const first = renderDetail();
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Review editor'));
    await waitForEditor();
    expect(localStorage.getItem('runhq:diff-view-mode')).toBe('editor');

    first.unmount();
    renderDetail('pr:7');
    await waitForEditor();
  });

  it('switches back to the unified diff', async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Review editor'));
    await waitForEditor();
    fireEvent.click(screen.getByLabelText('Unified diff'));
    await waitFor(() => expect(screen.queryByTestId('review-editor')).toBeNull(), { timeout: CHUNK_LOAD_TIMEOUT });
    expect(screen.getByText('Files changed')).toBeTruthy();
    expect(localStorage.getItem('runhq:diff-view-mode')).toBe('diff');
  });

  it('refreshes in place when the head moves, keeping the editor mounted', async () => {
    // A force-push must reload the patch — but dropping to the loading screen
    // would unmount the review editor and take the reviewer's open tabs,
    // active file and view mode with it.
    const load = vi.fn().mockResolvedValue(DIFF);
    const { rerender } = render(
      <DiffDetail title={<span>t</span>} loadKey="pr:7" load={load} contentRef="HEAD1" />,
    );
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Review editor'));
    await waitForEditor();

    rerender(<DiffDetail title={<span>t</span>} loadKey="pr:7" load={load} contentRef="HEAD2" />);
    // The refetch happened…
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    // …and the editor never went away.
    expect(screen.getByTestId('review-editor')).toBeTruthy();
    expect(screen.queryByText('Loading changes…')).toBeNull();
  });

  it('NEVER shows one review’s diff under another review’s identity', async () => {
    // Retaining the loaded diff across a refresh must not retain it across a
    // change of review: PR 7's hunks beneath PR 8's title would let a reviewer
    // sign off PR 7's file against PR 8's record.
    const DIFF8: RepoCommitDiff = {
      sha: 'def',
      files: [{ path: 'src/other.ts', added: 1, deleted: 0 }],
      patch: [
        'diff --git a/src/other.ts b/src/other.ts',
        '--- a/src/other.ts',
        '+++ b/src/other.ts',
        '@@ -1,1 +1,1 @@',
        '+eight',
      ].join('\n'),
    };
    let release: (d: RepoCommitDiff) => void = () => {};
    const load = vi
      .fn()
      .mockResolvedValueOnce(DIFF)
      .mockImplementationOnce(() => new Promise((r) => { release = r; }));

    const { rerender } = render(
      <DiffDetail title={<span>seven</span>} loadKey="pr:7" load={load} contentRef="H7" />,
    );
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());

    // Switch to PR 8, whose load is still in flight.
    rerender(<DiffDetail title={<span>eight</span>} loadKey="pr:8" load={load} contentRef="H8" />);
    // PR 7's file must be gone the moment the review changes.
    expect(screen.queryByText('src/app.ts')).toBeNull();
    expect(screen.getByText('Loading changes…')).toBeTruthy();

    release(DIFF8);
    await waitFor(() => expect(screen.getByText('src/other.ts')).toBeTruthy());
  });

  it('keeps the switch usable while the diff is still loading', () => {
    render(
      <DiffDetail title={<span>t</span>} loadKey="commit:abc" load={() => new Promise(() => {})} />,
    );
    expect(screen.getByLabelText('Review editor')).toBeTruthy();
  });
});
