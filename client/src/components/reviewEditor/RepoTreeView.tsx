/**
 * RepoTreeView — the repository's own directory tree, expanded on demand.
 *
 * Distinct from `ReviewExplorer` (which shows the handful of files a diff
 * touched, all known up front): here the tree is the whole repository and each
 * directory is fetched when it is opened, so the component renders listing
 * state — loading, failed-with-retry, empty — as well as entries.
 */
import React from 'react';
import { ChevronDown, ChevronRight, File, FileCode2, FileJson, FileText, Folder, FolderOpen, Loader, RotateCw } from 'lucide-react';
import type { RepoTreeEntry } from '@runhq/server-protocol';
import { ROOT, type RepoTreeApi } from './useRepoTree';

/** Same icon vocabulary the Files tab uses, so file kinds read the same. */
function iconFor(name: string): React.FC<{ className?: string }> {
  const ext = name.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'md':
    case 'markdown':
    case 'txt':
      return FileText;
    case 'json':
      return FileJson;
    case 'ts':
    case 'tsx':
    case 'js':
    case 'jsx':
    case 'py':
    case 'rs':
    case 'go':
    case 'java':
    case 'rb':
      return FileCode2;
    default:
      return File;
  }
}

const INDENT = 12;

const Row: React.FC<{
  depth: number;
  active: boolean;
  onClick: () => void;
  onDoubleClick?: () => void;
  title: string;
  children: React.ReactNode;
}> = ({ depth, active, onClick, onDoubleClick, title, children }) => (
  <button
    type="button"
    onClick={onClick}
    onDoubleClick={onDoubleClick}
    title={title}
    style={{ paddingLeft: 8 + depth * INDENT }}
    className={`w-full flex items-center gap-1.5 pr-2 py-1 text-left rounded ${
      active ? 'bg-slate-700/70 text-white' : 'text-slate-300 hover:bg-slate-800/60'
    }`}
  >
    {children}
  </button>
);

const Level: React.FC<{
  path: string;
  depth: number;
  tree: RepoTreeApi;
  activePath: string | null;
  onOpenFile: (entry: RepoTreeEntry) => void;
  onPinFile: (entry: RepoTreeEntry) => void;
}> = ({ path, depth, tree, activePath, onOpenFile, onPinFile }) => {
  const state = tree.dirs.get(path);

  if (!state || state.status === 'loading') {
    return (
      <div style={{ paddingLeft: 8 + depth * INDENT }} className="flex items-center gap-1.5 py-1 text-[11px] text-slate-500">
        <Loader className="w-3 h-3 animate-spin" aria-hidden="true" /> Loading…
      </div>
    );
  }
  if (state.status === 'unsupported') {
    return (
      <p className="px-3 py-2 text-[11px] text-slate-500 leading-relaxed">
        This workspace server is too old to browse code. Update the server to use
        the Code tab.
      </p>
    );
  }
  if (state.status === 'error') {
    return (
      <div style={{ paddingLeft: 8 + depth * INDENT }} className="flex items-center gap-1.5 py-1 text-[11px] text-amber-400">
        <span className="truncate">Couldn’t read this folder</span>
        <button
          type="button"
          onClick={() => tree.retry(path)}
          aria-label={`Retry ${path || 'repository root'}`}
          className="shrink-0 text-slate-400 hover:text-slate-200"
        >
          <RotateCw className="w-3 h-3" aria-hidden="true" />
        </button>
      </div>
    );
  }
  if (state.entries.length === 0) {
    return (
      <div style={{ paddingLeft: 8 + depth * INDENT }} className="py-1 text-[11px] text-slate-600">
        Empty
      </div>
    );
  }

  return (
    <>
      {state.entries.map((entry) => {
        if (entry.type === 'dir') {
          const open = tree.expanded.has(entry.path);
          return (
            <div key={entry.path}>
              <Row depth={depth} active={false} onClick={() => tree.toggle(entry.path)} title={entry.path}>
                {open ? (
                  <ChevronDown className="w-3 h-3 shrink-0 text-slate-500" aria-hidden="true" />
                ) : (
                  <ChevronRight className="w-3 h-3 shrink-0 text-slate-500" aria-hidden="true" />
                )}
                {open ? (
                  <FolderOpen className="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                ) : (
                  <Folder className="w-3.5 h-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                )}
                <span className="truncate text-[12px]">{entry.name}</span>
              </Row>
              {open && (
                <Level
                  path={entry.path}
                  depth={depth + 1}
                  tree={tree}
                  activePath={activePath}
                  onOpenFile={onOpenFile}
                  onPinFile={onPinFile}
                />
              )}
            </div>
          );
        }
        const Icon = iconFor(entry.name);
        return (
          <Row
            key={entry.path}
            depth={depth + 1}
            active={activePath === entry.path}
            onClick={() => onOpenFile(entry)}
            onDoubleClick={() => onPinFile(entry)}
            title={entry.path}
          >
            <Icon className="w-3.5 h-3.5 shrink-0 text-slate-500" />
            <span className="truncate text-[12px]">{entry.name}</span>
          </Row>
        );
      })}
    </>
  );
};

export const RepoTreeView: React.FC<{
  tree: RepoTreeApi;
  activePath: string | null;
  onOpenFile: (entry: RepoTreeEntry) => void;
  onPinFile: (entry: RepoTreeEntry) => void;
}> = ({ tree, activePath, onOpenFile, onPinFile }) => (
  <nav aria-label="Repository files" className="py-1 px-1">
    <Level path={ROOT} depth={0} tree={tree} activePath={activePath} onOpenFile={onOpenFile} onPinFile={onPinFile} />
  </nav>
);

export default RepoTreeView;
