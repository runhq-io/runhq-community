import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeFileForAccount } from './safeOwnedFile.js';

const root = process.platform === 'linux' && process.geteuid?.() === 0;

describe.runIf(root)('writeFileForAccount never re-owns or overwrites a link target', () => {
  it('a symlink planted at the path is replaced, and its target (a root-only file) is untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-owned-'));
    try {
      const victim = path.join(dir, 'victim-secret');
      fs.writeFileSync(victim, 'ROOT ONLY', { mode: 0o600 });
      fs.chownSync(victim, 0, 0);
      const target = path.join(dir, 'staged.sh');
      fs.symlinkSync(victim, target); // the "job" swaps the name for a link to root's file
      const uid = 290123;
      writeFileForAccount(target, 'payload', uid, uid, 0o600);
      // The victim is still root's, still its secret — never re-owned, never overwritten.
      const vst = fs.lstatSync(victim);
      expect(vst.uid).toBe(0);
      expect(fs.readFileSync(victim, 'utf8')).toBe('ROOT ONLY');
      // A fresh regular file now sits at the path, owned by the target account.
      const tst = fs.lstatSync(target);
      expect(tst.isFile()).toBe(true);
      expect(tst.isSymbolicLink()).toBe(false);
      expect(tst.uid).toBe(uid);
      expect(fs.readFileSync(target, 'utf8')).toBe('payload');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to follow a hardlink: it writes a distinct new inode, not through an existing one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-owned-'));
    try {
      const victim = path.join(dir, 'victim');
      fs.writeFileSync(victim, 'ROOT ONLY', { mode: 0o600 });
      fs.chownSync(victim, 0, 0);
      const target = path.join(dir, 'staged.sh');
      fs.linkSync(victim, target); // hardlink: same inode
      const uid = 290124;
      writeFileForAccount(target, 'payload', uid, uid, 0o600);
      // The rm unlinked the hardlink name; the victim inode keeps its owner and content.
      const vst = fs.lstatSync(victim);
      expect(vst.uid).toBe(0);
      expect(vst.nlink).toBe(1);
      expect(fs.readFileSync(victim, 'utf8')).toBe('ROOT ONLY');
      expect(fs.lstatSync(target).uid).toBe(uid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
