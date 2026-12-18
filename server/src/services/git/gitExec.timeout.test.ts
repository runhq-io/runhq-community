import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit, GitError } from './gitExec.js';

describe('runGit timeoutMs', () => {
  it('kills a command that outlives the ceiling and reports the timeout as a GitError', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitexec-'));
    try {
      // A shell alias is the one portable way to make git itself stall.
      const started = Date.now();
      await expect(runGit(dir, ['-c', 'alias.stall=!sleep 5', 'stall'], { timeoutMs: 300 })).rejects.toThrow(GitError);
      expect(Date.now() - started).toBeLessThan(4000);
      await expect(runGit(dir, ['-c', 'alias.stall=!sleep 5', 'stall'], { timeoutMs: 300 })).rejects.toMatchObject({ stderr: expect.stringContaining('timed out after 300ms') });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a command that finishes in time alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitexec-'));
    try {
      expect((await runGit(dir, ['--version'], { timeoutMs: 5000 })).trim()).toMatch(/^git version/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
