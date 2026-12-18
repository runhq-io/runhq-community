/**
 * LazyCodeEditor — the code-split boundary for the CodeMirror editor.
 *
 * CodeMirror plus the language grammars it needs is ~950 KB of the client
 * bundle: about a seventh of everything we ship. It is reachable from exactly
 * two places — this editor, and the diff surfaces' syntax highlighting — and
 * neither is on the path a user takes to open the app. Importing it statically
 * meant every visitor downloaded a code editor before they could see their
 * dashboard.
 *
 * This wrapper keeps the API of `CodeEditor` (props and the imperative
 * `CodeEditorHandle`) and defers the module itself, so the grammars arrive when
 * a file is actually opened. `React.lazy` renders a module's component, and
 * threading a ref through it is awkward to type, so the ref travels as an
 * ordinary `innerRef` prop via `CodeEditorLazyEntry`.
 */
import React from 'react';
import { Loader2 } from 'lucide-react';
import { ChunkLoadFailed, lazyChunk } from '../lazyChunk';
// Type-only: erased at build time, so naming CodeEditor here does NOT pull
// CodeMirror back into this chunk.
import type { CodeEditorHandle, CodeEditorProps } from '../CodeEditor';

export type { CodeEditorHandle, CodeEditorProps } from '../CodeEditor';

type InnerProps = CodeEditorProps & { innerRef?: React.Ref<CodeEditorHandle> };

const Loading: React.FC = () => (
  <div className="flex-1 flex items-center justify-center">
    <Loader2 className="w-6 h-6 animate-spin text-slate-500" aria-hidden="true" />
  </div>
);

const Chunk = lazyChunk<InnerProps>(() => import('./CodeEditorLazyEntry').then((m) => m.default), {
  renderLoading: () => <Loading />,
  renderError: () => <ChunkLoadFailed what="the editor" dense />,
  // The file explorer opens one file after another through this one component.
  // A failure must not outlive the file it happened on, or every file opened
  // afterwards reads as broken too. (A chunk that failed to FETCH is a page
  // reload's to fix — see lazyChunk; this clears a component that threw.)
  resetKey: (p) => p.filename,
});

export const LazyCodeEditor = React.forwardRef<CodeEditorHandle, CodeEditorProps>(
  function LazyCodeEditor(props, ref) {
    // The caller's sizing classes move to the wrapper so the loading and error
    // states occupy exactly the space the editor will — the panel doesn't jump
    // while the chunk is in flight. The editor itself then fills the wrapper.
    return (
      <div className={`flex flex-col ${props.className ?? ''}`}>
        <Chunk {...props} className="flex-1 min-h-0 overflow-hidden" innerRef={ref} />
      </div>
    );
  },
);

export default LazyCodeEditor;
