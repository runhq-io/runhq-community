/**
 * LazyReviewEditor — the code-split boundary for the review editor.
 *
 * This is the ONLY module outside `reviewEditor/` that may import the editor,
 * and it does so through a dynamic import. Everything behind it — the workspace,
 * the diff renderer, and the CodeMirror language grammars its syntax
 * highlighting needs — is fetched the first time a reviewer opens the editor,
 * never as part of the initial bundle.
 */
import React from 'react';
import { Loader } from 'lucide-react';
import { ChunkLoadFailed, lazyChunk } from '../lazyChunk';
import type { ReviewEditorProps } from './ReviewEditor';

const Loading: React.FC = () => (
  <div className="flex-1 flex items-center justify-center">
    <div className="flex items-center gap-2 text-xs text-slate-400">
      <Loader className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading editor…
    </div>
  </div>
);

export const LazyReviewEditor = lazyChunk<ReviewEditorProps>(
  () => import('./ReviewEditor').then((m) => m.ReviewEditor),
  {
    renderLoading: () => <Loading />,
    renderError: () => <ChunkLoadFailed what="the review editor" />,
  },
);

export default LazyReviewEditor;
