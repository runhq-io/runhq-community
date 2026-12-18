// @vitest-environment jsdom
/**
 * The editable workspace: browsing, editing, saving, and searching the working
 * tree. The behaviours that matter here are the ones a read-only surface never
 * had to get right — unsaved work must be visible and must not be discarded
 * silently.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';

// Calls the pane makes on the editor's imperative handle.
const editorCalls = vi.hoisted(() => ({ reveal: [] as Array<{ line: number; columns?: { from: number; to: number } }> }));

// The editor pane is stubbed with a textarea: CodeMirror cannot be typed into
// reliably under jsdom, and what these tests are about is the WORKSPACE's
// wiring — dirty tracking, saving, close-confirmation — not CodeMirror itself.
// That the real editor mounts writable is asserted in
// WorkspaceEditor.editable.test.tsx against the actual component.
//
// The stub deliberately withholds its HANDLE for one commit, because the real
// one does: the editor lives behind a lazy chunk, so a pane that reads
// `ref.current` in its first effect finds nothing there. A stub that hands over
// its ref synchronously cannot see that, and did not.
vi.mock('../codeEditor/LazyCodeEditor', async () => {
  const React = await import('react');
  const Mock = React.forwardRef<unknown, { value: string; onChange: (v: string) => void; onSave?: () => void }>(
    function MockEditor({ value, onChange, onSave }, ref) {
      const [chunkArrived, setChunkArrived] = React.useState(false);
      React.useEffect(() => setChunkArrived(true), []);
      React.useImperativeHandle(
        ref,
        () =>
          chunkArrived
            ? {
                revealLine: (line: number, columns?: { from: number; to: number }) =>
                  editorCalls.reveal.push({ line, columns }),
                selectedText: () => '',
                openSearch: () => {},
                gotoLine: () => {},
              }
            : null,
        [chunkArrived],
      );
      return (
        <textarea
          aria-label="editor"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 's') {
              e.preventDefault();
              onSave?.();
            }
          }}
        />
      );
    },
  );
  return { __esModule: true, default: Mock };
});

import { WorkspaceEditor } from './WorkspaceEditor';
import { writeTabs } from './bufferStore';

const ROOT = '/app/project';

const DIRS: Record<string, Array<{ name: string; path: string; isDirectory: boolean; size?: number }>> = {
  [ROOT]: [
    { name: 'src', path: `${ROOT}/src`, isDirectory: true },
    { name: 'node_modules', path: `${ROOT}/node_modules`, isDirectory: true },
    { name: 'README.md', path: `${ROOT}/README.md`, isDirectory: false, size: 12 },
  ],
  [`${ROOT}/src`]: [
    { name: 'fees.ts', path: `${ROOT}/src/fees.ts`, isDirectory: false, size: 30 },
  ],
};

const FILES: Record<string, string> = {
  [`${ROOT}/src/fees.ts`]: 'export const feeRate = 0.05;\n',
  [`${ROOT}/README.md`]: '# Hello\n',
};

function makeProps(over: Partial<React.ComponentProps<typeof WorkspaceEditor>> = {}) {
  return {
    root: ROOT,
    // Buffers are remembered per project; each test gets its own so they can't
    // leak state into one another.
    bufferKey: `srv-1 proj-${Math.random().toString(36).slice(2)} /p`,
    listDir: vi.fn(async (p: string) => ({ success: true, files: DIRS[p] ?? [] })),
    readFile: vi.fn(async (p: string) =>
      p in FILES ? { success: true, content: FILES[p] } : { success: false, error: 'Not found' },
    ),
    writeFile: vi.fn(async () => ({ success: true })),
    searchFiles: vi.fn(async (_q: string, _o?: unknown) => ({
      success: true,
      matches: [
        {
          file: 'src/fees.ts',
          line: 1,
          content: 'export const feeRate = 0.05;',
          // Where the match sits in the line — what the row highlights and
          // what the opened file selects.
          ranges: [{ start: 13, end: 20 }],
        },
      ],
      truncated: false,
    })),
    findFiles: vi.fn(async (_g?: string) => ({ success: true, paths: ['src/fees.ts', 'README.md'] })),
    ...over,
  };
}

const tree = () => screen.getByRole('navigation', { name: 'Project files' });

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  if (!Range.prototype.getClientRects) {
    // @ts-expect-error test shim — CodeMirror measures during mount
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} });
    // @ts-expect-error test shim
    Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 });
  }
});

beforeEach(() => {
  vi.clearAllMocks();
});

/** Expand src/ and open fees.ts. */
async function openFees() {
  await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
  fireEvent.click(within(tree()).getByText('src'));
  await waitFor(() => expect(within(tree()).getByText('fees.ts')).toBeTruthy());
  fireEvent.click(within(tree()).getByText('fees.ts'));
  await waitFor(() => expect(screen.getByLabelText('editor')).toBeTruthy());
}

describe('WorkspaceEditor — browsing', () => {
  it('lists the project folder and expands directories on demand', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    expect(props.listDir).toHaveBeenCalledTimes(1);
    fireEvent.click(within(tree()).getByText('src'));
    await waitFor(() => expect(props.listDir).toHaveBeenCalledWith(`${ROOT}/src`));
  });

  it('hides node_modules, which nobody edits and which is huge', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    expect(within(tree()).queryByText('node_modules')).toBeNull();
  });

  it('prompts for a file until one is opened', () => {
    render(<WorkspaceEditor {...makeProps()} />);
    expect(screen.getByText('Select a file to edit')).toBeTruthy();
  });

  it('opens a file with its content', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    expect(screen.getByLabelText('editor')).toHaveProperty('value', 'export const feeRate = 0.05;\n');
  });
});

describe('WorkspaceEditor — editing and saving', () => {
  const edit = (text: string) =>
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: text } });

  it('cannot save an unmodified file', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    expect(screen.getByTitle('Save (Cmd/Ctrl+S)')).toHaveProperty('disabled', true);
  });

  it('writes the edited content back to the file', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    await openFees();
    edit('export const feeRate = 0.5;\n');
    fireEvent.click(screen.getByTitle('Save (Cmd/Ctrl+S)'));
    await waitFor(() =>
      expect(props.writeFile).toHaveBeenCalledWith(
        `${ROOT}/src/fees.ts`,
        'export const feeRate = 0.5;\n',
        undefined,
      ),
    );
  });

  it('saves on Cmd/Ctrl+S from inside the editor', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    await openFees();
    edit('changed\n');
    fireEvent.keyDown(screen.getByLabelText('editor'), { key: 's', ctrlKey: true });
    await waitFor(() => expect(props.writeFile).toHaveBeenCalled());
  });

  it('shows unsaved work in the toolbar, the tree and the status bar', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    edit('changed\n');
    expect(screen.getByText('1 unsaved file')).toBeTruthy();
    expect(within(tree()).getByLabelText('unsaved changes')).toBeTruthy();
    expect(screen.getByTitle('Save (Cmd/Ctrl+S)')).toHaveProperty('disabled', false);
  });

  it('clears the unsaved markers once the save lands', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByTitle('Save (Cmd/Ctrl+S)'));
    await waitFor(() => expect(screen.queryByText(/unsaved file/)).toBeNull());
  });

  it('KEEPS the file dirty and says why when the save is refused', async () => {
    const props = makeProps({
      writeFile: vi.fn(async () => ({ success: false, error: 'Permission denied' })),
    });
    render(<WorkspaceEditor {...props} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByTitle('Save (Cmd/Ctrl+S)'));
    await waitFor(() => expect(screen.getByText('Permission denied')).toBeTruthy());
    expect(screen.getByText('1 unsaved file')).toBeTruthy();
  });

  it('reverts to what is on disk, discarding edits', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByTitle('Discard edits and re-read from disk'));
    await waitFor(() =>
      expect(screen.getByLabelText('editor')).toHaveProperty('value', 'export const feeRate = 0.05;\n'),
    );
    expect(screen.queryByText(/unsaved file/)).toBeNull();
  });

  it('closes a clean file immediately, with no prompt', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    fireEvent.click(screen.getByLabelText(`Close ${ROOT}/src/fees.ts`));
    expect(screen.queryByRole('dialog', { name: 'Unsaved changes' })).toBeNull();
    await waitFor(() => expect(screen.getByText('Select a file to edit')).toBeTruthy());
  });

  it('ASKS before closing a file with unsaved edits', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByLabelText(`Close ${ROOT}/src/fees.ts`));
    // The file must still be open while the question stands.
    expect(screen.getByRole('dialog', { name: 'Unsaved changes' })).toBeTruthy();
    expect(screen.getByLabelText('editor')).toBeTruthy();
  });

  it('cancelling the prompt keeps the file and its edits', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByLabelText(`Close ${ROOT}/src/fees.ts`));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Unsaved changes' })).toBeNull();
    expect(screen.getByLabelText('editor')).toHaveProperty('value', 'changed\n');
  });

  it('saving from the prompt writes the file and then closes it', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByLabelText(`Close ${ROOT}/src/fees.ts`));
    const dialog = screen.getByRole('dialog', { name: 'Unsaved changes' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(props.writeFile).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('Select a file to edit')).toBeTruthy());
  });

  it('does NOT close the file when the save from the prompt fails', async () => {
    // Closing here would discard the very work the user chose to keep.
    const props = makeProps({
      writeFile: vi.fn(async () => ({ success: false, error: 'Disk full' })),
    });
    render(<WorkspaceEditor {...props} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByLabelText(`Close ${ROOT}/src/fees.ts`));
    const dialog = screen.getByRole('dialog', { name: 'Unsaved changes' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText('Disk full')).toBeTruthy());
    expect(screen.getByLabelText('editor')).toHaveProperty('value', 'changed\n');
  });

  it('discarding from the prompt closes without writing', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    await openFees();
    edit('changed\n');
    fireEvent.click(screen.getByLabelText(`Close ${ROOT}/src/fees.ts`));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.getByText('Select a file to edit')).toBeTruthy());
    expect(props.writeFile).not.toHaveBeenCalled();
  });

  it('shows NO editor at all when the file could not be read', async () => {
    // A blank writable pane over an unread file means one save truncates it.
    const props = makeProps({
      readFile: vi.fn(async () => ({ success: false, error: 'Permission denied' })),
    });
    render(<WorkspaceEditor {...props} />);
    await waitFor(() => expect(within(tree()).getByText('README.md')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('README.md'));
    await waitFor(() => expect(screen.getByText('Couldn’t open this file')).toBeTruthy());
    expect(screen.queryByLabelText('editor')).toBeNull();
    expect(screen.getAllByText('Permission denied').length).toBeGreaterThan(0);
  });

  it('shows NO editor for a binary file', async () => {
    const props = makeProps({
      readFile: vi.fn(async () => ({ success: true, content: '\uFFFD', isBinary: true })),
    });
    render(<WorkspaceEditor {...props} />);
    await waitFor(() => expect(within(tree()).getByText('README.md')).toBeTruthy());
    fireEvent.click(within(tree()).getByText('README.md'));
    await waitFor(() => expect(screen.getByText('Binary file — not shown.')).toBeTruthy());
    expect(screen.queryByLabelText('editor')).toBeNull();
  });

  it('does NOT close the file when text typed after pressing Save never reached disk', async () => {
    let release: (r: { success: boolean }) => void = () => {};
    const props = makeProps({
      writeFile: vi.fn(() => new Promise<{ success: boolean }>((r) => { release = r; })),
    });
    render(<WorkspaceEditor {...props} />);
    await openFees();
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: 'A\n' } });
    fireEvent.click(screen.getByLabelText(`Close ${ROOT}/src/fees.ts`));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Unsaved changes' })).getByRole('button', { name: 'Save' }),
    );
    // The editor stays writable while the write is in flight — so keep typing.
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: 'B\n' } });
    await act(async () => {
      release({ success: true });
    });
    // Only A reached disk; closing now would discard B.
    expect(screen.getByLabelText('editor')).toHaveProperty('value', 'B\n');
  });
});

describe('WorkspaceEditor — search across files', () => {
  it('searches on submit, not on every keystroke', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    const input = screen.getByLabelText('Search in project');
    fireEvent.change(input, { target: { value: 'feeRate' } });
    // Each run reads every candidate file server-side; typing must not fire it.
    expect(props.searchFiles).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(props.searchFiles).toHaveBeenCalledTimes(1));
    expect(props.searchFiles).toHaveBeenCalledWith('feeRate', {
      regex: false,
      caseSensitive: false,
      wholeWord: false,
      glob: undefined,
      exclude: undefined,
    });
  });

  it('refuses to run a query too short to be useful', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'f' } });
    expect(screen.getByRole('button', { name: 'Search' })).toHaveProperty('disabled', true);
  });

  it('sends each modifier the query box offers', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'fee.*' } });
    fireEvent.click(screen.getByLabelText('Use regular expression'));
    fireEvent.click(screen.getByLabelText('Match case'));
    fireEvent.click(screen.getByLabelText('Match whole word'));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(props.searchFiles).toHaveBeenCalledWith('fee.*', {
        regex: true,
        caseSensitive: true,
        wholeWord: true,
        glob: undefined,
        exclude: undefined,
      }),
    );
  });

  it('sends the include and exclude filters', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'feeRate' } });
    fireEvent.click(screen.getByLabelText('Toggle search details'));
    fireEvent.change(screen.getByLabelText('Files to include'), { target: { value: '*.ts' } });
    fireEvent.change(screen.getByLabelText('Files to exclude'), { target: { value: 'dist' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(props.searchFiles).toHaveBeenCalledWith('feeRate', {
        regex: false,
        caseSensitive: false,
        wholeWord: false,
        glob: '*.ts',
        exclude: 'dist',
      }),
    );
  });

  it('jumps to the hit on the FIRST click, though the editor mounts lazily', async () => {
    // The editor is behind a lazy chunk, so its handle does not exist when the
    // pane first tries to use it. The jump used to be dropped there — and a
    // result on line 12 that opens the file at line 1 has not answered the
    // search. It took a second click to go anywhere.
    editorCalls.reveal.length = 0;
    render(<WorkspaceEditor {...makeProps()} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'feeRate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getByText('feeRate')).toBeTruthy());

    fireEvent.click(screen.getByText('feeRate'));
    await waitFor(() => expect(editorCalls.reveal).toHaveLength(1));
    // …and it selects the match, not just the line it is on.
    expect(editorCalls.reveal[0]).toEqual({ line: 1, columns: { from: 13, to: 20 } });
  });

  it('groups results by file and opens the file at that hit', async () => {
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'feeRate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getByText('1 result in 1 file')).toBeTruthy());

    fireEvent.click(screen.getByText('feeRate'));
    const strip = await screen.findByRole('tablist', { name: 'Open files' });
    expect(within(strip).getByRole('tab').textContent).toContain('fees.ts');
  });

  it('reports a search failure instead of showing no results', async () => {
    const props = makeProps({
      searchFiles: vi.fn(async (_q: string, _o?: unknown) => ({ success: false, error: 'Invalid regular expression' })),
    });
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'fee(' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getByText('Invalid regular expression')).toBeTruthy());
  });

  it('keeps the results of the newest search when an older one lands late', async () => {
    // Searches are not cancellable — the server keeps scanning either way — so
    // a slow first run must not overwrite the fast second one's results.
    const settle: Array<(v: unknown) => void> = [];
    const props = makeProps({
      searchFiles: vi.fn(
        (q: string) =>
          new Promise((resolve) => {
            settle.push(() =>
              resolve({
                success: true,
                matches: [{ file: `${q}.ts`, line: 1, content: q }],
                truncated: false,
              }),
            );
          }),
      ),
    });
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'slow' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'fast' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    await act(async () => {
      settle[1]!(undefined);
    });
    await waitFor(() => expect(screen.getByText('fast.ts')).toBeTruthy());
    await act(async () => {
      settle[0]!(undefined);
    });
    expect(screen.queryByText('slow.ts')).toBeNull();
    expect(screen.getByText('fast.ts')).toBeTruthy();
  });

  it('clears results without leaving an in-flight search to repopulate them', async () => {
    let settle: ((v: unknown) => void) | undefined;
    const props = makeProps({
      searchFiles: vi.fn(
        () =>
          new Promise((resolve) => {
            settle = () =>
              resolve({
                success: true,
                matches: [{ file: 'src/fees.ts', line: 1, content: 'feeRate' }],
                truncated: false,
              });
          }),
      ),
    });
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'feeRate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await act(async () => {
      settle!(undefined);
    });
    await waitFor(() => expect(screen.getByText('fees.ts')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Clear results'));
    expect(screen.queryByText('fees.ts')).toBeNull();

    // A search still in flight when Clear is pressed must not bring results
    // back once it lands.
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(screen.getByLabelText('Clear results'));
    await act(async () => {
      settle!(undefined);
    });
    expect(screen.queryByText('fees.ts')).toBeNull();
  });

  it('keeps the query and its modifiers across a trip to the file tree', async () => {
    // The results outlive the panel; without this the query behind them did
    // not, leaving a result set that could not be re-run or even read back.
    const props = makeProps();
    render(<WorkspaceEditor {...props} />);
    fireEvent.click(screen.getByLabelText('Search across files'));
    fireEvent.change(screen.getByLabelText('Search in project'), { target: { value: 'feeRate' } });
    fireEvent.click(screen.getByLabelText('Match case'));
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(props.searchFiles).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByLabelText('Show file tree'));
    fireEvent.click(screen.getByLabelText('Search across files'));
    expect(screen.getByLabelText('Search in project')).toHaveProperty('value', 'feeRate');
    expect(screen.getByLabelText('Match case').getAttribute('aria-pressed')).toBe('true');
  });

  it('Cmd+Shift+F opens search and puts the cursor in the box', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    fireEvent.keyDown(screen.getByTestId('workspace-editor'), { key: 'F', ctrlKey: true, shiftKey: true });
    const input = await screen.findByLabelText('Search in project');
    expect(document.activeElement).toBe(input);
  });
});

describe('WorkspaceEditor — quick open', () => {
  it('opens any file in the project by name', async () => {
    render(<WorkspaceEditor {...makeProps()} />);
    await waitFor(() => expect(within(tree()).getByText('src')).toBeTruthy());
    fireEvent.keyDown(screen.getByTestId('workspace-editor'), { key: 'p', ctrlKey: true });
    const dialog = screen.getByRole('dialog', { name: 'Go to file' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Go to file' }), {
      target: { value: 'fees' },
    });
    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: 'Go to file' }), { key: 'Enter' });
    const strip = await screen.findByRole('tablist', { name: 'Open files' });
    expect(within(strip).getByRole('tab').textContent).toContain('fees.ts');
  });
});

describe('WorkspaceEditor — coming back to unsaved work', () => {
  /** A key both panes share, standing in for the same project reopened. */
  const sameFiles = () => `srv-1 proj-${Math.random().toString(36).slice(2)} ${ROOT}`;

  it('typing PINS the preview tab, so the work cannot become unreachable', async () => {
    // A single click opens the replaceable preview tab. Editing it and then
    // single-clicking another file used to drop the tab while the unsaved
    // document lived on — counted as unsaved, with nothing pointing at it.
    render(<WorkspaceEditor {...makeProps()} />);
    await openFees();
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: 'edited\n' } });

    fireEvent.click(within(tree()).getByText('README.md'));
    const strip = await screen.findByRole('tablist', { name: 'Open files' });
    await waitFor(() => expect(within(strip).getAllByRole('tab')).toHaveLength(2));
    expect(within(strip).getAllByRole('tab').map((t) => t.textContent).join(' ')).toContain(
      'fees.ts',
    );
    expect(screen.getByText('1 unsaved file')).toBeTruthy();
  });

  it('restores the tabs and the unsaved edit when the pane comes back', async () => {
    const key = sameFiles();
    const first = render(<WorkspaceEditor {...makeProps({ bufferKey: key })} />);
    await openFees();
    fireEvent.change(screen.getByLabelText('editor'), { target: { value: 'my work\n' } });
    await waitFor(() => expect(screen.getByText('1 unsaved file')).toBeTruthy());
    first.unmount();

    render(<WorkspaceEditor {...makeProps({ bufferKey: key })} />);
    const strip = await screen.findByRole('tablist', { name: 'Open files' });
    expect(within(strip).getByRole('tab').textContent).toContain('fees.ts');
    await waitFor(() =>
      expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe('my work\n'),
    );
    expect(screen.getByText('1 unsaved file')).toBeTruthy();
  });

  it('READS the file for a restored tab whose document was not kept', async () => {
    // Tabs and documents are remembered separately, and the pane's answer to a
    // tab with no document is a spinner nothing would ever end.
    const key = sameFiles();
    const path = `${ROOT}/src/fees.ts`;
    // A remembered tab with no remembered document — the disagreement a late
    // reply or a partial restore can leave behind.
    writeTabs(key, { tabs: [{ id: path, pinned: true }], activeId: path });

    const props = makeProps({ bufferKey: key });
    render(<WorkspaceEditor {...props} />);
    await waitFor(() =>
      expect((screen.getByLabelText('editor') as HTMLTextAreaElement).value).toBe(
        FILES[`${ROOT}/src/fees.ts`],
      ),
    );
    expect(props.readFile).toHaveBeenCalledWith(`${ROOT}/src/fees.ts`);
  });
});
