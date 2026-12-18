/**
 * Browsing code AT a revision — resolveRef / getTree / getBlob.
 *
 * Driven against real git repositories on disk rather than a mocked exec: the
 * whole point of these methods is the exact shape of `ls-tree`/`cat-file`
 * output, which a mock would only re-state.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/gitExec.js';
import { ProjectRepoService, RepoNoFolderError, RepoRefError } from './ProjectRepoService.js';

function lookup(map: Record<string, { startingFolder?: string | null }>) {
  return { get: (id: string) => map[id] ?? null };
}

async function git(dir: string, args: string[]) {
  return runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args]);
}

/** Write files (path → content) and commit them. */
async function commitFiles(dir: string, files: Record<string, string | Buffer>, message = 'c') {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', message]);
}

describe('ProjectRepoService — browsing code at a revision', () => {
  let dir: string;
  let svc: ProjectRepoService;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-browse-'));
    await runGit(dir, ['init', '-b', 'main']);
    await commitFiles(dir, {
      'README.md': '# Hello\n',
      'src/billing/fees.ts': 'export const feeRate = 0.05;\n',
      'src/ledger/post.ts': 'export function post() {}\n',
      'src/index.ts': 'export * from "./billing/fees";\n',
    });
    svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe('resolveRef', () => {
    it('resolves a branch name to its commit', async () => {
      const sha = await svc.resolveRef('p1', 'main');
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      expect(sha).toBe((await git(dir, ['rev-parse', 'HEAD'])).trim());
    });

    it('resolves a bare commit sha', async () => {
      const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      expect(await svc.resolveRef('p1', head)).toBe(head);
    });

    it('resolves a tag to the commit it points at', async () => {
      await git(dir, ['tag', 'v1']);
      expect(await svc.resolveRef('p1', 'v1')).toBe((await git(dir, ['rev-parse', 'HEAD'])).trim());
    });

    it('falls back to origin/<ref> when the branch is only remote-tracking', async () => {
      // A workspace that never checked main out still has origin/main after a
      // fetch — "review the final code in main" has to work there.
      const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-origin-'));
      try {
        await runGit(originDir, ['init', '-b', 'release', '--bare']);
        await git(dir, ['remote', 'add', 'origin', originDir]);
        await git(dir, ['push', 'origin', 'main:release']);
        await git(dir, ['fetch', 'origin']);
        // `release` exists ONLY as origin/release locally.
        await expect(git(dir, ['rev-parse', '--verify', 'release'])).rejects.toBeTruthy();
        expect(await svc.resolveRef('p1', 'release')).toMatch(/^[0-9a-f]{40}$/);
      } finally {
        fs.rmSync(originDir, { recursive: true, force: true });
      }
    });

    it('prefers a LOCAL BRANCH over a same-named tag', async () => {
      // git's own precedence puts tags above remote branches, so the ordering
      // here has to be explicit or a reviewer reads the wrong revision under a
      // branch's name.
      await commitFiles(dir, { 'marker.txt': 'on-branch\n' });
      const branchSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['tag', 'main', 'HEAD~1']); // a TAG that shadows the branch
      expect(await svc.resolveRef('p1', 'main')).toBe(branchSha);
    });

    it('prefers a REMOTE BRANCH over a same-named tag', async () => {
      const originDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-origin-'));
      try {
        await runGit(originDir, ['init', '-b', 'release', '--bare']);
        await git(dir, ['remote', 'add', 'origin', originDir]);
        await git(dir, ['push', 'origin', 'main:release']);
        await git(dir, ['fetch', 'origin']);
        const remoteSha = (await git(dir, ['rev-parse', 'refs/remotes/origin/release'])).trim();

        // Now add an unrelated older commit and tag it `release`.
        await commitFiles(dir, { 'other.txt': 'x\n' });
        await git(dir, ['tag', 'release', 'HEAD']);
        const tagSha = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        expect(tagSha).not.toBe(remoteSha);

        expect(await svc.resolveRef('p1', 'release')).toBe(remoteSha);
      } finally {
        fs.rmSync(originDir, { recursive: true, force: true });
      }
    });

    it('still resolves a tag when no branch of that name exists', async () => {
      await git(dir, ['tag', 'v1']);
      expect(await svc.resolveRef('p1', 'v1')).toBe((await git(dir, ['rev-parse', 'HEAD'])).trim());
    });

    it('rejects an unknown ref as unknown_ref', async () => {
      await expect(svc.resolveRef('p1', 'no-such-branch')).rejects.toMatchObject({
        name: 'RepoRefError',
        code: 'unknown_ref',
      });
    });

    it('rejects a ref that would be read as a git OPTION', async () => {
      for (const ref of ['--upload-pack=touch /tmp/pwned', '-x', '']) {
        await expect(svc.resolveRef('p1', ref)).rejects.toBeInstanceOf(RepoRefError);
      }
    });

    it('rejects a ref with shell/whitespace characters', async () => {
      for (const ref of ['main; rm -rf /', 'main branch', 'main$(id)', 'main|x']) {
        await expect(svc.resolveRef('p1', ref)).rejects.toMatchObject({ code: 'invalid_ref' });
      }
    });

    it('throws RepoNoFolderError when the project has no folder', async () => {
      const bare = new ProjectRepoService(lookup({ p1: { startingFolder: null } }));
      await expect(bare.resolveRef('p1', 'main')).rejects.toBeInstanceOf(RepoNoFolderError);
    });
  });

  describe('getTree', () => {
    it('lists the repository root, directories first then files A→Z', async () => {
      const tree = await svc.getTree('p1', 'main');
      expect(tree.entries.map((e) => `${e.type}:${e.name}`)).toEqual(['dir:src', 'file:README.md']);
      expect(tree.path).toBe('');
      expect(tree.ref).toBe('main');
      expect(tree.sha).toMatch(/^[0-9a-f]{40}$/);
    });

    it('lists a subdirectory with full repo-relative paths', async () => {
      const tree = await svc.getTree('p1', 'main', 'src');
      expect(tree.entries.map((e) => e.path)).toEqual([
        'src/billing',
        'src/ledger',
        'src/index.ts',
      ]);
    });

    it('tolerates a trailing slash on the directory', async () => {
      const a = await svc.getTree('p1', 'main', 'src');
      const b = await svc.getTree('p1', 'main', 'src/');
      expect(b.entries).toEqual(a.entries);
    });

    it('reports blob sizes and leaves directory sizes null', async () => {
      const tree = await svc.getTree('p1', 'main');
      const readme = tree.entries.find((e) => e.name === 'README.md')!;
      const src = tree.entries.find((e) => e.name === 'src')!;
      expect(readme.size).toBe('# Hello\n'.length);
      expect(src.size).toBeNull();
    });

    it('reads the tree as it was AT the given revision, not the working tree', async () => {
      const first = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await commitFiles(dir, { 'src/added-later.ts': 'x\n' });
      expect((await svc.getTree('p1', 'main', 'src')).entries.map((e) => e.name)).toContain(
        'added-later.ts',
      );
      expect((await svc.getTree('p1', first, 'src')).entries.map((e) => e.name)).not.toContain(
        'added-later.ts',
      );
    });

    it('keeps non-ASCII filenames intact', async () => {
      await commitFiles(dir, { 'docs/café–notes.md': 'x\n' });
      const tree = await svc.getTree('p1', 'main', 'docs');
      expect(tree.entries.map((e) => e.name)).toEqual(['café–notes.md']);
    });

    it('returns no entries for a directory that does not exist at that revision', async () => {
      expect((await svc.getTree('p1', 'main', 'nope')).entries).toEqual([]);
    });

    it('rejects a path that tries to climb out of the repository', async () => {
      for (const p of ['../etc', 'src/../../etc', '/etc', '-x']) {
        await expect(svc.getTree('p1', 'main', p)).rejects.toMatchObject({ code: 'invalid_path' });
      }
    });
  });

  describe('listPaths', () => {
    it('lists every file in the repository, A→Z, without directories', async () => {
      const { paths, truncated } = await svc.listPaths('p1', 'main');
      expect(paths).toEqual([
        'README.md',
        'src/billing/fees.ts',
        'src/index.ts',
        'src/ledger/post.ts',
      ]);
      expect(truncated).toBe(false);
    });

    it('lists the files as they were AT the given revision', async () => {
      const first = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await commitFiles(dir, { 'src/new.ts': 'x\n' });
      expect((await svc.listPaths('p1', 'main')).paths).toContain('src/new.ts');
      expect((await svc.listPaths('p1', first)).paths).not.toContain('src/new.ts');
    });

    it('keeps non-ASCII paths intact', async () => {
      await commitFiles(dir, { 'docs/café.md': 'x\n' });
      expect((await svc.listPaths('p1', 'main')).paths).toContain('docs/café.md');
    });

    it('rejects an unknown ref', async () => {
      await expect(svc.listPaths('p1', 'nope')).rejects.toMatchObject({ code: 'unknown_ref' });
    });
  });

  describe('getBlob', () => {
    it('returns a file’s text at the given revision', async () => {
      const blob = await svc.getBlob('p1', 'main', 'src/billing/fees.ts');
      expect(blob.content).toBe('export const feeRate = 0.05;\n');
      expect(blob.isBinary).toBe(false);
      expect(blob.tooLarge).toBe(false);
      expect(blob.size).toBe('export const feeRate = 0.05;\n'.length);
      expect(blob.path).toBe('src/billing/fees.ts');
    });

    it('reads the OLD content when given an older revision', async () => {
      const first = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await commitFiles(dir, { 'src/billing/fees.ts': 'export const feeRate = 0.5;\n' });
      expect((await svc.getBlob('p1', 'main', 'src/billing/fees.ts')).content).toContain('0.5;');
      expect((await svc.getBlob('p1', first, 'src/billing/fees.ts')).content).toContain('0.05;');
    });

    it('preserves UTF-8 content exactly', async () => {
      await commitFiles(dir, { 'src/i18n.ts': 'export const s = "café — ✓";\n' });
      expect((await svc.getBlob('p1', 'main', 'src/i18n.ts')).content).toBe(
        'export const s = "café — ✓";\n',
      );
    });

    it('flags a binary file instead of returning mojibake', async () => {
      await commitFiles(dir, { 'assets/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]) });
      const blob = await svc.getBlob('p1', 'main', 'assets/logo.png');
      expect(blob.isBinary).toBe(true);
      expect(blob.content).toBe('');
      expect(blob.size).toBe(6);
    });

    it('refuses a blob above the size cap without returning partial code', async () => {
      await commitFiles(dir, { 'huge.txt': 'a'.repeat(2 * 1024 * 1024 + 1) });
      const blob = await svc.getBlob('p1', 'main', 'huge.txt');
      expect(blob.tooLarge).toBe(true);
      expect(blob.content).toBe('');
      expect(blob.size).toBe(2 * 1024 * 1024 + 1);
    });

    it('reports a missing file as not_found', async () => {
      await expect(svc.getBlob('p1', 'main', 'src/nope.ts')).rejects.toMatchObject({
        code: 'not_found',
      });
    });

    it('reports a directory as is_directory rather than pretending it is a file', async () => {
      await expect(svc.getBlob('p1', 'main', 'src')).rejects.toMatchObject({
        code: 'is_directory',
      });
    });

    it('requires a path', async () => {
      await expect(svc.getBlob('p1', 'main', '')).rejects.toMatchObject({ code: 'invalid_path' });
    });

    it('rejects a path that tries to climb out of the repository', async () => {
      for (const p of ['../../etc/passwd', 'src/../../../etc/passwd', '/etc/passwd']) {
        await expect(svc.getBlob('p1', 'main', p)).rejects.toMatchObject({ code: 'invalid_path' });
      }
    });

    it('rejects an unknown ref before touching the path', async () => {
      await expect(svc.getBlob('p1', 'nope', 'README.md')).rejects.toMatchObject({
        code: 'unknown_ref',
      });
    });
  });
});
