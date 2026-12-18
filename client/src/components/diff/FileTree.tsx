import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react';
import type { FileStatus } from './parsePatch';
import type { FileTreeNode, FileTreeFile } from './fileTreeModel';

/** GitHub-style status glyph colors for the changed-files explorer. */
const STATUS_COLOR: Record<FileStatus, string> = {
  added: 'text-emerald-400',
  deleted: 'text-rose-400',
  renamed: 'text-amber-400',
  modified: 'text-amber-400',
};
const STATUS_GLYPH: Record<FileStatus, string> = {
  added: '+',
  deleted: '−',
  renamed: '→',
  modified: '●',
};
const STATUS_LABEL: Record<FileStatus, string> = {
  added: 'added',
  deleted: 'deleted',
  renamed: 'renamed',
  modified: 'modified',
};

const FileRow: React.FC<{
  file: FileTreeFile;
  depth: number;
  isActive: boolean;
  onSelect: (index: number) => void;
}> = ({ file, depth, isActive, onSelect }) => (
  <button
    type="button"
    onClick={() => onSelect(file.index)}
    title={`${file.path} — ${STATUS_LABEL[file.status]} (+${file.added} −${file.deleted})`}
    style={{ paddingLeft: 8 + depth * 14 }}
    className={`w-full flex items-center gap-1.5 pr-2 py-1 text-left rounded ${
      isActive ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-800/50'
    }`}
  >
    <span className="truncate text-[12px] flex-1 min-w-0">{file.name}</span>
    <span
      aria-hidden
      className={`shrink-0 w-3 text-center font-mono text-[11px] leading-none ${STATUS_COLOR[file.status]}`}
    >
      {STATUS_GLYPH[file.status]}
    </span>
  </button>
);

const DirRow: React.FC<{
  name: string;
  path: string;
  depth: number;
  children: React.ReactNode;
}> = ({ name, path, depth, children }) => {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={path}
        style={{ paddingLeft: 8 + depth * 14 }}
        className="w-full flex items-center gap-1.5 pr-2 py-1 text-left rounded text-slate-400 hover:bg-slate-800/50"
      >
        {open ? (
          <ChevronDown className="w-3 h-3 shrink-0" />
        ) : (
          <ChevronRight className="w-3 h-3 shrink-0" />
        )}
        {open ? (
          <FolderOpen className="w-3.5 h-3.5 shrink-0 text-slate-500" />
        ) : (
          <Folder className="w-3.5 h-3.5 shrink-0 text-slate-500" />
        )}
        <span className="truncate text-[12px]">{name}</span>
      </button>
      {open && children}
    </div>
  );
};

const TreeLevel: React.FC<{
  nodes: FileTreeNode[];
  depth: number;
  activeIndex: number | null;
  onSelect: (index: number) => void;
}> = ({ nodes, depth, activeIndex, onSelect }) => (
  <>
    {nodes.map((node) =>
      node.kind === 'dir' ? (
        <DirRow key={`d:${node.path}`} name={node.name} path={node.path} depth={depth}>
          <TreeLevel nodes={node.children} depth={depth + 1} activeIndex={activeIndex} onSelect={onSelect} />
        </DirRow>
      ) : (
        <FileRow
          key={`f:${node.path}`}
          file={node}
          depth={depth}
          isActive={activeIndex === node.index}
          onSelect={onSelect}
        />
      ),
    )}
  </>
);

/**
 * FileTree — GitHub-style changed-files explorer rendered beside a diff.
 * Presentational: takes the prebuilt tree (see `buildFileTree`) and reports
 * file clicks by diff index so the parent can scroll the matching block
 * into view.
 */
export const FileTree: React.FC<{
  nodes: FileTreeNode[];
  activeIndex: number | null;
  onSelect: (index: number) => void;
}> = ({ nodes, activeIndex, onSelect }) => (
  <nav aria-label="Changed files" className="py-1 px-1">
    <TreeLevel nodes={nodes} depth={0} activeIndex={activeIndex} onSelect={onSelect} />
  </nav>
);

export default FileTree;
