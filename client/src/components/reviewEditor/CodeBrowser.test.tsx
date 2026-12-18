// @vitest-environment jsdom
/**
 * The repository file browser — reading whole files at a revision, which is
 * what a diff structurally cannot show once a pull request has merged.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { RepoBlob, RepoTreeEntry } from '@runhq/server-protocol';
import { CodeBrowser } from './CodeBrowser';

const FEES = 'export class FeeEngine {\n  private readonly feeRate = 0.05;\n}\n';
const POST = 'export function post() {}\n';

/** Directory listings per `${ref}:${dir}`. */
const TREES: Record<string, RepoTreeEntry[]> = {
  'main:': [
    { name: 'src', path: 'src', type: 'dir', size: null },
    { name: 'README.md', path: 'README.md', type: 'file', size: 8 },
  ],
  'main:src': [
    { name: 'billing', path: 'src/billing', type: 'dir', size: null },
    { name: 'post.ts', path: 'src/post.ts', type: 'file', size: POST.length },
  ],
  'main:src/billing': [
    { name: 'fees.ts', path: 'src/billing/fees.ts', type: 'file', size: FEES.length },
  ],
  'feature:': [{ name: 'only-here.ts', path: 'only-here.ts', type: 'file', size: 3 }],
};

const BLOBS: Record<string, string> = {
  'main:src/billing/fees.ts': FEES,
  'main:src/post.ts': POST,
  'main:README.md': '# Hello\n',
};

function makeProps(over: Partial<React.ComponentProps<typeof CodeBrowser>> = {}) {
  return {
    gitRef: 'main',
    branches: ['main', 'feature'],
    onChangeRef: vi.fn(),
    fetchTree: vi.fn(async (ref: string, path: string) => ({
      entries: TREES[`${ref}:${path}`] ?? [],
    })),
    fetchBlob: vi.fn(
      async (ref: string, path: string): Promise<RepoBlob> => ({
        ref,
        sha: 'sha1',
        path,
        content: BLOBS[`${ref}:${path}`] ?? '',
        size: (BLOBS[`${ref}:${path}`] ?? '').length,
        isBinary: false,
        tooLarge: false,
      }),
    ),
    fetchPaths: vi.fn(async () => ({ paths: Object.keys(BLOBS).map((k) => k.split(':')[1]) })),
    ...over,
  };
}

const tree = () => screen.getByRole('navigation', { name: 'Repository files' });

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('CodeBrowser — the tree', () => {
  it('lists the repository root at the given ref', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    expect(within(tree()).getByText('README.md')).toBeTruthy();
  });

  it('fetches a directory only when it is opened', async () => {
    const props = makeProps();
    render(<CodeBrowser {...props} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    expect(props.fetchTree).toHaveBeenCalledTimes(1);

    fireEvent.click(within(tree()).getByText('src'));
    await waitFor(() => expect(within(tree()).getByText('post.ts')).toBeTruthy());
    expect(props.fetchTree).toHaveBeenCalledWith('main', 'src');
  });

  it('expands nested directories', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('src'));
    await waitFor(() => expect(within(tree()).getByText('billing')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('billing'));
    await waitFor(() => expect(within(tree()).getByText('fees.ts')).toBeTruthy());
  });

  it('collapses a directory again without re-fetching it', async () => {
    const props = makeProps();
    render(<CodeBrowser {...props} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('src'));
    await waitFor(() => expect(within(tree()).getByText('post.ts')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('src'));
    expect(within(tree()).queryByText('post.ts')).toBeNull();
    fireEvent.click(within(tree()).getByText('src'));
    await waitFor(() => expect(within(tree()).getByText('post.ts')).toBeTruthy());
    expect(props.fetchTree).toHaveBeenCalledTimes(2); // root + src, cached after
  });

  it('says the SERVER is too old, rather than offering a futile retry, on a 404', async () => {
    // An older workspace server has no repo/tree route at all. "Couldn't read
    // this folder — retry" would be a lie: retrying can never work.
    const notFound = Object.assign(new Error('Server responded 404'), { httpStatus: 404 });
    const fetchTree = vi.fn().mockRejectedValue(notFound);
    render(<CodeBrowser {...makeProps({ fetchTree })} />);
    await waitFor(() => expect(screen.getByText(/too old to browse code/)).toBeTruthy());
    expect(screen.queryByText('Couldn’t read this folder')).toBeNull();
    expect(screen.queryByLabelText('Retry repository root')).toBeNull();
  });

  it('reports an UNKNOWN BRANCH as such, not as an out-of-date server', async () => {
    // A current server answers a deleted branch with 404 + code. Telling the
    // reviewer to upgrade their server would send them chasing the wrong thing.
    const gone = Object.assign(new Error('Unknown ref: deleted-branch'), {
      httpStatus: 404,
      code: 'unknown_ref',
    });
    render(<CodeBrowser {...makeProps({ fetchTree: vi.fn().mockRejectedValue(gone) })} />);
    await waitFor(() => expect(screen.getByText('Couldn’t read this folder')).toBeTruthy());
    expect(screen.queryByText(/too old to browse code/)).toBeNull();
  });

  it('offers a retry on a directory that failed to load', async () => {
    const fetchTree = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue({
      entries: TREES['main:'],
    });
    render(<CodeBrowser {...makeProps({ fetchTree })} />);
    await waitFor(() => expect(screen.getByText('Couldn’t read this folder')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Retry repository root'));
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
  });
});

describe('CodeBrowser — reading a file', () => {
  async function openFees() {
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('src'));
    await waitFor(() => expect(within(tree()).getByText('billing')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('billing'));
    await waitFor(() => expect(within(tree()).getByText('fees.ts')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('fees.ts'));
  }

  it('prompts for a file until one is chosen', async () => {
    render(<CodeBrowser {...makeProps()} />);
    expect(screen.getByText('Select a file to read')).toBeTruthy();
  });

  it('shows the WHOLE file, not a diff of it', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await openFees();
    await waitFor(() => expect(screen.getByRole('table')).toBeTruthy());
    const text = screen.getByRole('table').textContent ?? '';
    // Every line of the file, including the ones no change ever touched.
    expect(text).toContain('export class FeeEngine {');
    expect(text).toContain('private readonly feeRate = 0.05;');
    expect(text).toContain('}');
  });

  it('numbers the lines from one', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await openFees();
    await waitFor(() => expect(screen.getByRole('table')).toBeTruthy());
    const rows = within(screen.getByRole('table')).getAllByRole('row');
    expect(rows).toHaveLength(3); // the trailing newline is not a line
    expect(rows[0].textContent).toContain('1');
    expect(rows[2].textContent).toContain('3');
  });

  it('opens the file in a tab and names it', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await openFees();
    const strip = await screen.findByRole('tablist', { name: 'Open files' });
    expect(within(strip).getByRole('tab').textContent).toContain('fees.ts');
  });

  it('reports the file size', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await openFees();
    await waitFor(() => expect(screen.getByText(`${FEES.length} B`)).toBeTruthy());
  });

  it('names the language in the status bar', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await openFees();
    await waitFor(() => expect(screen.getByText('TypeScript')).toBeTruthy());
  });

  it('says so instead of rendering a binary file', async () => {
    const fetchBlob = vi.fn(async () => ({
      ref: 'main',
      sha: 's',
      path: 'README.md',
      content: '',
      size: 12,
      isBinary: true,
      tooLarge: false,
    }));
    render(<CodeBrowser {...makeProps({ fetchBlob })} />);
    await waitFor(() => expect(within(tree()).getByText('README.md')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('README.md'));
    await waitFor(() => expect(screen.getByText('Binary file — not shown.')).toBeTruthy());
  });

  it('refuses an oversized file rather than showing part of it', async () => {
    const fetchBlob = vi.fn(async () => ({
      ref: 'main',
      sha: 's',
      path: 'README.md',
      content: '',
      size: 3 * 1024 * 1024,
      isBinary: false,
      tooLarge: true,
    }));
    render(<CodeBrowser {...makeProps({ fetchBlob })} />);
    await waitFor(() => expect(within(tree()).getByText('README.md')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('README.md'));
    await waitFor(() => expect(screen.getByText(/too large to display/)).toBeTruthy());
  });

  it('offers a retry when a file fails to read', async () => {
    const fetchBlob = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({
        ref: 'main', sha: 's', path: 'README.md', content: '# Hello\n', size: 8, isBinary: false, tooLarge: false,
      });
    render(<CodeBrowser {...makeProps({ fetchBlob })} />);
    await waitFor(() => expect(within(tree()).getByText('README.md')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('README.md'));
    await waitFor(() => expect(screen.getByText('Couldn’t read this file')).toBeTruthy());
    expect(screen.getByText('network down')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('table').textContent).toContain('# Hello'));
  });

  it('is read-only — no editable surface anywhere', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await openFees();
    await waitFor(() => expect(screen.getByRole('table')).toBeTruthy());
    expect(document.querySelector('textarea')).toBeNull();
    expect(document.querySelector('[contenteditable="true"]')).toBeNull();
    expect(screen.getByText('Read-only')).toBeTruthy();
  });
});

describe('CodeBrowser — switching branch', () => {
  it('offers the branches and reports a change', async () => {
    const props = makeProps();
    render(<CodeBrowser {...props} />);
    fireEvent.change(screen.getByLabelText('Branch'), { target: { value: 'feature' } });
    expect(props.onChangeRef).toHaveBeenCalledWith('feature');
  });

  it('never shows one branch’s file under another branch’s name', async () => {
    // The ref can change while a read is in flight, and the cache reset runs
    // after paint — so the cache is keyed by ref AND path, not path alone.
    const props = makeProps({
      fetchBlob: vi.fn(async (ref: string, p: string) => ({
        ref, sha: ref, path: p,
        content: `content-from-${ref}\n`, size: 10, isBinary: false, tooLarge: false,
      })),
      fetchTree: vi.fn(async (ref: string, p: string) => ({
        entries: p === '' ? [{ name: 'shared.ts', path: 'shared.ts', type: 'file' as const, size: 3 }] : [],
      })),
      fetchPaths: vi.fn(async () => ({ paths: ['shared.ts'] })),
    });
    const { rerender } = render(<CodeBrowser {...props} />);
    await waitFor(() => expect(within(tree()).getByText('shared.ts')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('shared.ts'));
    await waitFor(() => expect(screen.getByRole('table').textContent).toContain('content-from-main'));

    rerender(<CodeBrowser {...props} gitRef="feature" />);
    // Whatever renders, it must never be main's content while the header says
    // feature — either the placeholder or feature's own content.
    await waitFor(() => expect(screen.queryByRole('table')?.textContent ?? '').not.toContain('content-from-main'));
  });

  it('drops the tree and open files when the ref changes', async () => {
    const props = makeProps();
    const { rerender } = render(<CodeBrowser {...props} />);
    await waitFor(() => expect(within(tree()).getByText('README.md')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('README.md'));
    await waitFor(() => expect(screen.getByRole('tablist', { name: 'Open files' })).toBeTruthy());

    rerender(<CodeBrowser {...props} gitRef="feature" />);
    // A file from `main` must never be shown under `feature`.
    await waitFor(() => expect(screen.getByText('Select a file to read')).toBeTruthy());
    await waitFor(() => expect(within(tree()).getByText('only-here.ts')).toBeTruthy());
    expect(within(tree()).queryByText('README.md')).toBeNull();
  });

  it('shows a ref that is not in the branch list', () => {
    render(<CodeBrowser {...makeProps({ branches: [], onChangeRef: undefined, gitRef: 'abc1234' })} />);
    // Named in the sidebar header and again in the status bar.
    expect(screen.getAllByText('abc1234').length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Branch')).toBeNull();
  });
});

describe('CodeBrowser — quick open', () => {
  it('finds a file anywhere in the repository and opens it', async () => {
    render(<CodeBrowser {...makeProps()} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    fireEvent.keyDown(screen.getByTestId('code-browser'), { key: 'p', ctrlKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Go to file' });
    // A file nested two directories deep, never expanded in the tree.
    fireEvent.change(within(dialog).getByLabelText('Go to file'), { target: { value: 'fees' } });
    fireEvent.keyDown(within(dialog).getByLabelText('Go to file'), { key: 'Enter' });
    const strip = await screen.findByRole('tablist', { name: 'Open files' });
    expect(within(strip).getByRole('tab').textContent).toContain('fees.ts');
  });

  it('caps how many results it renders, so a huge repo cannot freeze the editor', async () => {
    const many = Array.from({ length: 5000 }, (_, i) => `src/generated/file${i}.ts`);
    render(<CodeBrowser {...makeProps({ fetchPaths: vi.fn(async () => ({ paths: many })) })} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    fireEvent.keyDown(screen.getByTestId('code-browser'), { key: 'p', ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Go to file' });
    await waitFor(() =>
      expect(within(dialog).getAllByRole('button').length).toBeLessThanOrEqual(100),
    );
    expect(within(dialog).getByText(/and \d+ more/)).toBeTruthy();
  });

  it('closes on Escape', async () => {
    render(<CodeBrowser {...makeProps()} />);
    fireEvent.keyDown(screen.getByTestId('code-browser'), { key: 'p', metaKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Go to file' });
    fireEvent.keyDown(within(dialog).getByLabelText('Go to file'), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Go to file' })).toBeNull();
  });
});

describe('CodeBrowser — opened from a diff', () => {
  it('opens the requested file and marks the lines the change touched', async () => {
    render(
      <CodeBrowser
        {...makeProps()}
        initialPath="src/billing/fees.ts"
        changedLinesByPath={new Map([['src/billing/fees.ts', new Set([2])]])}
      />,
    );
    await waitFor(() => expect(screen.getByRole('table')).toBeTruthy());
    const rows = within(screen.getByRole('table')).getAllByRole('row');
    // Line 2 is the changed one; 1 and 3 are context the diff never showed.
    expect(rows[1].className).toContain('emerald');
    expect(rows[0].className).not.toContain('emerald');
    expect(rows[2].className).not.toContain('emerald');
  });

  it('reveals the file in the tree so its place in the repo is visible', async () => {
    render(<CodeBrowser {...makeProps()} initialPath="src/billing/fees.ts" />);
    await waitFor(() => expect(within(tree()).getByText('fees.ts')).toBeTruthy());
    expect(within(tree()).getByText('billing')).toBeTruthy();
  });
});
