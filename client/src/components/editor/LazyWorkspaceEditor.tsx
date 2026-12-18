/**
 * LazyWorkspaceEditor — the code-split boundary for the Editor tab.
 *
 * Same reasoning as the review surfaces: this pulls in CodeMirror and its
 * language grammars, which must not be part of the initial bundle.
 */
import React from 'react';
import { Loader } from 'lucide-react';
import { ChunkLoadFailed, lazyChunk } from '../lazyChunk';
import type { WorkspaceEditorProps } from './WorkspaceEditor';

const Loading: React.FC = () => (
  <div className="flex-1 flex items-center justify-center">
    <div className="flex items-center gap-2 text-xs text-slate-400">
      <Loader className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading editor…
    </div>
  </div>
);

export const LazyWorkspaceEditor = lazyChunk<WorkspaceEditorProps>(
  () => import('./WorkspaceEditor').then((m) => m.WorkspaceEditor),
  {
    renderLoading: () => <Loading />,
    renderError: () => <ChunkLoadFailed what="the editor" />,
  },
);

export default LazyWorkspaceEditor;
