/**
 * The committed tree a support study reads — trunkSha / grep — against a real
 * repository on disk.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/gitExec.js';
import { ProjectRepoService } from './ProjectRepoService.js';

async function git(dir: string, args: string[]) {
  return runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args]);
}

describe('ProjectRepoService — the committed tree a study reads', () => {
  let dir: string;
  let svc: ProjectRepoService;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-study-'));
    await runGit(dir, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/export.ts'), 'export function exportInvoicesCsv() {}\n// Invoices export as CSV\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-m', 'c']);
    // Neither of these is committed: a study must never see them.
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET_INVOICE_KEY=abc\n');
    fs.writeFileSync(path.join(dir, 'src/wip.ts'), '// invoices work in progress\n');
    svc = new ProjectRepoService({ get: (id: string) => (id === 'p1' ? { startingFolder: dir } : null) });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('trunkSha is the base branch commit', async () => {
    expect(await svc.trunkSha('p1')).toBe((await git(dir, ['rev-parse', 'main'])).trim());
  });

  it('grep finds committed text case-insensitively, as path:line: text', async () => {
    const sha = await svc.trunkSha('p1');
    const { hits, truncated } = await svc.grep('p1', sha, 'INVOICES');
    expect(hits).toEqual(['src/export.ts:1:export function exportInvoicesCsv() {}', 'src/export.ts:2:// Invoices export as CSV']);
    expect(truncated).toBe(false);
  });

  it('grep never reaches untracked or ignored files', async () => {
    const sha = await svc.trunkSha('p1');
    expect((await svc.grep('p1', sha, 'SECRET_INVOICE_KEY')).hits).toEqual([]);
    expect((await svc.grep('p1', sha, 'work in progress')).hits).toEqual([]);
  });

  it('grep treats a dash-leading query as text, not an option', async () => {
    const sha = await svc.trunkSha('p1');
    expect((await svc.grep('p1', sha, '--output=/tmp/x')).hits).toEqual([]);
  });

  it('grep caps the hits and says so', async () => {
    const sha = await svc.trunkSha('p1');
    const { hits, truncated } = await svc.grep('p1', sha, 'export', 1);
    expect(hits).toHaveLength(1);
    expect(truncated).toBe(true);
  });
});
