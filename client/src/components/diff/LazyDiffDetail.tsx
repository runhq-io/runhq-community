/**
 * LazyDiffDetail — the code-split boundary for the review surfaces.
 *
 * `DiffDetail` reaches the CodeMirror language grammars through `highlightDiff`
 * (One Dark token colours on diff lines). Those grammars are ~950 KB shared with
 * the Files-tab editor, and Rollup can only move them out of the entry chunk if
 * EVERY path to them is dynamic — one static importer left behind pins the whole
 * graph in the initial bundle. So the Git tab imports the diff surfaces through
 * here, and the weight arrives when a reviewer opens a commit or a pull request.
 */
import React from 'react';
import { Loader } from 'lucide-react';
import { ChunkLoadFailed, lazyChunk } from '../lazyChunk';
import type { DiffDetailProps } from './DiffDetail';

const Loading: React.FC = () => (
  <div className="h-full flex items-center justify-center">
    <div className="flex items-center gap-2 text-xs text-slate-400">
      <Loader className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading changes…
    </div>
  </div>
);

export const LazyDiffDetail = lazyChunk<DiffDetailProps>(
  () => import('./DiffDetail').then((m) => m.DiffDetail),
  {
    renderLoading: () => <Loading />,
    renderError: () => <ChunkLoadFailed what="the changes" fill="h-full" />,
  },
);

export default LazyDiffDetail;
