/**
 * LazyCodeBrowser — the code-split boundary for the repository file browser.
 *
 * Same reasoning as `LazyReviewEditor`: the browser pulls the CodeMirror
 * language grammars in for syntax highlighting, and nobody should download
 * those to open the app. Sharing the `lazyChunk` helper means it also shares the
 * retry-that-actually-retries behaviour.
 */
import React from 'react';
import { Loader } from 'lucide-react';
import { ChunkLoadFailed, lazyChunk } from '../lazyChunk';
import type { CodeBrowserProps } from './CodeBrowser';

const Loading: React.FC = () => (
  <div className="flex-1 flex items-center justify-center">
    <div className="flex items-center gap-2 text-xs text-slate-400">
      <Loader className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading code…
    </div>
  </div>
);

export const LazyCodeBrowser = lazyChunk<CodeBrowserProps>(
  () => import('./CodeBrowser').then((m) => m.CodeBrowser),
  {
    renderLoading: () => <Loading />,
    renderError: () => <ChunkLoadFailed what="the code browser" />,
  },
);

export default LazyCodeBrowser;
