/**
 * EditorTabView — the Editor tab's entry point.
 *
 * Binds the workspace editor to the project's folder and to the workspace
 * file API. Kept separate from `WorkspaceEditor` so that component takes plain
 * function props and can be tested without a connected server.
 */
import React, { useCallback } from 'react';
import { FolderX } from 'lucide-react';
import { LazyWorkspaceEditor } from './LazyWorkspaceEditor';
import { bufferKey } from './bufferStore';

/**
 * What the search box can ask for. Every field is optional, so a workspace
 * server that predates one of them simply ignores it.
 */
type SearchOpts = {
  glob?: string;
  exclude?: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  limit?: number;
};

/** The workspace file API, as exposed on `window.server`. */
type ServerFiles = {
  listDir: (path: string) => Promise<{ success: boolean; files?: unknown[]; error?: string }>;
  readFile: (path: string) => Promise<{ success: boolean; content?: string; isBinary?: boolean; hash?: string; error?: string }>;
  writeFile: (
    path: string,
    content: string,
    encoding?: string,
    expectedHash?: string,
  ) => Promise<{ success: boolean; error?: string; code?: string; hash?: string }>;
  // Both take the PROJECT, not a folder: the server derives the searched root
  // from the project so that `root=/` can never be asked for.
  searchFiles?: (
    projectId: string,
    query: string,
    opts?: SearchOpts,
  ) => Promise<{
    success: boolean;
    matches?: Array<{
      file: string;
      line: number;
      content: string;
      ranges?: Array<{ start: number; end: number }>;
      contentOffset?: number;
    }>;
    truncated?: boolean;
    error?: string;
  }>;
  findFiles?: (projectId: string, glob?: string) => Promise<{ success: boolean; paths?: string[]; error?: string }>;
};

const files = (): ServerFiles | undefined =>
  (window as unknown as { server?: { files?: ServerFiles } }).server?.files;

/** A workspace server too old to have the search routes still edits fine. */
const UNSUPPORTED = 'This workspace server is too old for this — update the server.';

export const EditorTabView: React.FC<{
  rootPath: string | null;
  projectId: string;
  /** Which workspace these files are on — part of the buffers' identity. */
  serverId?: string;
}> = ({ rootPath, projectId, serverId }) => {
  const listDir = useCallback(
    (path: string) =>
      files()?.listDir(path).then((r) => ({ ...r, files: (r.files ?? []) as never })) ??
      Promise.resolve({ success: false, error: 'Not connected' }),
    [],
  );
  const readFile = useCallback(
    (path: string) => files()?.readFile(path) ?? Promise.resolve({ success: false, error: 'Not connected' }),
    [],
  );
  const writeFile = useCallback(
    (path: string, content: string, expectedHash?: string) =>
      // `encoding` stays undefined — the editor only ever writes text.
      files()?.writeFile(path, content, undefined, expectedHash) ??
      Promise.resolve({ success: false, error: 'Not connected' }),
    [],
  );
  const searchFiles = useCallback(
    (query: string, opts?: SearchOpts) =>
      files()?.searchFiles?.(projectId, query, opts) ??
      Promise.resolve({ success: false, error: UNSUPPORTED }),
    [projectId],
  );
  const findFiles = useCallback(
    (glob?: string) =>
      files()?.findFiles?.(projectId, glob) ?? Promise.resolve({ success: true, paths: [] }),
    [projectId],
  );

  if (!rootPath) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 text-slate-500">
        <FolderX className="w-7 h-7" aria-hidden="true" />
        <p className="text-[13px]">This project has no folder on the server yet</p>
        <p className="text-[11px] text-slate-600">Set a project folder to edit its code here.</p>
      </div>
    );
  }

  return (
    <LazyWorkspaceEditor
      root={rootPath}
      listDir={listDir}
      readFile={readFile}
      writeFile={writeFile}
      searchFiles={searchFiles}
      findFiles={findFiles}
      bufferKey={bufferKey({ serverId, projectId, root: rootPath })}
    />
  );
};

export default EditorTabView;
