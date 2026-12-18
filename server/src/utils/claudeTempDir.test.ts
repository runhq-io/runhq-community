import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { claudeTempDirPath, ensureClaudeTempDirOwnership } from './claudeTempDir.js';

const OUR_UID = process.getuid?.() ?? 0;
const OUR_GID = process.getgid?.() ?? 0;
/** A uid nothing on the box owns — stands in for the `postgres`/service account
 *  that a stray `chown -R` inside an agent's scratchpad leaves behind. */
const FOREIGN_UID = 101;

describe('claudeTempDirPath', () => {
  it('mirrors the CLI layout: <tmp>/claude-<uid>', () => {
    expect(claudeTempDirPath({ env: { TMPDIR: '/app/data/tmp' }, getuid: () => 0 }))
      .toBe(path.join('/app/data/tmp', 'claude-0'));
  });

  it('prefers CLAUDE_CODE_TMPDIR over TMPDIR', () => {
    expect(claudeTempDirPath({
      env: { CLAUDE_CODE_TMPDIR: '/scratch', TMPDIR: '/app/data/tmp' },
      getuid: () => 1000,
    })).toBe(path.join('/scratch', 'claude-1000'));
  });

  it('falls back to the OS temp dir when neither is set', () => {
    expect(claudeTempDirPath({ env: {}, getuid: () => 7 }))
      .toBe(path.join(os.tmpdir(), 'claude-7'));
  });

  it('returns null on platforms with no uid concept', () => {
    expect(claudeTempDirPath({ env: {}, getuid: undefined })).toBeNull();
  });
});

describe('ensureClaudeTempDirOwnership', () => {
  let base: string;
  let dir: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-ctd-'));
    dir = path.join(base, `claude-${OUR_UID}`);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('reports absent when the CLI has not created its temp dir yet', () => {
    expect(ensureClaudeTempDirOwnership({ env: { TMPDIR: base } })).toBe('absent');
  });

  it('leaves a healthy temp dir untouched', () => {
    fs.mkdirSync(dir, { mode: 0o700 });
    expect(ensureClaudeTempDirOwnership({ env: { TMPDIR: base } })).toBe('ok');
  });

  it('repairs a temp dir a foreign uid has taken over, recursively', () => {
    // Regression shape: the CLI's per-session scratchpad tree, whose
    // ownership a `chown -R postgres` swept up along with the temp root.
    const session = path.join(dir, '-app-data-home-worktrees-ticket-e0000019', 'abc', 'scratchpad');
    fs.mkdirSync(session, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(session, 'pgdata.conf'), 'x');
    fs.writeFileSync(path.join(dir, 'gen'), 'y');

    const chowned: string[] = [];
    const status = ensureClaudeTempDirOwnership({
      env: { TMPDIR: base },
      // The tree really belongs to us, so the repair's chown(2) calls are the
      // real syscalls and succeed unprivileged; only the *reported* owner is
      // stubbed, which is the one thing a test cannot manufacture without root.
      readOwnerUid: (p) => (p === dir ? FOREIGN_UID : OUR_UID),
      onRepair: (p) => chowned.push(p),
    });

    expect(status).toBe('repaired');
    expect(chowned).toEqual([dir]);
    // Everything under the root is walked, not just the root itself.
    for (const p of [dir, session, path.join(session, 'pgdata.conf'), path.join(dir, 'gen')]) {
      expect(fs.lstatSync(p).uid).toBe(OUR_UID);
      expect(fs.lstatSync(p).gid).toBe(OUR_GID);
    }
  });

  it('reports unrepairable rather than throwing when the chown is denied', () => {
    fs.mkdirSync(dir, { mode: 0o700 });
    const status = ensureClaudeTempDirOwnership({
      env: { TMPDIR: base },
      readOwnerUid: () => FOREIGN_UID,
      // Non-root can never chown away from a foreign owner; the CLI launch must
      // still proceed (and fail with its own message) rather than crash ours.
      chown: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
    });
    expect(status).toBe('unrepairable');
  });

  it('refuses to chown through a symlinked temp root', () => {
    const real = path.join(base, 'elsewhere');
    fs.mkdirSync(real);
    fs.symlinkSync(real, dir);
    const status = ensureClaudeTempDirOwnership({
      env: { TMPDIR: base },
      readOwnerUid: () => FOREIGN_UID,
    });
    expect(status).toBe('unrepairable');
  });

  it('does not follow symlinks planted inside the tree', () => {
    fs.mkdirSync(dir, { mode: 0o700 });
    const outside = path.join(base, 'outside.txt');
    fs.writeFileSync(outside, 'do not touch');
    fs.symlinkSync(outside, path.join(dir, 'link'));

    let followed = false;
    ensureClaudeTempDirOwnership({
      env: { TMPDIR: base },
      readOwnerUid: (p) => (p === dir ? FOREIGN_UID : OUR_UID),
      chown: (p) => { if (p === outside) followed = true; },
    });
    expect(followed).toBe(false);
  });

  it('is a no-op on platforms with no uid concept', () => {
    expect(ensureClaudeTempDirOwnership({ env: { TMPDIR: base }, getuid: undefined })).toBe('unsupported');
  });
});
