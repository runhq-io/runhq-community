// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';

// Controls desktop (split view) vs mobile (stacked view) per test.
let mobile = false;
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => mobile }));

// jsdom has no layout engine — replace the resizable panels with passthroughs.
// Real divider dragging is exercised in the browser, not here.
vi.mock('react-resizable-panels', () => ({
  PanelGroup: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="panel-group">{children}</div>
  ),
  Panel: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PanelResizeHandle: () => <div data-testid="resize-handle" />,
}));

// CodeMirror needs real DOM measurement; a marker stands in for the editor.
vi.mock('./CodeEditor', () => ({
  default: ({ value, filename }: { value: string; filename: string }) => (
    <div data-testid="code-editor" data-filename={filename}>{value}</div>
  ),
}));

// The workspace server's per-user recent locations, faked in memory: most
// visits first, then most recent (the server's frecency, at one instant).
const recents = vi.hoisted(() => {
  type Loc = { path: string; isDirectory: boolean };
  let rows: Array<Loc & { visits: number; at: number }> = [];
  let clock = 0;
  const list = (): Loc[] =>
    [...rows].sort((a, b) => b.visits - a.visits || b.at - a.at).map(({ path, isDirectory }) => ({ path, isDirectory }));
  return {
    reset: () => { rows = []; clock = 0; },
    seed: (locs: Loc[]) => { rows = locs.map((l, i) => ({ ...l, visits: 1, at: -i })); },
    list,
    visit: (l: Loc) => {
      const row = rows.find((r) => r.path === l.path);
      if (row) { row.visits += 1; row.at = ++clock; } else rows.push({ ...l, visits: 1, at: ++clock });
      return list();
    },
    forget: (path: string) => { rows = rows.filter((r) => r.path !== path); return list(); },
  };
});
vi.mock('../api/fileLocations', () => ({
  getRecentFileLocations: vi.fn(async () => recents.list()),
  recordFileLocationVisit: vi.fn(async (l: { path: string; isDirectory: boolean }) => recents.visit(l)),
  forgetFileLocation: vi.fn(async (path: string) => recents.forget(path)),
}));

import { WorkerFilesPanel } from './WorkerFilesPanel';

const FILES = [
  { name: 'src', path: '/proj/src', isDirectory: true },
  { name: 'readme.md', path: '/proj/readme.md', isDirectory: false, size: 10 },
  { name: 'index.ts', path: '/proj/index.ts', isDirectory: false, size: 20 },
];

const listDir = vi.fn();
const readFile = vi.fn();

beforeEach(() => {
  mobile = false;
  listDir.mockReset().mockResolvedValue({ success: true, files: FILES });
  readFile.mockReset().mockImplementation(async (path: string) => ({
    success: true,
    content: `contents of ${path}`,
  }));
  (window as any).server = { files: { listDir, readFile } };
});

const openReadme = async () => {
  render(<WorkerFilesPanel rootPath="/proj" />);
  await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());
  fireEvent.click(screen.getByText('readme.md'));
  await waitFor(() => expect(screen.getByTestId('code-editor')).toBeTruthy());
};

describe('WorkerFilesPanel — split explorer view (desktop)', () => {
  it('a single click on a file opens it', async () => {
    await openReadme();
    expect(readFile).toHaveBeenCalledWith('/proj/readme.md');
    expect(screen.getByTestId('code-editor').textContent).toContain('contents of /proj/readme.md');
  });

  it('keeps the file list visible beside the open file (resizable split)', async () => {
    await openReadme();
    // Both panes live inside the resizable group, divider between them.
    expect(screen.getByTestId('panel-group')).toBeTruthy();
    expect(screen.getByTestId('resize-handle')).toBeTruthy();
    expect(screen.getByText('index.ts')).toBeTruthy(); // list still browsable
    // Split view has no Back control — the list never went away.
    expect(screen.queryByTitle('Back to files')).toBeNull();
    expect(screen.getByTitle('Close')).toBeTruthy();
  });

  it('switches the open file when another file is clicked', async () => {
    await openReadme();
    fireEvent.click(screen.getByText('index.ts'));
    await waitFor(() =>
      expect(screen.getByTestId('code-editor').textContent).toContain('contents of /proj/index.ts'),
    );
    expect(readFile).toHaveBeenCalledWith('/proj/index.ts');
  });

  it('navigating into a directory keeps the open file', async () => {
    listDir.mockImplementation(async (path: string) => ({
      success: true,
      files: path === '/proj/src' ? [{ name: 'a.ts', path: '/proj/src/a.ts', isDirectory: false }] : FILES,
    }));
    await openReadme();
    fireEvent.doubleClick(screen.getByText('src'));
    await waitFor(() => expect(screen.getByText('a.ts')).toBeTruthy());
    // The editor survived the navigation.
    expect(screen.getByTestId('code-editor').textContent).toContain('contents of /proj/readme.md');
  });

  it('Close returns to the full-width list', async () => {
    await openReadme();
    fireEvent.click(screen.getByTitle('Close'));
    expect(screen.queryByTestId('code-editor')).toBeNull();
    // The preview panel and its divider are gone; the list keeps its panel.
    expect(screen.queryByTestId('resize-handle')).toBeNull();
    expect(screen.getByText('readme.md')).toBeTruthy();
  });

  it('keeps the file list scroll position when opening a file', async () => {
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

    // Simulate the user having scrolled down the list before opening a file.
    const listBefore = screen.getByTestId('files-list-scroll');
    listBefore.scrollTop = 120;

    fireEvent.click(screen.getByText('readme.md'));
    await waitFor(() => expect(screen.getByTestId('code-editor')).toBeTruthy());

    // The scroll container must survive the list→split transition as the SAME
    // DOM node — a remount silently resets scrollTop to 0.
    const listAfter = screen.getByTestId('files-list-scroll');
    expect(listAfter).toBe(listBefore);
    expect(listAfter.scrollTop).toBe(120);
  });

  it('keeps the file list scroll position when closing the open file', async () => {
    await openReadme();
    const listBefore = screen.getByTestId('files-list-scroll');
    listBefore.scrollTop = 80;

    fireEvent.click(screen.getByTitle('Close'));
    await waitFor(() => expect(screen.queryByTestId('code-editor')).toBeNull());

    const listAfter = screen.getByTestId('files-list-scroll');
    expect(listAfter).toBe(listBefore);
    expect(listAfter.scrollTop).toBe(80);
  });

  it('renders the empty-directory placeholder inside the list pane', async () => {
    listDir.mockResolvedValue({ success: true, files: [] });
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText(/directory is empty/i)).toBeTruthy());
  });
});

describe('WorkerFilesPanel — stacked view (mobile)', () => {
  beforeEach(() => { mobile = true; });

  it('opening a file replaces the list and shows a Back control', async () => {
    await openReadme();
    expect(screen.queryByTestId('panel-group')).toBeNull();
    expect(screen.queryByText('index.ts')).toBeNull(); // list is covered
    expect(screen.getByTitle('Back to files')).toBeTruthy();
  });

  it('Back returns to the list', async () => {
    await openReadme();
    fireEvent.click(screen.getByTitle('Back to files'));
    expect(screen.queryByTestId('code-editor')).toBeNull();
    await waitFor(() => expect(screen.getByText('index.ts')).toBeTruthy());
  });
});

describe('WorkerFilesPanel — Copy Location', () => {
  const writeText = vi.fn(async () => {});

  beforeEach(() => {
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  // Right-clicking a row selects it and opens the context menu.
  const openMenuOn = async (name: string) => {
    fireEvent.contextMenu(screen.getByText(name));
    await waitFor(() => expect(screen.getByText(/^Copy Location/)).toBeTruthy());
  };

  it('copies the full path including the file name', async () => {
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

    await openMenuOn('readme.md');
    fireEvent.click(screen.getByText('Copy Location'));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/proj/readme.md'));
  });

  it('copies a directory location too', async () => {
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('src')).toBeTruthy());

    await openMenuOn('src');
    fireEvent.click(screen.getByText('Copy Location'));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/proj/src'));
  });

  it('copies every selected location, one per line, in list order', async () => {
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

    // Ctrl-click builds a multi-selection; pick them out of list order.
    fireEvent.click(screen.getByText('readme.md'), { ctrlKey: true });
    fireEvent.click(screen.getByText('index.ts'), { ctrlKey: true });

    fireEvent.contextMenu(screen.getByText('index.ts'));
    await waitFor(() => expect(screen.getByText('Copy Location (2 items)')).toBeTruthy());
    fireEvent.click(screen.getByText('Copy Location (2 items)'));

    // Sorted name-ascending, directories first: index.ts precedes readme.md.
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/proj/index.ts\n/proj/readme.md'));
  });

  it('prefixes the server root for agent-relative paths', async () => {
    const listFiles = vi.fn(async () => ({
      success: true,
      files: [{ name: 'notes.txt', path: 'docs/notes.txt', isDirectory: false }],
    }));
    const getServerPath = vi.fn(async () => ({ success: true, path: '/agents/a1' }));
    (window as any).server = { files: { listFiles, getServerPath, readFile } };

    render(<WorkerFilesPanel agentId="a1" />);
    await waitFor(() => expect(screen.getByText('notes.txt')).toBeTruthy());

    await openMenuOn('notes.txt');
    fireEvent.click(screen.getByText('Copy Location'));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/agents/a1/docs/notes.txt'));
  });

  it('confirms the copy in place, then closes the menu', async () => {
    vi.useFakeTimers();
    try {
      render(<WorkerFilesPanel rootPath="/proj" />);
      await vi.waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

      fireEvent.contextMenu(screen.getByText('readme.md'));
      await vi.waitFor(() => expect(screen.getByText('Copy Location')).toBeTruthy());
      fireEvent.click(screen.getByText('Copy Location'));

      await vi.waitFor(() => expect(screen.getByText('Copied')).toBeTruthy());
      await vi.advanceTimersByTimeAsync(1300);
      expect(screen.queryByText('Copied')).toBeNull();
      expect(screen.queryByText(/^Copy Location/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to the clicked row when a refresh drops it from the list', async () => {
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());
    await openMenuOn('readme.md');

    // The directory changes under the open menu: readme.md is gone, so the
    // selected path no longer resolves against the list.
    listDir.mockResolvedValue({ success: true, files: [FILES[0]] });
    fireEvent.click(screen.getByTitle('Refresh'));
    await waitFor(() => expect(screen.queryByText('readme.md')).toBeNull());

    fireEvent.click(screen.getByText(/^Copy Location/));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/proj/readme.md'));
  });

  it('reports a clipboard failure instead of pretending it copied', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

    await openMenuOn('readme.md');
    fireEvent.click(screen.getByText('Copy Location'));

    await waitFor(() => expect(screen.getByText('Copy failed')).toBeTruthy());
    expect(screen.queryByText('Copied')).toBeNull();
  });
});

describe('WorkerFilesPanel — folder drag-and-drop upload', () => {
  // Minimal FileSystem Entry API fakes, mirroring what Chromium hands a drop
  // handler: each DataTransferItem resolves to a file or directory entry.
  const fileEntry = (name: string, contents: string) => ({
    isFile: true,
    isDirectory: false,
    name,
    file: (resolve: (f: File) => void) => resolve(new File([contents], name)),
  });
  const dirEntry = (name: string, children: unknown[]) => {
    let drained = false;
    return {
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => ({
        readEntries: (resolve: (e: unknown[]) => void) => {
          const batch = drained ? [] : children;
          drained = true;
          resolve(batch);
        },
      }),
    };
  };
  const dataTransferOf = (entries: unknown[], files: File[] = []) => ({
    items: entries.map((entry) => ({ kind: 'file', webkitGetAsEntry: () => entry })),
    files,
    types: ['Files'],
  });

  const writeFile = vi.fn(async () => ({ success: true }));

  beforeEach(() => {
    (window as any).server = { files: { listDir, readFile, writeFile } };
  });

  it('uploads a dropped folder recursively, preserving its structure', async () => {
    const { container } = render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

    const dropped = dirEntry('myfolder', [
      fileEntry('top.txt', 'top'),
      dirEntry('sub', [fileEntry('deep.txt', 'deep')]),
    ]);
    // Chromium also lists the folder itself as an unreadable pseudo-File in
    // dataTransfer.files — the pre-fix code read it and blew up.
    const dirPseudoFile = new File([], 'myfolder');
    Object.defineProperty(dirPseudoFile, 'arrayBuffer', {
      value: () => Promise.reject(new DOMException(
        'A requested file or directory could not be found at the time an operation was processed.',
        'NotFoundError',
      )),
    });

    fireEvent.drop(container.firstChild as Element, {
      dataTransfer: dataTransferOf([dropped], [dirPseudoFile]),
    });

    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(writeFile).toHaveBeenCalledWith('/proj/myfolder/top.txt', 'top', undefined);
    expect(writeFile).toHaveBeenCalledWith('/proj/myfolder/sub/deep.txt', 'deep', undefined);
    expect(screen.queryByText(/NotFoundError/)).toBeNull();
  });

  it('still uploads plain dropped files at the drop directory', async () => {
    const { container } = render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

    fireEvent.drop(container.firstChild as Element, {
      dataTransfer: dataTransferOf([fileEntry('notes.txt', 'hi')]),
    });

    await waitFor(() => expect(writeFile).toHaveBeenCalledWith('/proj/notes.txt', 'hi', undefined));
  });

  it('surfaces a failed write with the file path instead of swallowing it', async () => {
    writeFile.mockResolvedValueOnce({ success: false, error: 'disk full' } as any);
    const { container } = render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());

    fireEvent.drop(container.firstChild as Element, {
      dataTransfer: dataTransferOf([fileEntry('notes.txt', 'hi')]),
    });

    await waitFor(() => expect(screen.getByText(/Failed to upload notes.txt: disk full/)).toBeTruthy());
  });
});

describe('WorkerFilesPanel — typing a location in the path bar', () => {
  const SHOTS = [
    { name: 'a.png', path: '/up/a.png', isDirectory: false, size: 3 },
    { name: 'notes.txt', path: '/up/notes.txt', isDirectory: false, size: 5 },
  ];
  const statPath = vi.fn();

  beforeEach(() => {
    listDir.mockImplementation(async (path: string) => {
      if (path === '/proj') return { success: true, files: FILES };
      if (path === '/up') return { success: true, files: SHOTS };
      return { success: false, error: '{"success":false,"error":"Path is not a directory"}' };
    });
    statPath.mockReset().mockImplementation(async (path: string) => {
      if (path === '/proj' || path === '/up') return { success: true, isDirectory: true };
      const file = [...FILES, ...SHOTS].find((f) => f.path === path);
      return file ? { success: true, isDirectory: false, size: file.size } : { success: false, error: 'Path not found' };
    });
    (window as any).server = { files: { listDir, readFile, statPath } };
    // jsdom has no layout, so no scrollIntoView; revealing the row calls it.
    Element.prototype.scrollIntoView = vi.fn();
  });

  const typeLocation = async (location: string) => {
    render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());
    const input = screen.getByPlaceholderText('Path to browse…');
    fireEvent.change(input, { target: { value: location } });
    fireEvent.submit(input.closest('form')!);
    return input as HTMLInputElement;
  };

  it('opens a file in another folder, revealed and selected in that folder', async () => {
    const input = await typeLocation('/up/notes.txt');
    await waitFor(() =>
      expect(screen.getByTestId('code-editor').textContent).toContain('contents of /up/notes.txt'),
    );
    expect(listDir).not.toHaveBeenCalledWith('/up/notes.txt');
    expect(listDir).toHaveBeenCalledWith('/up');
    await waitFor(() => expect(screen.getByText('1 selected')).toBeTruthy());
    expect(input.value).toBe('/up');
    expect(screen.queryByText(/not a directory/)).toBeNull();
  });

  it('opens a file in the folder already listed', async () => {
    await typeLocation('/proj/index.ts');
    await waitFor(() =>
      expect(screen.getByTestId('code-editor').textContent).toContain('contents of /proj/index.ts'),
    );
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('still browses a typed directory', async () => {
    await typeLocation('/up');
    await waitFor(() => expect(screen.getByText('notes.txt')).toBeTruthy());
    expect(screen.queryByTestId('code-editor')).toBeNull();
  });
});

describe('WorkerFilesPanel — recent locations in the path bar', () => {
  const statPath = vi.fn();

  beforeEach(() => {
    recents.reset();
    listDir.mockImplementation(async (path: string) => ({ success: true, files: path === '/proj' ? FILES : [] }));
    statPath.mockReset().mockImplementation(async (path: string) => {
      if (path === '/proj' || path === '/srv/logs') return { success: true, isDirectory: true };
      const f = FILES.find((x) => x.path === path);
      return f ? { success: true, isDirectory: false, size: f.size } : { success: false, error: 'Path not found' };
    });
    (window as any).server = { files: { listDir, readFile, statPath } };
    Element.prototype.scrollIntoView = vi.fn();
  });

  const mount = async () => {
    const view = render(<WorkerFilesPanel rootPath="/proj" />);
    await waitFor(() => expect(screen.getByText('readme.md')).toBeTruthy());
    return { ...view, input: screen.getByPlaceholderText('Path to browse…') as HTMLInputElement };
  };

  it('offers typed folders and opened files from the server; picking one goes there', async () => {
    const first = await mount();
    fireEvent.change(first.input, { target: { value: '/srv/logs' } });
    fireEvent.submit(first.input.closest('form')!);
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/srv/logs'));
    first.unmount();

    // A fresh mount (another tab, another device) reads the list back.
    const { input } = await mount();
    fireEvent.click(screen.getByText('readme.md'));
    await waitFor(() => expect(screen.getByTestId('code-editor')).toBeTruthy());

    fireEvent.focus(input);
    await waitFor(() =>
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['/proj/readme.md', '/srv/logs']),
    );

    listDir.mockClear();
    fireEvent.click(screen.getByRole('option', { name: /\/srv\/logs/ }));
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/srv/logs'));
    expect(input.value).toBe('/srv/logs');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('narrows to what is typed and picks with the keyboard', async () => {
    recents.seed([{ path: '/srv/logs', isDirectory: true }, { path: '/proj/index.ts', isDirectory: false }]);
    const { input } = await mount();
    fireEvent.focus(input);
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2));
    fireEvent.change(input, { target: { value: 'index' } });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['/proj/index.ts']);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(screen.getByTestId('code-editor').textContent).toContain('contents of /proj/index.ts'),
    );
  });

  it('removes a suggestion with its ×, on the server too', async () => {
    recents.seed([{ path: '/srv/logs', isDirectory: true }]);
    const { input } = await mount();
    fireEvent.focus(input);
    fireEvent.click(await screen.findByLabelText('Remove /srv/logs from recent'));
    expect(screen.queryByRole('listbox')).toBeNull();
    await act(async () => {}); // the server's answer
    expect(recents.list()).toEqual([]);
    expect(listDir).not.toHaveBeenCalledWith('/srv/logs');
  });
});
