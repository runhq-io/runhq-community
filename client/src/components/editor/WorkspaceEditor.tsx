/**
 * WorkspaceEditor — an editable VS Code-shaped workspace over the project's
 * WORKING TREE.
 *
 * The counterpart to the review surfaces: those read committed revisions and
 * refuse to write. This one reads and writes the live files, which changes what
 * the UI owes the user — unsaved work has to be visible, saving has to report
 * whether it landed, and closing a modified file has to ask.
 *
 * Reuses the tab model, quick open and lazy-chunk helper the review editor
 * introduced; the editor pane is the same CodeMirror component the Files tab
 * uses, in its normal writable mode.
 */
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AlertTriangle, FileCode2, FolderTree, Loader, RotateCw, Save, Search } from 'lucide-react';
import LazyCodeEditor, { type CodeEditorHandle } from '../codeEditor/LazyCodeEditor';
import { ReviewTabs } from '../reviewEditor/ReviewTabs';
import { QuickOpen } from '../reviewEditor/QuickOpen';
import { tabsReducer, emptyTabs } from '../reviewEditor/tabsModel';
import { readTabs, writeTabs } from './bufferStore';
import { languageLabel } from '../reviewEditor/languageLabel';
import { useWorkspaceTree, type WorkspaceEntry } from './useWorkspaceTree';
import { useOpenDocuments, isDirty, isEditable } from './useOpenDocuments';
import { WorkspaceTreeView } from './WorkspaceTreeView';
import { SearchPanel, type SearchHit, type SearchOptions, type SearchState } from './SearchPanel';

export interface WorkspaceEditorProps {
  /** Absolute path of the project folder on the workspace server. */
  root: string;
  listDir: (path: string) => Promise<{ success: boolean; files?: WorkspaceEntry[]; error?: string }>;
  readFile: (path: string) => Promise<{ success: boolean; content?: string; error?: string }>;
  writeFile: (path: string, content: string) => Promise<{ success: boolean; error?: string }>;
  /** Identity of this file set — see `bufferKey`. Buffers are remembered under it. */
  bufferKey: string;
  /**
   * Search this project's files. Deliberately takes no location: the workspace
   * server derives the folder from the project itself, and a second, separate
   * notion of "where" on this side is exactly how the two came to disagree.
   */
  searchFiles: (
    query: string,
    opts?: {
      glob?: string;
      exclude?: string;
      regex?: boolean;
      caseSensitive?: boolean;
      wholeWord?: boolean;
      limit?: number;
    },
  ) => Promise<{ success: boolean; matches?: SearchHit[]; truncated?: boolean; error?: string }>;
  /** Every path in this project, for quick open. */
  findFiles: (glob?: string) => Promise<{ success: boolean; paths?: string[]; error?: string }>;
}

type SideView = 'files' | 'search';

/** Absolute path for a project-relative one (what search and find return). */
function absolute(root: string, relative: string): string {
  return `${root.replace(/\/$/, '')}/${relative.replace(/^\//, '')}`;
}

/** Path shown in the UI: relative to the project root, which is what people say. */
function relative(root: string, abs: string): string {
  const base = root.replace(/\/$/, '');
  return abs.startsWith(base) ? abs.slice(base.length).replace(/^\//, '') : abs;
}

export const WorkspaceEditor: React.FC<WorkspaceEditorProps> = ({
  root,
  listDir,
  readFile,
  writeFile,
  searchFiles,
  findFiles,
  bufferKey,
}) => {
  const [tabs, dispatch] = useReducer(tabsReducer, bufferKey, (k) => readTabs(k) ?? emptyTabs);
  const [side, setSide] = useState<SideView>('files');
  const [search, setSearch] = useState<SearchState>({ status: 'idle' });
  const [quickOpen, setQuickOpen] = useState(false);
  // Bumped to hand focus to the search box; the seed is the editor selection
  // captured at that moment.
  const [searchFocus, setSearchFocus] = useState(0);
  const [searchSeed, setSearchSeed] = useState('');
  const [allPaths, setAllPaths] = useState<string[]>([]);
  const [closing, setClosing] = useState<string | null>(null);
  const tree = useWorkspaceTree(root, listDir);
  const documents = useOpenDocuments(readFile, writeFile, bufferKey);
  const editorRef = useRef<CodeEditorHandle | null>(null);
  /**
   * Bumped when the editor's imperative handle arrives.
   *
   * The editor is behind a lazy chunk, so on the first open the handle is NOT
   * there when the "jump to this line" effect below first runs — and a ref
   * landing later re-renders nothing, so that effect never ran again and the
   * jump was silently dropped. It took a SECOND click on a search result to go
   * anywhere, which is the click after the one that mattered.
   */
  const [editorReady, setEditorReady] = useState(0);
  const attachEditor = useCallback((handle: CodeEditorHandle | null) => {
    editorRef.current = handle;
    if (handle) setEditorReady((n) => n + 1);
  }, []);
  const rootEl = useRef<HTMLDivElement>(null);

  const activePath = tabs.activeId;
  const activeDoc = activePath ? documents.docs.get(activePath) : undefined;
  const dirtyPaths = useMemo(
    () => new Set([...documents.docs.values()].filter(isDirty).map((d) => d.path)),
    [documents.docs],
  );

  const openFile = useCallback(
    (path: string, pin: boolean) => {
      dispatch({ type: pin ? 'pin' : 'preview', id: path });
      documents.open(path);
      setQuickOpen(false);
    },
    [documents],
  );

  // The quick-open index: names only, one call per project.
  useEffect(() => {
    let cancelled = false;
    findFiles()
      .then((res) => {
        if (!cancelled) setAllPaths(res.paths ?? []);
      })
      .catch(() => {
        if (!cancelled) setAllPaths([]);
      });
    return () => {
      cancelled = true;
    };
  }, [findFiles]);

  useEffect(() => {
    writeTabs(bufferKey, tabs);
  }, [bufferKey, tabs]);

  // The active tab always has a document. Tabs and documents are remembered
  // separately, so a tab can come back pointing at a document that isn't there
  // — and the pane's answer to "no document" is a spinner that nothing would
  // ever end. Opening it is a no-op when the document already exists.
  useEffect(() => {
    if (activePath) documents.open(activePath);
  }, [activePath, documents.open]);

  useEffect(() => {
    rootEl.current?.focus({ preventScroll: true });
  }, []);

  // The unload prompt is installed by the buffer store, not here: the buffers
  // outlive this pane, so a listener owned by it would be removed exactly when
  // there is off-screen work to protect.

  /**
   * Run a search, ignoring anything but the newest one.
   *
   * Searches are not cancellable — the workspace server keeps scanning whether
   * or not anyone is still listening — so two runs can land out of order and an
   * older, slower one would otherwise overwrite the results of the newer.
   */
  const searchRun = useRef(0);
  const runSearch = useCallback(
    (query: string, opts: SearchOptions) => {
      const run = ++searchRun.current;
      setSearch({ status: 'searching' });
      searchFiles(query, {
        regex: opts.regex,
        caseSensitive: opts.caseSensitive,
        wholeWord: opts.wholeWord,
        glob: opts.include.trim() || undefined,
        exclude: opts.exclude.trim() || undefined,
      })
        .then((res) => {
          if (run !== searchRun.current) return;
          if (!res.success) {
            setSearch({ status: 'error', message: res.error || 'Search failed' });
            return;
          }
          setSearch({ status: 'done', hits: res.matches ?? [], truncated: !!res.truncated });
        })
        .catch((err: unknown) => {
          if (run !== searchRun.current) return;
          setSearch({
            status: 'error',
            message: err instanceof Error ? err.message : 'Search failed',
          });
        });
    },
    [searchFiles],
  );

  /**
   * Show the search view with the cursor in its box, optionally carrying the
   * editor's selection. Both ways in (the tab and Cmd/Ctrl+Shift+F) go through
   * here so they behave identically.
   */
  const openSearch = useCallback((seed: string) => {
    setSide('search');
    setSearchSeed(seed);
    setSearchFocus((n) => n + 1);
  }, []);

  const clearSearch = useCallback(() => {
    // Bump the run so an in-flight search cannot repopulate what was cleared.
    searchRun.current++;
    setSearch({ status: 'idle' });
  }, []);

  // The line a search result pointed at, applied once its file has loaded.
  // Held rather than applied immediately because the editor for that file may
  // not exist yet when the result is clicked.
  const [pendingLine, setPendingLine] = useState<
    { path: string; line: number; columns?: { from: number; to: number } } | null
  >(null);

  const openHit = useCallback(
    (hit: SearchHit) => {
      const path = absolute(root, hit.file);
      tree.reveal(path);
      openFile(path, true);
      // A result on line 500 that opens at line 1 has not answered the search.
      // The first match's columns come along so the opened file SELECTS the
      // match — `contentOffset` puts them back on the real line, which is not
      // the same as the returned one when a long line was windowed.
      const first = hit.ranges?.[0];
      const offset = hit.contentOffset ?? 0;
      setPendingLine({
        path,
        line: hit.line,
        columns: first ? { from: first.start + offset, to: first.end + offset } : undefined,
      });
    },
    [root, tree, openFile],
  );

  useEffect(() => {
    if (!pendingLine || pendingLine.path !== activePath) return;
    if (!isEditable(activeDoc)) return;
    // Keep the request pending rather than dropping it: `attachEditor` re-runs
    // this effect the moment the lazy editor hands over its handle.
    const editor = editorRef.current;
    if (!editor) return;
    editor.revealLine(pendingLine.line, pendingLine.columns);
    setPendingLine(null);
  }, [pendingLine, activePath, activeDoc, editorReady]);

  /** Close, asking first when it would throw away edits. */
  const requestClose = useCallback(
    (path: string) => {
      if (dirtyPaths.has(path)) {
        setClosing(path);
        return;
      }
      dispatch({ type: 'close', id: path });
      documents.close(path);
    },
    [dirtyPaths, documents],
  );

  const save = useCallback(async () => {
    if (activePath) await documents.save(activePath);
  }, [activePath, documents]);

  /**
   * Typing PINS the tab, as it does in VS Code.
   *
   * Without this, editing the replaceable preview tab and then single-clicking
   * another file drops the tab while its unsaved document lives on: the work is
   * still there, still counted as unsaved, with nothing on screen pointing at
   * it. A file you have typed into is a file you are working on.
   */
  const editActive = useCallback(
    (content: string) => {
      if (!activePath) return;
      documents.edit(activePath, content);
      dispatch({ type: 'pin', id: activePath });
    },
    [activePath, documents],
  );

  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      setQuickOpen(true);
    } else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      // As in VS Code: the shortcut also puts the cursor in the box, carrying
      // whatever is selected in the editor. Opening a search panel you then
      // have to click into is half a shortcut.
      openSearch(editorRef.current?.selectedText() || '');
    } else if (e.key === 'Escape' && quickOpen) {
      e.preventDefault();
      setQuickOpen(false);
    }
    // Cmd/Ctrl+S is handled inside CodeEditor via its own keymap (onSave).
  };

  const quickOpenEntries = useMemo(
    () => allPaths.map((p) => ({ id: absolute(root, p), path: p })),
    [allPaths, root],
  );

  return (
    <div
      ref={rootEl}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-testid="workspace-editor"
      className="relative flex-1 min-h-0 flex flex-col bg-slate-950 outline-none"
    >
      <div className="flex-1 min-h-0 flex">
        <aside className="w-64 shrink-0 border-r border-slate-800 bg-slate-900 flex flex-col min-h-0">
          <div className="shrink-0 flex items-center border-b border-slate-800">
            <button
              type="button"
              onClick={() => setSide('files')}
              aria-pressed={side === 'files'}
              aria-label="Show file tree"
              className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 text-[11px] ${
                side === 'files' ? 'text-white bg-slate-800' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <FolderTree className="w-3.5 h-3.5" aria-hidden="true" /> Files
            </button>
            <button
              type="button"
              onClick={() => openSearch('')}
              aria-pressed={side === 'search'}
              aria-label="Search across files"
              title="Search across files (Cmd/Ctrl+Shift+F)"
              className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 text-[11px] ${
                side === 'search' ? 'text-white bg-slate-800' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Search className="w-3.5 h-3.5" aria-hidden="true" /> Search
            </button>
          </div>

          {/*
            * Both views stay MOUNTED and the inactive one is hidden. A query,
            * its modifiers and the collapsed files live in the search panel;
            * unmounting it on a trip to the file tree threw all of that away
            * while leaving the results on screen — a result set you could no
            * longer re-run, narrow, or even read the query of.
            */}
          <div
            className={side === 'files' ? 'flex-1 min-h-0 overflow-y-auto' : 'hidden'}
          >
            <WorkspaceTreeView
              root={root}
              tree={tree}
              activePath={activePath}
              dirtyPaths={dirtyPaths}
              onOpenFile={(entry) => openFile(entry.path, false)}
              onPinFile={(entry) => openFile(entry.path, true)}
            />
          </div>
          <div className={side === 'search' ? 'flex-1 min-h-0' : 'hidden'}>
            <SearchPanel
              state={search}
              onSearch={runSearch}
              onOpenHit={openHit}
              onClear={clearSearch}
              focusToken={searchFocus}
              seed={searchSeed}
            />
          </div>
        </aside>

        <div className="flex-1 min-w-0 flex flex-col">
          <ReviewTabs
            tabs={tabs.tabs}
            activeId={tabs.activeId}
            onActivate={(id) => dispatch({ type: 'activate', id })}
            onPin={(id) => dispatch({ type: 'pin', id })}
            onClose={requestClose}
          />

          {!activePath ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 text-slate-600">
              <FileCode2 className="w-7 h-7" aria-hidden="true" />
              <p className="text-[13px]">Select a file to edit</p>
              <p className="text-[11px] text-slate-700">
                Cmd/Ctrl+P to go to a file · Cmd/Ctrl+Shift+F to search · Cmd/Ctrl+S to save
              </p>
            </div>
          ) : (
            <>
              <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-b border-slate-800 bg-slate-900">
                <span className="font-mono text-[11px] text-slate-400 truncate flex-1 min-w-0">
                  {relative(root, activePath)}
                  {isDirty(activeDoc) && <span className="ml-1.5 text-amber-400">●</span>}
                </span>
                {!isEditable(activeDoc) && (
                  <span className="shrink-0 text-[11px] text-slate-500">read-only</span>
                )}
                <button
                  type="button"
                  onClick={() => documents.revert(activePath)}
                  disabled={!isDirty(activeDoc) && !(activePath && documents.isStale(activePath))}
                  title="Discard edits and re-read from disk"
                  className="shrink-0 inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-40 disabled:hover:bg-transparent"
                >
                  <RotateCw className="w-3 h-3" aria-hidden="true" /> Revert
                </button>
                {activePath && documents.isStale(activePath) && (
                  <button
                    type="button"
                    onClick={() => void documents.save(activePath, { force: true })}
                    title="Write my version over the one now on disk"
                    className="shrink-0 inline-flex items-center gap-1 rounded border border-amber-500/60 px-2 py-1 text-[11px] text-amber-300 hover:bg-amber-500/10"
                  >
                    Overwrite
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void save()}
                  disabled={!isDirty(activeDoc) || activeDoc?.status === 'saving'}
                  title="Save (Cmd/Ctrl+S)"
                  className="shrink-0 inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-100 bg-blue-600/80 hover:bg-blue-500 disabled:opacity-40 disabled:hover:bg-blue-600/80"
                >
                  <Save className="w-3 h-3" aria-hidden="true" />
                  {activeDoc?.status === 'saving' ? 'Saving…' : 'Save'}
                </button>
              </div>

              {activeDoc?.error && (
                <div className="shrink-0 flex items-start gap-1.5 px-3 py-1.5 bg-amber-500/10 text-[11px] text-amber-300">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" aria-hidden="true" />
                  <span className="break-words">{activeDoc.error}</span>
                </div>
              )}

              {!activeDoc || activeDoc.status === 'loading' ? (
                <div className="flex-1 flex items-center justify-center">
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <Loader className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading file…
                  </div>
                </div>
              ) : activeDoc.status === 'binary' ? (
                <div className="flex-1 flex flex-col items-center justify-center gap-2 text-slate-500">
                  <p className="text-[12px]">Binary file — not shown.</p>
                  <p className="text-[11px] text-slate-600 max-w-xs text-center">
                    Editing it here would rewrite it as text and destroy it.
                  </p>
                </div>
              ) : activeDoc.status === 'unreadable' ? (
                // NOT an empty editor: a blank writable pane over a file we
                // never read means one save truncates it.
                <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
                  <AlertTriangle className="w-7 h-7 text-amber-400" aria-hidden="true" />
                  <p className="text-sm text-slate-300">Couldn’t open this file</p>
                  <p className="text-[11px] text-slate-500 break-words max-w-sm">{activeDoc.error}</p>
                  <button
                    type="button"
                    onClick={() => documents.revert(activePath)}
                    className="px-3 py-1.5 rounded text-sm bg-blue-300 hover:bg-blue-200 text-slate-950"
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <LazyCodeEditor
                  ref={attachEditor}
                  key={activePath}
                  value={activeDoc.content}
                  onChange={editActive}
                  onSave={() => void save()}
                  filename={activePath}
                  className="flex-1 min-h-0 overflow-hidden"
                />
              )}
            </>
          )}
        </div>
      </div>

      <footer className="shrink-0 flex items-center gap-3 px-3 py-1 border-t border-slate-800 bg-slate-900 text-[11px] text-slate-500">
        <span className="font-mono truncate">{relative(root, activePath ?? root) || '/'}</span>
        {activePath && <span>{languageLabel(activePath)}</span>}
        {dirtyPaths.size > 0 && (
          <span className="text-amber-400">
            {dirtyPaths.size} unsaved {dirtyPaths.size === 1 ? 'file' : 'files'}
          </span>
        )}
        <span className="ml-auto">Editing the working tree</span>
      </footer>

      {quickOpen && (
        <QuickOpen
          entries={quickOpenEntries}
          label="Go to file"
          onPick={(id) => {
            tree.reveal(id);
            openFile(id, true);
          }}
          onClose={() => setQuickOpen(false)}
        />
      )}

      {closing && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-slate-950/60">
          <div
            role="dialog"
            aria-label="Unsaved changes"
            className="w-[min(420px,90%)] rounded-md border border-slate-700 bg-slate-900 p-4 shadow-2xl"
          >
            <p className="text-sm text-slate-100">Save changes before closing?</p>
            <p className="mt-1 text-[11px] font-mono text-slate-400 break-all">
              {relative(root, closing)}
            </p>
            <div className="mt-3 flex items-center gap-2 justify-end">
              <button
                type="button"
                onClick={() => setClosing(null)}
                className="px-3 py-1.5 rounded text-[12px] border border-slate-600 text-slate-200 hover:bg-slate-700/50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  dispatch({ type: 'close', id: closing });
                  documents.close(closing);
                  setClosing(null);
                }}
                className="px-3 py-1.5 rounded text-[12px] border border-slate-600 text-rose-300 hover:bg-slate-700/50"
              >
                Discard
              </button>
              <button
                type="button"
                onClick={() => {
                  const path = closing;
                  void documents.save(path).then((ok) => {
                    // Only drop the file once NOTHING is left unsaved. `ok`
                    // alone is not enough: the editor stays writable while the
                    // write is in flight, so anything typed after Save was
                    // pressed never reached disk and closing would discard it.
                    if (!ok || documents.dirtyPaths().includes(path)) return;
                    dispatch({ type: 'close', id: path });
                    documents.close(path);
                  });
                  setClosing(null);
                }}
                className="px-3 py-1.5 rounded text-[12px] bg-blue-300 hover:bg-blue-200 text-slate-950"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default WorkspaceEditor;
