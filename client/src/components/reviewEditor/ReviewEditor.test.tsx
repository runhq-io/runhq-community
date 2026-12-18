// @vitest-environment jsdom
import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ReviewEditor } from './ReviewEditor';
import { parsePatch } from '../diff/parsePatch';
import { anchorAuditIssues } from '../diff/auditAnchoring';
import type { PrAuditIssue } from '@runhq/server-protocol';

const PATCH = [
  'diff --git a/src/billing/fees.ts b/src/billing/fees.ts',
  'index 111..222 100644',
  '--- a/src/billing/fees.ts',
  '+++ b/src/billing/fees.ts',
  '@@ -1,4 +1,4 @@',
  ' export function fee(amount: number) {',
  '-  const feeRate = 0.05;',
  '+  const feeRate = 0.5;',
  '   return amount * feeRate;',
  ' }',
  '@@ -20,2 +20,3 @@',
  ' const tail = 1;',
  '+const extra = 2;',
  'diff --git a/src/ledger/post.ts b/src/ledger/post.ts',
  'index 333..444 100644',
  '--- a/src/ledger/post.ts',
  '+++ b/src/ledger/post.ts',
  '@@ -7,3 +7,3 @@',
  ' function post() {',
  '-  return debit();',
  '+  return credit();',
  ' }',
  'diff --git a/README.md b/README.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/README.md',
  '@@ -0,0 +1,1 @@',
  '+# Hello',
].join('\n');

const files = parsePatch(PATCH);

const issue = (over: Partial<PrAuditIssue> = {}): PrAuditIssue =>
  ({
    severity: 'critical',
    title: 'Fee rate inflated 10x',
    detail: 'feeRate went from 0.05 to 0.5.',
    file: 'src/billing/fees.ts',
    line: 2,
    ...over,
  }) as PrAuditIssue;

function renderEditor(over: Partial<React.ComponentProps<typeof ReviewEditor>> = {}) {
  const props = {
    files,
    anchored: [],
    reviewKey: 'pr:312',
    ...over,
  };
  return render(<ReviewEditor {...props} />);
}

/**
 * All text rendered in the code surface. Syntax highlighting and the word diff
 * both split a line across many elements, so a whole-string query can't find it
 * — the rendered TEXT is what matters, not how many spans carry it.
 */
const codeText = () => screen.getByRole('table').textContent ?? '';

/** The explorer's row button for a file (by basename). */
const explorerFile = (name: string) =>
  within(screen.getByRole('navigation', { name: 'Changed files' })).getByText(name);

beforeAll(() => {
  // jsdom implements neither; both are called on scroll-to-file/line.
  Element.prototype.scrollIntoView = vi.fn();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  }) as typeof window.requestAnimationFrame;
});

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('ReviewEditor — opening files', () => {
  it('lists every changed file in the explorer', () => {
    renderEditor();
    expect(explorerFile('fees.ts')).toBeTruthy();
    expect(explorerFile('post.ts')).toBeTruthy();
    expect(explorerFile('README.md')).toBeTruthy();
  });

  it('shows a placeholder until a file is chosen', () => {
    renderEditor();
    expect(screen.getByText('Select a file to review')).toBeTruthy();
  });

  it('opens the clicked file and renders its changed lines', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    expect(codeText()).toContain('const feeRate = 0.5;');
    expect(screen.queryByText('Select a file to review')).toBeNull();
  });

  it('replaces the preview tab on a second single click', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(explorerFile('post.ts'));
    const strip = screen.getByRole('tablist', { name: 'Open files' });
    expect(within(strip).getAllByRole('tab')).toHaveLength(1);
    expect(within(strip).getByRole('tab').textContent).toContain('post.ts');
  });

  it('keeps a double-clicked (pinned) tab when another file is previewed', () => {
    renderEditor();
    fireEvent.doubleClick(explorerFile('fees.ts'));
    fireEvent.click(explorerFile('post.ts'));
    const tabs = within(screen.getByRole('tablist', { name: 'Open files' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['fees.ts', 'post.ts']);
  });

  it('closes a tab from the strip', () => {
    renderEditor();
    fireEvent.doubleClick(explorerFile('fees.ts'));
    fireEvent.click(screen.getByLabelText('Close src/billing/fees.ts'));
    expect(screen.getByText('Select a file to review')).toBeTruthy();
  });

  it('renders the empty state when the diff has no files', () => {
    renderEditor({ files: [] });
    expect(screen.getByText('No file changes.')).toBeTruthy();
  });
});

describe('ReviewEditor — layout', () => {
  it('defaults to side by side, showing old and new content in one row', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    // Both sides of the replacement are on screen simultaneously.
    const text = codeText();
    expect(text).toContain('const feeRate = 0.05;');
    expect(text).toContain('const feeRate = 0.5;');
    expect(screen.getByText('Side by side')).toBeTruthy();
  });

  it('switches to the inline layout and remembers the choice', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByLabelText('Inline'));
    expect(screen.getByText('Inline')).toBeTruthy();
    expect(localStorage.getItem('runhq:review-editor:layout')).toBe('unified');
  });

  it('marks the exact characters that changed within a paired line', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    // `0.05` → `0.5`: the word diff isolates the differing numeric token, so
    // "05" and "5" are their own elements rather than part of the whole line.
    const marks = document.querySelectorAll('[class*="bg-rose-400/35"], [class*="bg-emerald-400/35"]');
    expect(marks.length).toBeGreaterThan(0);
    expect([...marks].map((m) => m.textContent)).toContain('05');
  });

  it('shows a message instead of an empty grid for a file with no content changes', () => {
    const binary = parsePatch(
      ['diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ'].join('\n'),
    );
    renderEditor({ files: binary });
    fireEvent.click(explorerFile('img.png'));
    expect(screen.getByText('Binary file — not shown.')).toBeTruthy();
  });
});

describe('ReviewEditor — sign-off', () => {
  it('records a file as reviewed and reflects it in the progress counter', () => {
    renderEditor();
    expect(screen.getByText('0/3 files reviewed')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    expect(screen.getByText('1/3 files reviewed')).toBeTruthy();
  });

  it('persists sign-off stamped with the file’s content revision', () => {
    renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    const stored = JSON.parse(localStorage.getItem('runhq:review-editor:v2:pr:312')!);
    expect(Object.keys(stored.files)).toEqual(['src/billing/fees.ts']);
    expect(stored.files['src/billing/fees.ts']).toMatch(/^[0-9a-f]{16}$/);
  });

  it('restores sign-off when the same revision is reopened', () => {
    const { unmount } = renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    unmount();
    renderEditor();
    expect(screen.getByText('1/3 files reviewed')).toBeTruthy();
  });

  it('DISCARDS sign-off for a file a later push rewrote', () => {
    const { unmount } = renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    fireEvent.click(screen.getByLabelText('Mark src/ledger/post.ts reviewed'));
    expect(screen.getByText('2/3 files reviewed')).toBeTruthy();
    unmount();

    // A force-push rewrote fees.ts only. Its sign-off must go; post.ts keeps its.
    const rewritten = parsePatch(PATCH.replace('const feeRate = 0.5;', 'const feeRate = 0.9;'));
    renderEditor({ files: rewritten });
    expect(screen.getByText('1/3 files reviewed')).toBeTruthy();
    expect(screen.getByLabelText('Mark src/billing/fees.ts reviewed')).toBeTruthy();
    expect(screen.getByLabelText('Mark src/ledger/post.ts not reviewed')).toBeTruthy();
  });

  it('un-marks a file when the check is pressed again', () => {
    renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts not reviewed'));
    expect(screen.getByText('0/3 files reviewed')).toBeTruthy();
  });

  it('warns that progress is session-only when storage refuses writes', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    expect(screen.getByText('1 not saved')).toBeTruthy();
  });

  it('KEEPS warning about an unsaved tick after a later file saves fine', () => {
    // A single boolean reflected only the last toggle, so ticking a normal file
    // cleared the warning while the unsaved tick stayed visibly checked.
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    setItem.mockImplementationOnce(() => {
      throw new DOMException('QuotaExceededError');
    });
    renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    expect(screen.getByText('1 not saved')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Mark src/ledger/post.ts reviewed'));
    expect(screen.getByText('1 not saved')).toBeTruthy();
  });

  it('warns when a REMOVAL fails to reach storage, not just an add', () => {
    // Un-ticking rewrites the remaining record. If that write fails the file is
    // still stored as reviewed, and comes back checked after a reload — so
    // reporting it as settled would be the same lie in the other direction.
    renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    expect(screen.queryByText(/not saved/)).toBeNull();

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts not reviewed'));
    expect(screen.getByText('1 not saved')).toBeTruthy();
  });

  it('never counts a file the diff no longer contains', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    const { rerender } = renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/ledger/post.ts reviewed'));
    expect(screen.getByText('1 not saved')).toBeTruthy();

    // A refreshed diff that no longer touches post.ts.
    const without = parsePatch(
      [
        'diff --git a/src/billing/fees.ts b/src/billing/fees.ts',
        'index 111..222 100644',
        '--- a/src/billing/fees.ts',
        '+++ b/src/billing/fees.ts',
        '@@ -1,2 +1,2 @@',
        ' keep',
        '+only this one now',
      ].join('\n'),
    );
    rerender(<ReviewEditor files={without} anchored={[]} reviewKey="pr:312" />);
    expect(screen.queryByText(/not saved/)).toBeNull();
  });

  it('clears the warning when the unsaved file is un-ticked', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    renderEditor();
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts reviewed'));
    fireEvent.click(screen.getByLabelText('Mark src/billing/fees.ts not reviewed'));
    expect(screen.queryByText(/not saved/)).toBeNull();
  });
});

describe('ReviewEditor — audit findings', () => {
  const anchored = () =>
    anchorAuditIssues(files, [
      issue(),
      issue({ title: 'Refers to a file outside this diff', file: 'gone.ts', line: 1 }),
    ]);

  it('shows no Problems panel at all when there is no audit', () => {
    renderEditor();
    expect(screen.queryByRole('region', { name: 'Audit findings' })).toBeNull();
  });

  it('lists every finding, including one whose file is not in the diff', () => {
    renderEditor({ anchored: anchored() });
    const panel = screen.getByRole('region', { name: 'Audit findings' });
    expect(within(panel).getAllByRole('button')).toHaveLength(2);
    expect(within(panel).getByText(/not in this diff/)).toBeTruthy();
  });

  it('opens the finding’s file when it is selected', () => {
    renderEditor({ anchored: anchored() });
    const panel = screen.getByRole('region', { name: 'Audit findings' });
    fireEvent.click(within(panel).getAllByRole('button')[0]);
    const strip = screen.getByRole('tablist', { name: 'Open files' });
    expect(within(strip).getByRole('tab').textContent).toContain('fees.ts');
  });

  it('cannot select a finding that has no file in this diff', () => {
    renderEditor({ anchored: anchored() });
    const panel = screen.getByRole('region', { name: 'Audit findings' });
    expect(within(panel).getAllByRole('button')[1]).toHaveProperty('disabled', true);
  });

  it('renders the finding inline against its line in the code', () => {
    renderEditor({ anchored: anchored() });
    fireEvent.click(explorerFile('fees.ts'));
    // Once in the Problems list, once anchored against the line it refers to.
    expect(screen.getAllByText('Fee rate inflated 10x')).toHaveLength(2);
    // The unanchorable finding stays in the list only.
    expect(screen.getAllByText('Refers to a file outside this diff')).toHaveLength(1);
    expect(screen.getByText('feeRate went from 0.05 to 0.5.')).toBeTruthy();
  });
});

describe('ReviewEditor — whole file', () => {
  const WHOLE = [
    'export function fee(amount: number) {',
    '  const feeRate = 0.5;',
    '  return amount * feeRate;',
    '}',
    'const untouched = true;',
  ].join('\n');

  const withBlob = (over: Partial<React.ComponentProps<typeof ReviewEditor>> = {}) =>
    renderEditor({
      contentRef: 'abc123',
      fetchBlob: vi.fn(async (ref: string, path: string) => ({
        ref, sha: ref, path, content: WHOLE, size: WHOLE.length, isBinary: false, tooLarge: false,
      })),
      ...over,
    });

  it('offers no whole-file option when there is no revision to read', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    expect(screen.queryByText('Whole file')).toBeNull();
  });

  it('shows the ENTIRE file, including lines the diff never mentions', async () => {
    withBlob();
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() => expect(codeText()).toContain('const untouched = true;'));
    // …and the line the change actually made.
    expect(codeText()).toContain('const feeRate = 0.5;');
  });

  it('reads the file at the revision it was given', async () => {
    const fetchBlob = vi.fn(async (ref: string, path: string) => ({
      ref, sha: ref, path, content: WHOLE, size: WHOLE.length, isBinary: false, tooLarge: false,
    }));
    withBlob({ fetchBlob });
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() => expect(fetchBlob).toHaveBeenCalledWith('abc123', 'src/billing/fees.ts'));
  });

  it('marks the lines the change touched', async () => {
    withBlob();
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() => expect(codeText()).toContain('const untouched'));
    const rows = within(screen.getByRole('table')).getAllByRole('row');
    // The patch adds `const feeRate = 0.5;` at new-side line 2.
    expect(rows[1].className).toContain('emerald');
    expect(rows[4].className).not.toContain('emerald');
  });

  it('hides the diff-only controls while showing a whole file', async () => {
    withBlob();
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() => expect(codeText()).toContain('const untouched'));
    expect(screen.queryByLabelText('Side by side')).toBeNull();
    expect(screen.queryByLabelText('Next change')).toBeNull();
  });

  it('goes back to the changes', async () => {
    withBlob();
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() => expect(codeText()).toContain('const untouched'));
    fireEvent.click(screen.getByText('Changes'));
    expect(codeText()).not.toContain('const untouched');
    expect(screen.getByLabelText('Side by side')).toBeTruthy();
  });

  it('explains, rather than falling back to the diff, when the revision is missing', async () => {
    // The common case after a squash-merge: the PR head is not in this checkout.
    withBlob({ fetchBlob: vi.fn().mockRejectedValue(new Error('Unknown ref: abc123')) });
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() =>
      expect(screen.getByText('Couldn’t read this file at that revision')).toBeTruthy(),
    );
    expect(screen.getByText('Unknown ref: abc123')).toBeTruthy();
    expect(screen.getByText(/Code tab reads any branch/)).toBeTruthy();
  });

  it('RETRIES the read when Retry is pressed, rather than spinning forever', async () => {
    const fetchBlob = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({
        ref: 'abc123',
        sha: 'abc123',
        path: 'src/billing/fees.ts',
        content: WHOLE,
        size: WHOLE.length,
        isBinary: false,
        tooLarge: false,
      });
    withBlob({ fetchBlob });
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() =>
      expect(screen.getByText('Couldn’t read this file at that revision')).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    // A second request must actually go out, and its result must render.
    await waitFor(() => expect(fetchBlob).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(codeText()).toContain('const untouched = true;'));
  });

  it('never shows one revision’s content under another revision’s name', async () => {
    // A slow read for the old head must not land in the cache once the head has
    // moved: the cache is keyed by revision AND path, not path alone.
    let resolveOld: (b: unknown) => void = () => {};
    const fetchBlob = vi.fn((ref: string) =>
      ref === 'OLD'
        ? new Promise((r) => { resolveOld = r; })
        : Promise.resolve({
            ref, sha: ref, path: 'src/billing/fees.ts',
            content: 'NEW CONTENT\n', size: 12, isBinary: false, tooLarge: false,
          }),
    );
    const { rerender } = renderEditor({ contentRef: 'OLD', fetchBlob: fetchBlob as never });
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));

    // The head moves while the OLD read is still in flight.
    rerender(
      <ReviewEditor files={files} anchored={[]} reviewKey="pr:312" contentRef="NEW" fetchBlob={fetchBlob as never} />,
    );
    await waitFor(() => expect(codeText()).toContain('NEW CONTENT'));

    // The stale response arrives last and must be ignored.
    resolveOld({
      ref: 'OLD', sha: 'OLD', path: 'src/billing/fees.ts',
      content: 'STALE CONTENT\n', size: 14, isBinary: false, tooLarge: false,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(codeText()).toContain('NEW CONTENT');
    expect(codeText()).not.toContain('STALE CONTENT');
  });

  it('does not offer whole-file for a DELETED file, which cannot exist at that revision', () => {
    const deleted = parsePatch(
      [
        'diff --git a/src/old.ts b/src/old.ts',
        'deleted file mode 100644',
        'index 111..000',
        '--- a/src/old.ts',
        '+++ /dev/null',
        '@@ -1,1 +0,0 @@',
        '-gone',
      ].join('\n'),
    );
    withBlob({ files: deleted });
    fireEvent.click(explorerFile('old.ts'));
    expect(screen.queryByText('Whole file')).toBeNull();
    // …and the diff controls stay available.
    expect(screen.getByLabelText('Side by side')).toBeTruthy();
  });

  it('offers a way back to the changes from the failure', async () => {
    withBlob({ fetchBlob: vi.fn().mockRejectedValue(new Error('nope')) });
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.click(screen.getByText('Whole file'));
    await waitFor(() => expect(screen.getByText('Show changes')).toBeTruthy());
    fireEvent.click(screen.getByText('Show changes'));
    expect(screen.getByLabelText('Side by side')).toBeTruthy();
  });
});

describe('ReviewEditor — keyboard', () => {
  it('opens quick open on Cmd/Ctrl+P and picks a file', () => {
    renderEditor();
    fireEvent.keyDown(screen.getByTestId('review-editor'), { key: 'p', ctrlKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Go to file' });
    fireEvent.change(within(dialog).getByLabelText('Go to changed file'), {
      target: { value: 'post' },
    });
    fireEvent.keyDown(within(dialog).getByLabelText('Go to changed file'), { key: 'Enter' });
    const strip = screen.getByRole('tablist', { name: 'Open files' });
    expect(within(strip).getByRole('tab').textContent).toContain('post.ts');
  });

  it('closes quick open on Escape', () => {
    renderEditor();
    fireEvent.keyDown(screen.getByTestId('review-editor'), { key: 'p', metaKey: true });
    fireEvent.keyDown(screen.getByLabelText('Go to changed file'), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Go to file' })).toBeNull();
  });

  it('signs the active file off and moves to the next unreviewed one', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.keyDown(screen.getByTestId('review-editor'), { key: 'Enter', ctrlKey: true });
    expect(screen.getByText('1/3 files reviewed')).toBeTruthy();
    // Advanced to the next file that still needs reviewing.
    const strip = screen.getByRole('tablist', { name: 'Open files' });
    const active = within(strip)
      .getAllByRole('tab')
      .find((t) => t.getAttribute('aria-selected') === 'true');
    expect(active?.textContent).toContain('post.ts');
  });

  it('does not jump away when Cmd/Ctrl+Enter UN-marks a file', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    const root = screen.getByTestId('review-editor');
    fireEvent.keyDown(root, { key: 'Enter', ctrlKey: true });
    // Back on the file, then un-mark it: the selection must stay put.
    fireEvent.click(explorerFile('fees.ts'));
    fireEvent.keyDown(root, { key: 'Enter', ctrlKey: true });
    expect(screen.getByText('0/3 files reviewed')).toBeTruthy();
    const active = within(screen.getByRole('tablist', { name: 'Open files' }))
      .getAllByRole('tab')
      .find((t) => t.getAttribute('aria-selected') === 'true');
    expect(active?.textContent).toContain('fees.ts');
  });

  it('steps through changes without throwing when a file has several hunks', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    const root = screen.getByTestId('review-editor');
    fireEvent.keyDown(root, { key: 'ArrowDown', altKey: true });
    fireEvent.keyDown(root, { key: 'ArrowUp', altKey: true });
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });
});

describe('ReviewEditor — read only', () => {
  it('never renders an editable surface for the code itself', () => {
    renderEditor();
    fireEvent.click(explorerFile('fees.ts'));
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.querySelector('[contenteditable="true"]')).toBeNull();
    // The only input in the workspace belongs to quick open, which is closed.
    expect(document.querySelector('input')).toBeNull();
  });
});
