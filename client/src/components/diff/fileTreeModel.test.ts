import { describe, it, expect } from 'vitest';
import type { DiffFile } from './parsePatch';
import { buildFileTree, treePath, type FileTreeDir, type FileTreeFile } from './fileTreeModel';

const FILE = (over: Partial<DiffFile>): DiffFile => ({
  oldPath: 'a.ts',
  newPath: 'a.ts',
  status: 'modified',
  isBinary: false,
  index: null,
  modeChange: null,
  added: 1,
  deleted: 0,
  hunks: [],
  ...over,
});

describe('treePath', () => {
  it('uses the new path for modified/added/renamed files', () => {
    expect(treePath(FILE({ oldPath: 'old.ts', newPath: 'new.ts', status: 'renamed' }))).toBe('new.ts');
    expect(treePath(FILE({ newPath: 'x.ts', status: 'added' }))).toBe('x.ts');
  });

  it('uses the old path for deleted files (newPath may be /dev/null)', () => {
    expect(treePath(FILE({ oldPath: 'gone.ts', newPath: 'gone.ts', status: 'deleted' }))).toBe('gone.ts');
  });
});

describe('buildFileTree', () => {
  it('returns root-level files directly', () => {
    const tree = buildFileTree([FILE({ newPath: 'README.md' })]);
    expect(tree).toHaveLength(1);
    const f = tree[0] as FileTreeFile;
    expect(f.kind).toBe('file');
    expect(f.name).toBe('README.md');
    expect(f.path).toBe('README.md');
    expect(f.index).toBe(0);
  });

  it('groups files under their directories', () => {
    const tree = buildFileTree([
      FILE({ newPath: 'src/a.ts' }),
      FILE({ newPath: 'src/b.ts' }),
      FILE({ newPath: 'top.ts' }),
    ]);
    // dirs first, then files
    expect(tree.map((n) => n.kind)).toEqual(['dir', 'file']);
    const src = tree[0] as FileTreeDir;
    expect(src.name).toBe('src');
    expect(src.children.map((c) => (c as FileTreeFile).name)).toEqual(['a.ts', 'b.ts']);
  });

  it('compresses single-child directory chains like GitHub', () => {
    const tree = buildFileTree([
      FILE({ newPath: 'client/src/components/diff/DiffView.tsx' }),
      FILE({ newPath: 'client/src/components/diff/parsePatch.ts' }),
    ]);
    expect(tree).toHaveLength(1);
    const dir = tree[0] as FileTreeDir;
    expect(dir.kind).toBe('dir');
    expect(dir.name).toBe('client/src/components/diff');
    expect(dir.children.map((c) => (c as FileTreeFile).name)).toEqual([
      'DiffView.tsx',
      'parsePatch.ts',
    ]);
  });

  it('stops compressing where the tree branches', () => {
    const tree = buildFileTree([
      FILE({ newPath: 'src/ui/Button.tsx' }),
      FILE({ newPath: 'src/util/strings.ts' }),
    ]);
    expect(tree).toHaveLength(1);
    const src = tree[0] as FileTreeDir;
    expect(src.name).toBe('src');
    expect(src.children.map((c) => c.name)).toEqual(['ui', 'util']);
  });

  it('does not compress past a directory that itself contains a file', () => {
    const tree = buildFileTree([
      FILE({ newPath: 'src/index.ts' }),
      FILE({ newPath: 'src/deep/x.ts' }),
    ]);
    const src = tree[0] as FileTreeDir;
    expect(src.name).toBe('src');
    expect(src.children.map((c) => `${c.kind}:${c.name}`)).toEqual(['dir:deep', 'file:index.ts']);
  });

  it('sorts directories before files, each alphabetically', () => {
    const tree = buildFileTree([
      FILE({ newPath: 'zz.ts' }),
      FILE({ newPath: 'beta/inner.ts' }),
      FILE({ newPath: 'aa.ts' }),
      FILE({ newPath: 'alpha/inner.ts' }),
    ]);
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual([
      'dir:alpha',
      'dir:beta',
      'file:aa.ts',
      'file:zz.ts',
    ]);
  });

  it('keeps the original diff index on each file for scroll targeting', () => {
    const tree = buildFileTree([
      FILE({ newPath: 'b/second.ts' }),
      FILE({ newPath: 'a/first.ts' }),
    ]);
    const a = tree[0] as FileTreeDir;
    const b = tree[1] as FileTreeDir;
    expect((a.children[0] as FileTreeFile).index).toBe(1);
    expect((b.children[0] as FileTreeFile).index).toBe(0);
  });

  it('carries status and per-file counts through to tree leaves', () => {
    const tree = buildFileTree([
      FILE({ newPath: 'x.ts', status: 'added', added: 12, deleted: 0 }),
    ]);
    const f = tree[0] as FileTreeFile;
    expect(f.status).toBe('added');
    expect(f.added).toBe(12);
    expect(f.deleted).toBe(0);
  });
});
