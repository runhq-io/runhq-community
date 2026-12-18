// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import CodeEditor, { type CodeEditorHandle } from './CodeEditor';

// jsdom lacks Range.getClientRects, which CodeMirror calls during measurement.
beforeEach(() => {
  if (!Range.prototype.getClientRects) {
    // @ts-expect-error test shim
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} });
    // @ts-expect-error test shim
    Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 });
  }
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('CodeEditor', () => {
  it('renders the provided value into a CodeMirror editor', () => {
    act(() => {
      root.render(<CodeEditor value="hello world" onChange={() => {}} filename="a.txt" />);
    });
    const editor = container.querySelector('.cm-editor');
    expect(editor).toBeTruthy();
    expect(container.querySelector('.cm-content')?.textContent).toContain('hello world');
  });

  it('updates the document when the value prop changes externally', () => {
    act(() => {
      root.render(<CodeEditor value="first" onChange={() => {}} filename="a.txt" />);
    });
    act(() => {
      root.render(<CodeEditor value="second" onChange={() => {}} filename="a.txt" />);
    });
    expect(container.querySelector('.cm-content')?.textContent).toContain('second');
    expect(container.querySelector('.cm-content')?.textContent).not.toContain('first');
  });

  it('does not fire onChange for purely external value updates', () => {
    const onChange = vi.fn();
    act(() => {
      root.render(<CodeEditor value="a" onChange={onChange} filename="a.txt" />);
    });
    onChange.mockClear();
    act(() => {
      root.render(<CodeEditor value="b" onChange={onChange} filename="a.txt" />);
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('opens the find/replace panel when openSearch() is called on the ref', () => {
    const ref = React.createRef<CodeEditorHandle>();
    act(() => {
      root.render(<CodeEditor ref={ref} value="hello world" onChange={() => {}} filename="a.txt" />);
    });
    expect(container.querySelector('.cm-search')).toBeFalsy();
    act(() => {
      ref.current?.openSearch();
    });
    const panel = container.querySelector('.cm-search');
    expect(panel).toBeTruthy();
    // The panel must expose both a find field and a replace field.
    expect(panel?.querySelector('input[name="search"]')).toBeTruthy();
    expect(panel?.querySelector('input[name="replace"]')).toBeTruthy();
  });

  it('opens the go-to-line prompt when gotoLine() is called on the ref', () => {
    const ref = React.createRef<CodeEditorHandle>();
    act(() => {
      root.render(<CodeEditor ref={ref} value={'one\ntwo\nthree'} onChange={() => {}} filename="a.txt" />);
    });
    expect(container.querySelector('input[name="line"]')).toBeFalsy();
    act(() => {
      ref.current?.gotoLine();
    });
    const dialog = container.querySelector('.cm-dialog');
    expect(dialog).toBeTruthy();
    expect(dialog?.querySelector('input[name="line"]')).toBeTruthy();
  });

  it('does not soft-wrap long lines by default', () => {
    act(() => {
      root.render(<CodeEditor value={'x'.repeat(500)} onChange={() => {}} filename="a.txt" />);
    });
    expect(container.querySelector('.cm-content')?.classList.contains('cm-lineWrapping')).toBe(false);
  });

  it('soft-wraps long lines when wrap is enabled', () => {
    act(() => {
      root.render(<CodeEditor value={'x'.repeat(500)} onChange={() => {}} filename="a.txt" wrap />);
    });
    expect(container.querySelector('.cm-content')?.classList.contains('cm-lineWrapping')).toBe(true);
  });

  it('toggles soft-wrap when the wrap prop changes without recreating the editor', () => {
    act(() => {
      root.render(<CodeEditor value={'x'.repeat(500)} onChange={() => {}} filename="a.txt" wrap={false} />);
    });
    const editorBefore = container.querySelector('.cm-editor');
    act(() => {
      root.render(<CodeEditor value={'x'.repeat(500)} onChange={() => {}} filename="a.txt" wrap />);
    });
    expect(container.querySelector('.cm-content')?.classList.contains('cm-lineWrapping')).toBe(true);
    // Same EditorView instance — reconfigured via compartment, not remounted.
    expect(container.querySelector('.cm-editor')).toBe(editorBefore);
  });
});
