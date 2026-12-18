/**
 * WorkspaceTreeView — the working tree's folders and files, expanded on demand.
 *
 * Shows a dot on any file with unsaved edits, the same signal VS Code puts on
 * its tabs: the tree is where you look to answer "did I leave something
 * half-finished somewhere else?".
 */
import React from 'react';
import { ChevronDown, ChevronRight, File, FileCode2, FileJson, FileText, Folder, FolderOpen, Loader, RotateCw } from 'lucide-react';
import type { WorkspaceEntry, WorkspaceTreeApi } from './useWorkspaceTree';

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
    case 'css':
      return FileCode2;
    default:
      return File;
  }
}

const INDENT = 12;

const Level: React.FC<{
  path: string;
  depth: number;
  tree: WorkspaceTreeApi;
  activePath: string | null;
  dirtyPaths: Set<string>;
  onOpenFile: (entry: WorkspaceEntry) => void;
  onPinFile: (entry: WorkspaceEntry) => void;
}> = ({ path, depth, tree, activePath, dirtyPaths, onOpenFile, onPinFile }) => {
  const state = tree.dirs.get(path);

  if (!state || state.status === 'loading') {
    return (
      <div
        style={{ paddingLeft: 8 + depth * INDENT }}
        className="flex items-center gap-1.5 py-1 text-[11px] text-slate-500"
      >
        <Loader className="w-3 h-3 animate-spin" aria-hidden="true" /> Loading…
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div
        style={{ paddingLeft: 8 + depth * INDENT }}
        className="flex items-center gap-1.5 py-1 text-[11px] text-amber-400"
      >
        <span className="truncate">{state.message}</span>
        <button
          type="button"
          onClick={() => tree.refresh(path)}
          aria-label={`Retry ${path}`}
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
        if (entry.isDirectory) {
          const open = tree.expanded.has(entry.path);
          return (
            <div key={entry.path}>
              <button
                type="button"
                onClick={() => tree.toggle(entry.path)}
                title={entry.path}
                style={{ paddingLeft: 8 + depth * INDENT }}
                className="w-full flex items-center gap-1.5 pr-2 py-1 text-left rounded text-slate-300 hover:bg-slate-800/60"
              >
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
              </button>
              {open && (
                <Level
                  path={entry.path}
                  depth={depth + 1}
                  tree={tree}
                  activePath={activePath}
                  dirtyPaths={dirtyPaths}
                  onOpenFile={onOpenFile}
                  onPinFile={onPinFile}
                />
              )}
            </div>
          );
        }
        const Icon = iconFor(entry.name);
        const dirty = dirtyPaths.has(entry.path);
        return (
          <button
            key={entry.path}
            type="button"
            onClick={() => onOpenFile(entry)}
            onDoubleClick={() => onPinFile(entry)}
            title={dirty ? `${entry.path} — unsaved changes` : entry.path}
            style={{ paddingLeft: 8 + (depth + 1) * INDENT }}
            className={`w-full flex items-center gap-1.5 pr-2 py-1 text-left rounded ${
              activePath === entry.path
                ? 'bg-slate-700/70 text-white'
                : 'text-slate-300 hover:bg-slate-800/60'
            }`}
          >
            <Icon className="w-3.5 h-3.5 shrink-0 text-slate-500" />
            <span className="truncate text-[12px] flex-1 min-w-0">{entry.name}</span>
            {dirty && (
              <span
                aria-label="unsaved changes"
                className="shrink-0 w-1.5 h-1.5 rounded-full bg-amber-400"
              />
            )}
          </button>
        );
      })}
    </>
  );
};

export const WorkspaceTreeView: React.FC<{
  root: string;
  tree: WorkspaceTreeApi;
  activePath: string | null;
  dirtyPaths: Set<string>;
  onOpenFile: (entry: WorkspaceEntry) => void;
  onPinFile: (entry: WorkspaceEntry) => void;
}> = ({ root, tree, activePath, dirtyPaths, onOpenFile, onPinFile }) => (
  <nav aria-label="Project files" className="py-1 px-1">
    <Level
      path={root}
      depth={0}
      tree={tree}
      activePath={activePath}
      dirtyPaths={dirtyPaths}
      onOpenFile={onOpenFile}
      onPinFile={onPinFile}
    />
  </nav>
);

export default WorkspaceTreeView;
