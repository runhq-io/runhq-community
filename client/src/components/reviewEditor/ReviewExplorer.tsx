/**
 * ReviewExplorer — the review editor's file sidebar.
 *
 * Distinct from the diff view's `FileTree` (which only scroll-targets a block
 * in one long column) in the two ways that matter for an auditable review: it
 * carries per-file SIGN-OFF state, and it drives an editor that shows one file
 * at a time, so "which file am I in" and "which have I finished" are both
 * answered at a glance.
 */
import React, { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react';
import type { FileStatus } from '../diff/parsePatch';
import type { FileTreeNode, FileTreeFile } from '../diff/fileTreeModel';

const STATUS_COLOR: Record<FileStatus, string> = {
  added: 'text-emerald-400',
  deleted: 'text-rose-400',
  renamed: 'text-amber-400',
  modified: 'text-amber-400',
};
const STATUS_GLYPH: Record<FileStatus, string> = {
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  modified: 'M',
};
const STATUS_LABEL: Record<FileStatus, string> = {
  added: 'added',
  deleted: 'deleted',
  renamed: 'renamed',
  modified: 'modified',
};

interface RowCallbacks {
  /** Single click — opens a replaceable preview tab. */
  onOpen: (index: number) => void;
  /** Double click — pins the tab. */
  onPin: (index: number) => void;
  onToggleReviewed: (index: number) => void;
}

const FileRow: React.FC<
  RowCallbacks & { file: FileTreeFile; depth: number; isActive: boolean; reviewed: boolean }
> = ({ file, depth, isActive, reviewed, onOpen, onPin, onToggleReviewed }) => (
  <div
    style={{ paddingLeft: 8 + depth * 14 }}
    className={`group w-full flex items-center gap-1.5 pr-1 py-1 rounded ${
      isActive ? 'bg-slate-700/70 text-white' : 'text-slate-300 hover:bg-slate-800/60'
    }`}
  >
    <button
      type="button"
      onClick={() => onOpen(file.index)}
      onDoubleClick={() => onPin(file.index)}
      title={`${file.path} — ${STATUS_LABEL[file.status]} (+${file.added} −${file.deleted})`}
      className="flex-1 min-w-0 flex items-center gap-1.5 text-left"
    >
      <span
        aria-hidden
        className={`shrink-0 w-3 text-center font-mono text-[10px] leading-none ${STATUS_COLOR[file.status]}`}
      >
        {STATUS_GLYPH[file.status]}
      </span>
      <span className={`truncate text-[12px] flex-1 min-w-0 ${reviewed ? 'text-slate-500 line-through' : ''}`}>
        {file.name}
      </span>
    </button>
    <button
      type="button"
      onClick={() => onToggleReviewed(file.index)}
      aria-label={reviewed ? `Mark ${file.path} not reviewed` : `Mark ${file.path} reviewed`}
      aria-pressed={reviewed}
      title={reviewed ? 'Reviewed — click to undo' : 'Mark as reviewed'}
      className={`shrink-0 w-4 h-4 rounded border flex items-center justify-center transition-colors ${
        reviewed
          ? 'bg-emerald-500/80 border-emerald-400 text-slate-950'
          : 'border-slate-600 text-transparent hover:border-slate-400 hover:text-slate-500'
      }`}
    >
      <Check className="w-3 h-3" aria-hidden="true" />
    </button>
  </div>
);

const DirRow: React.FC<{ name: string; path: string; depth: number; children: React.ReactNode }> = ({
  name,
  path,
  depth,
  children,
}) => {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={path}
        aria-expanded={open}
        style={{ paddingLeft: 8 + depth * 14 }}
        className="w-full flex items-center gap-1.5 pr-2 py-1 text-left rounded text-slate-400 hover:bg-slate-800/60"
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

const TreeLevel: React.FC<
  RowCallbacks & {
    nodes: FileTreeNode[];
    depth: number;
    activeIndex: number | null;
    reviewed: Set<string>;
  }
> = ({ nodes, depth, activeIndex, reviewed, ...cb }) => (
  <>
    {nodes.map((node) =>
      node.kind === 'dir' ? (
        <DirRow key={`d:${node.path}`} name={node.name} path={node.path} depth={depth}>
          <TreeLevel
            nodes={node.children}
            depth={depth + 1}
            activeIndex={activeIndex}
            reviewed={reviewed}
            {...cb}
          />
        </DirRow>
      ) : (
        <FileRow
          key={`f:${node.path}`}
          file={node}
          depth={depth}
          isActive={activeIndex === node.index}
          reviewed={reviewed.has(node.path)}
          {...cb}
        />
      ),
    )}
  </>
);

export const ReviewExplorer: React.FC<
  RowCallbacks & {
    nodes: FileTreeNode[];
    activeIndex: number | null;
    /** Display paths of files signed off (see reviewedFiles). */
    reviewed: Set<string>;
  }
> = ({ nodes, activeIndex, reviewed, ...cb }) => (
  <nav aria-label="Changed files" className="py-1 px-1">
    <TreeLevel nodes={nodes} depth={0} activeIndex={activeIndex} reviewed={reviewed} {...cb} />
  </nav>
);

export default ReviewExplorer;
