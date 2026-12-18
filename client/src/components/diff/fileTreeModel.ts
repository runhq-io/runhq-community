/**
 * fileTree — build a GitHub-style changed-files tree from parsed diff files.
 * Pure and render-free so it can be unit-tested directly. Directory chains
 * with a single child directory are compressed into one node ("a/b/c"), the
 * way GitHub's file explorer presents deep paths.
 */
import type { DiffFile, FileStatus } from './parsePatch';

export interface FileTreeFile {
  kind: 'file';
  /** Basename shown in the tree. */
  name: string;
  /** Full display path (used for tooltips and stable keys). */
  path: string;
  /** Index into the DiffFile[] this tree was built from (scroll target). */
  index: number;
  status: FileStatus;
  added: number;
  deleted: number;
}

export interface FileTreeDir {
  kind: 'dir';
  /** Directory name; compressed chains render as "a/b/c". */
  name: string;
  /** Full path of this directory (stable key). */
  path: string;
  children: FileTreeNode[];
}

export type FileTreeNode = FileTreeDir | FileTreeFile;

/** The path a changed file lives at after the commit (old path for deletions). */
export function treePath(f: DiffFile): string {
  return f.status === 'deleted' ? f.oldPath : f.newPath;
}

interface MutableDir {
  name: string;
  dirs: Map<string, MutableDir>;
  files: FileTreeFile[];
}

function intoNodes(dir: MutableDir, parentPath: string): FileTreeNode[] {
  const dirNodes: FileTreeDir[] = [...dir.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((d) => {
      // Compress single-child directory chains: a dir with no files and exactly
      // one subdirectory merges with it ("a" + "b" → "a/b").
      let name = d.name;
      let node = d;
      while (node.files.length === 0 && node.dirs.size === 1) {
        const only = node.dirs.values().next().value as MutableDir;
        name = `${name}/${only.name}`;
        node = only;
      }
      const path = parentPath ? `${parentPath}/${name}` : name;
      return { kind: 'dir', name, path, children: intoNodes(node, path) };
    });
  const fileNodes = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
  return [...dirNodes, ...fileNodes];
}

/** Build the directory tree for a parsed diff. Directories first, then files, A→Z. */
export function buildFileTree(files: DiffFile[]): FileTreeNode[] {
  const root: MutableDir = { name: '', dirs: new Map(), files: [] };
  files.forEach((f, index) => {
    const path = treePath(f);
    const segments = path.split('/');
    const name = segments.pop() ?? path;
    let dir = root;
    for (const seg of segments) {
      let next = dir.dirs.get(seg);
      if (!next) {
        next = { name: seg, dirs: new Map(), files: [] };
        dir.dirs.set(seg, next);
      }
      dir = next;
    }
    dir.files.push({
      kind: 'file',
      name,
      path,
      index,
      status: f.status,
      added: f.added,
      deleted: f.deleted,
    });
  });
  return intoNodes(root, '');
}
