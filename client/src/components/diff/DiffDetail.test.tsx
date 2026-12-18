// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import type { RepoCommitDiff, PrAudit } from '@runhq/server-protocol';
import { DiffDetail } from './DiffDetail';

const DIFF: RepoCommitDiff = {
  sha: 'abc',
  files: [
    { path: 'src/app.ts', added: 1, deleted: 1 },
    { path: 'README.md', added: 3, deleted: 0 },
  ],
  patch: [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1..2 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new',
    'diff --git a/README.md b/README.md',
    'index 3..4 100644',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,0 +1,3 @@',
    '+one',
    '+two',
    '+three',
  ].join('\n'),
};

describe('DiffDetail', () => {
  it('loads and renders the diff with a files-changed summary', async () => {
    const load = vi.fn().mockResolvedValue(DIFF);
    render(<DiffDetail title={<span>my commit</span>} loadKey="commit:abc" load={load} onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    // README.md appears in both the changed-files explorer and the diff header.
    expect(screen.getAllByText('README.md').length).toBeGreaterThan(0);
    // "2 files changed" + total +4 −1. (+4 is unique to the summary; −1 also
    // appears as the per-file app.ts badge, so assert it appears at least once.)
    expect(screen.getByText(/2 files changed/i)).toBeTruthy();
    expect(screen.getByText('+4')).toBeTruthy();
    expect(screen.getAllByText('−1').length).toBeGreaterThan(0);
  });

  it('renders the provided title node', async () => {
    const load = vi.fn().mockResolvedValue(DIFF);
    render(<DiffDetail title={<span>feat: do a thing</span>} loadKey="commit:abc" load={load} onBack={() => {}} />);
    expect(screen.getByText('feat: do a thing')).toBeTruthy();
  });

  it('calls onBack when the Back control is clicked', async () => {
    const onBack = vi.fn();
    render(<DiffDetail title={<span>t</span>} loadKey="commit:abc" load={vi.fn().mockResolvedValue(DIFF)} onBack={onBack} />);
    fireEvent.click(screen.getByRole('button', { name: /back/i }));
    expect(onBack).toHaveBeenCalled();
  });

  it('shows an error with Retry when load fails, then recovers', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(DIFF);
    render(<DiffDetail title={<span>t</span>} loadKey="commit:abc" load={load} onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText(/couldn.t load/i)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
  });

  it('shows an empty state when the diff has no changes', async () => {
    const load = vi.fn().mockResolvedValue({ sha: 'x', files: [], patch: '' } as RepoCommitDiff);
    render(<DiffDetail title={<span>t</span>} loadKey="commit:abc" load={load} onBack={() => {}} />);
    await waitFor(() => expect(screen.getByText(/no file changes/i)).toBeTruthy());
    // No explorer when there is nothing to explore.
    expect(screen.queryByLabelText('Changed files')).toBeNull();
  });

  it('renders a changed-files explorer with directory grouping', async () => {
    const load = vi.fn().mockResolvedValue(DIFF);
    render(<DiffDetail title={<span>t</span>} loadKey="commit:abc" load={load} onBack={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Changed files')).toBeTruthy());
    const nav = screen.getByLabelText('Changed files');
    // src/app.ts groups under a "src" directory; README.md is a root leaf.
    expect(within(nav).getByText('src')).toBeTruthy();
    expect(within(nav).getByText('app.ts')).toBeTruthy();
    expect(within(nav).getByText('README.md')).toBeTruthy();
  });

  it('scrolls the matching diff block into view when an explorer file is clicked', async () => {
    const scrollIntoView = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const load = vi.fn().mockResolvedValue(DIFF);
    render(<DiffDetail title={<span>t</span>} loadKey="commit:abc" load={load} onBack={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Changed files')).toBeTruthy());
    const nav = screen.getByLabelText('Changed files');
    fireEvent.click(within(nav).getByText('README.md'));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
  });

  it('collapsing a directory hides its files in the explorer', async () => {
    const load = vi.fn().mockResolvedValue(DIFF);
    render(<DiffDetail title={<span>t</span>} loadKey="commit:abc" load={load} onBack={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('Changed files')).toBeTruthy());
    const nav = screen.getByLabelText('Changed files');
    fireEvent.click(within(nav).getByText('src'));
    expect(within(nav).queryByText('app.ts')).toBeNull();
    // ...and toggles back open.
    fireEvent.click(within(nav).getByText('src'));
    expect(within(nav).getByText('app.ts')).toBeTruthy();
  });

  const auditFixture: PrAudit = {
    id: 'a1', projectId: 'p1', prNumber: 7, status: 'completed', verdict: 'fail',
    summary: 'Two edge cases need handling.',
    issues: [{ severity: 'major', title: 'Null deref', detail: 'token may be null', file: 'src/app.ts', line: 2 }],
    error: null, trigger: 'auto', jobId: null, headRef: null, model: 'm', createdAt: 0, updatedAt: 0,
  };

  it('renders the audit summary panel and issue list when the report is open', async () => {
    render(<DiffDetail title="t" loadKey="pr:7" load={() => Promise.resolve(DIFF)} onBack={() => {}} audit={auditFixture} auditOpen />);
    expect(await screen.findByText('Two edge cases need handling.')).toBeTruthy();
    expect(screen.getAllByText('Null deref').length).toBeGreaterThan(0);
  });

  it('hides the report panel when closed, but keeps the on-diff annotations', async () => {
    // The audit badge (rendered by the caller) is the single toggle, so the panel
    // is purely controlled by `auditOpen`. Closed = no summary panel…
    const { rerender } = render(
      <DiffDetail title="t" loadKey="pr:7" load={() => Promise.resolve(DIFF)} onBack={() => {}} audit={auditFixture} auditOpen={false} />,
    );
    // …but the inline annotations still anchor into the diff.
    await waitFor(() => expect(screen.getAllByText('Null deref').length).toBeGreaterThan(0));
    expect(screen.queryByText('Two edge cases need handling.')).toBeNull();

    // Opening the report reveals the summary panel.
    rerender(
      <DiffDetail title="t" loadKey="pr:7" load={() => Promise.resolve(DIFF)} onBack={() => {}} audit={auditFixture} auditOpen />,
    );
    expect(await screen.findByText('Two edge cases need handling.')).toBeTruthy();
  });

  // The fetch is keyed on `loadKey`, never on `load`'s identity. Callers pass
  // `load` as an inline closure, so it is a new function on every parent render;
  // keying the effect on it re-fetched the diff (and flashed the spinner) every
  // time anything unrelated re-rendered the Git tab.
  it('does not refetch when re-rendered with a new load closure for the same diff', async () => {
    const fetchDiff = vi.fn().mockResolvedValue(DIFF);
    const view = () => (
      <DiffDetail title="t" loadKey="pr:312" load={() => fetchDiff()} onBack={() => {}} />
    );
    const { rerender } = render(view());
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    expect(fetchDiff).toHaveBeenCalledTimes(1);

    rerender(view()); // same diff, brand-new closure — an unrelated parent re-render

    expect(fetchDiff).toHaveBeenCalledTimes(1);
    expect(screen.getByText('src/app.ts')).toBeTruthy(); // never went back to a spinner
  });

  it('refetches when loadKey changes (a different PR/commit was selected)', async () => {
    const fetchDiff = vi.fn().mockResolvedValue(DIFF);
    const { rerender } = render(
      <DiffDetail title="t" loadKey="pr:312" load={() => fetchDiff('a')} onBack={() => {}} />,
    );
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    expect(fetchDiff).toHaveBeenCalledTimes(1);

    rerender(<DiffDetail title="t" loadKey="pr:313" load={() => fetchDiff('b')} onBack={() => {}} />);

    await waitFor(() => expect(fetchDiff).toHaveBeenCalledTimes(2));
    // The fetch runs the closure from the render it fires on, not a stale one.
    expect(fetchDiff).toHaveBeenLastCalledWith('b');
  });

  it('omits the Back control when no onBack is provided', async () => {
    render(<DiffDetail title="t" loadKey="pr:7" load={() => Promise.resolve(DIFF)} audit={auditFixture} />);
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /back/i })).toBeNull();
  });
});
