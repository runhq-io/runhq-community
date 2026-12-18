import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit, GitError } from './gitExec.js';

describe('runGit', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitexec-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs a git command and returns stdout', async () => {
    await runGit(dir, ['init']);
    const out = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
    expect(out.trim()).toBe('true');
  });

  it('throws GitError with stderr on failure', async () => {
    await expect(runGit(dir, ['rev-parse', '--is-inside-work-tree'])).rejects.toBeInstanceOf(GitError);
  });

  it('does not interpret arguments through a shell', async () => {
    await runGit(dir, ['init']);
    await expect(runGit(dir, ['rev-parse', 'nope; echo pwned'])).rejects.toBeInstanceOf(GitError);
  });
});
