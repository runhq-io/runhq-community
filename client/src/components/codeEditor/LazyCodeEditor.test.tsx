// @vitest-environment jsdom
/**
 * The lazy boundary in front of the CodeMirror editor. What matters is that
 * deferring the module didn't change the contract WorkerFilesPanel depends on:
 * the editor still mounts, and the imperative `CodeEditorHandle` still reaches
 * the caller through the dynamic import.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import React, { createRef } from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import LazyCodeEditor, { type CodeEditorHandle } from './LazyCodeEditor';

// jsdom lacks Range.getClientRects, which CodeMirror calls during measurement.
beforeEach(() => {
  if (!Range.prototype.getClientRects) {
    // @ts-expect-error test shim
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} });
    // @ts-expect-error test shim
    Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 });
  }
});

/**
 * A fresh copy of the module, for a test that stages a failed import. The
 * first import attempt is shared by every mount of the surface (lazyChunk), so
 * once an earlier test loaded the editor, this module's copy never imports
 * again — a failure has to be staged on a copy that has not.
 */
async function freshLazyCodeEditor() {
  vi.resetModules();
  return (await import('./LazyCodeEditor')).default;
}

describe('LazyCodeEditor', () => {
  it('mounts the real editor once the chunk resolves', async () => {
    render(<LazyCodeEditor value="const a = 1;" onChange={vi.fn()} filename="a.ts" />);
    await waitFor(() => expect(document.querySelector('.cm-editor')).toBeTruthy());
    expect(document.body.textContent).toContain('const a = 1;');
  });

  it('forwards the imperative handle through the dynamic import', async () => {
    const ref = createRef<CodeEditorHandle>();
    render(<LazyCodeEditor ref={ref} value="x" onChange={vi.fn()} filename="a.ts" />);
    await waitFor(() => expect(ref.current).not.toBeNull());
    expect(typeof ref.current?.openSearch).toBe('function');
    expect(typeof ref.current?.gotoLine).toBe('function');
  });

  it('honours read-only, so a review surface can never be typed into', async () => {
    render(<LazyCodeEditor value="x" onChange={vi.fn()} filename="a.ts" readOnly />);
    await waitFor(() => expect(document.querySelector('.cm-content')).toBeTruthy());
    expect(document.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('false');
  });

  it('shows the reload fallback instead of unmounting the panel when the chunk fails', async () => {
    const LazyCodeEditor = await freshLazyCodeEditor();
    // A deploy replaced the assets, or the network dropped: the import rejects.
    vi.spyOn(React, 'lazy').mockImplementationOnce(
      () => React.lazy(() => Promise.reject(new Error('chunk load failed'))) as never,
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<LazyCodeEditor value="x" onChange={vi.fn()} filename="a.ts" />);
    await waitFor(() => expect(screen.getByText('Couldn’t load the editor')).toBeTruthy());
    // The one action offered is the one that recovers a lost chunk. A "Retry"
    // that re-imports cannot: the browser memoises the failed module fetch for
    // the life of the document (see lazyChunk's module comment).
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    spy.mockRestore();
  });

  it('RECOVERS on its own when the user opens a different file', async () => {
    const LazyCodeEditor = await freshLazyCodeEditor();
    // The explorer opens every file through this one component, so a failure
    // must not outlive the file it happened on. This models the failure the
    // fresh attempt CAN recover — the component threw, the module is fine.
    // (A chunk that failed to FETCH stays failed in the browser's module map
    // until a reload, which staleDeployReload performs; this test's mocked
    // rejection cannot tell the two apart, so read it as the former.)
    vi.spyOn(React, 'lazy').mockImplementationOnce(
      () => React.lazy(() => Promise.reject(new Error('component threw'))) as never,
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rerender } = render(<LazyCodeEditor value="a" onChange={vi.fn()} filename="a.py" />);
    await waitFor(() => expect(screen.getByText('Couldn’t load the editor')).toBeTruthy());

    rerender(<LazyCodeEditor value="print(1)" onChange={vi.fn()} filename="b.py" />);

    await waitFor(() => expect(document.querySelector('.cm-editor')).toBeTruthy());
    expect(screen.queryByText('Couldn’t load the editor')).toBeNull();
    expect(document.body.textContent).toContain('print(1)');
    spy.mockRestore();
  });

  it('keeps ONE editor instance while the chunk is healthy', async () => {
    // The reset only applies to a held failure: switching files must keep
    // dispatching into the same EditorView (its undo history, scroll position
    // and search panel live there), not remount the editor.
    const { rerender } = render(<LazyCodeEditor value="a = 1" onChange={vi.fn()} filename="a.py" />);
    await waitFor(() => expect(document.querySelector('.cm-editor')).toBeTruthy());
    const first = document.querySelector('.cm-editor');

    rerender(<LazyCodeEditor value="b = 2" onChange={vi.fn()} filename="b.py" />);
    await waitFor(() => expect(document.body.textContent).toContain('b = 2'));

    expect(document.querySelector('.cm-editor')).toBe(first);
  });
});
