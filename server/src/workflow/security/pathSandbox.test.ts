import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveSafePath, assertRealpathWithin } from './pathSandbox.js';

// All tests below use a REAL temp directory as the sandbox root. This is
// deliberate, not incidental: `resolveSafePath` now runs a second,
// symlink-safe containment check (`assertRealpathWithin`) after the lexical
// `..`-guard, and that check calls `fs.realpathSync(root)` — which requires
// `root` to actually exist on disk, exactly as it always does in production
// (the sandbox root is a job's real worktree/startingFolder). A fictional
// path like `/sandbox/proj_1` that was never created would fail the new
// check for reasons unrelated to what each test is actually verifying, so
// every root here is a real `fs.mkdtempSync` directory.

describe('resolveSafePath', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pathsandbox-test-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('resolves a relative path inside the sandbox', () => {
    fs.mkdirSync(path.join(root, 'data'));
    expect(resolveSafePath(root, 'data/file.txt')).toBe(path.join(root, 'data', 'file.txt'));
  });
  it('rejects absolute paths outside the sandbox (treated as relative-to-root)', () => {
    // POLICY: leading '/' in user input means "root of sandbox", not filesystem root.
    // So '/etc/passwd' resolves to '<root>/etc/passwd' (still inside sandbox — allowed).
    // Only ../ traversal can escape.
    expect(resolveSafePath(root, '/etc/passwd')).toBe(path.join(root, 'etc', 'passwd'));
  });
  it('rejects "../" escapes', () => {
    expect(() => resolveSafePath(root, '../../../etc/passwd')).toThrow(/outside sandbox/i);
  });
  it('rejects "../" mid-path', () => {
    expect(() => resolveSafePath(root, 'data/../../etc/passwd')).toThrow(/outside sandbox/i);
  });
  it('rejects null bytes', () => {
    expect(() => resolveSafePath(root, 'data\x00.txt')).toThrow(/null byte/i);
  });
  it('treats input "/" as root of sandbox, not filesystem', () => {
    expect(resolveSafePath(root, '/')).toBe(root);
  });
  it('handles empty path as root', () => {
    expect(resolveSafePath(root, '')).toBe(root);
  });
  it('handles dot-segments inside sandbox', () => {
    fs.mkdirSync(path.join(root, 'data'));
    expect(resolveSafePath(root, './data/./file.txt')).toBe(path.join(root, 'data', 'file.txt'));
  });
  it('canonicalizes redundant slashes', () => {
    fs.mkdirSync(path.join(root, 'data'));
    expect(resolveSafePath(root, 'data//file.txt')).toBe(path.join(root, 'data', 'file.txt'));
  });
  it('rejects path that resolves to exactly the parent directory', () => {
    expect(() => resolveSafePath(root, '..')).toThrow(/outside sandbox/i);
  });
  it('rejects sneaky traversal that lands on a sibling directory', () => {
    // The lexical `..`-guard rejects this before ever touching the
    // filesystem, so the sibling need not actually exist.
    expect(() => resolveSafePath(root, '../proj_2/secret')).toThrow(/outside sandbox/i);
  });

  // -------------------------------------------------------------------------
  // Symlink-safe realpath containment (P1a fix)
  // -------------------------------------------------------------------------
  describe('symlink escape (realpath containment)', () => {
    it('throws when a lexically-inside path resolves through a symlink to OUTSIDE the sandbox', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pathsandbox-outside-'));
      fs.writeFileSync(path.join(outside, 'secret'), 'top secret');
      fs.symlinkSync(outside, path.join(root, 'link'));

      // Lexically, 'link/secret' resolves to <root>/link/secret — inside
      // root by the `..`-guard's reckoning. But `link` is a symlink whose
      // REAL target is `outside`, so the real location of the read is
      // <outside>/secret — escaping the sandbox. This must throw.
      expect(() => resolveSafePath(root, 'link/secret')).toThrow(/escapes sandbox/i);

      fs.rmSync(outside, { recursive: true, force: true });
    });

    it('still resolves a legit file inside the sandbox with no symlinks involved', () => {
      fs.mkdirSync(path.join(root, 'sub'));
      fs.writeFileSync(path.join(root, 'sub', 'file.txt'), 'hello');
      expect(resolveSafePath(root, 'sub/file.txt')).toBe(path.join(root, 'sub', 'file.txt'));
    });

    it('still resolves through an INTRA-sandbox symlink (real target stays inside root)', () => {
      fs.mkdirSync(path.join(root, 'real-dir'));
      fs.writeFileSync(path.join(root, 'real-dir', 'file.txt'), 'hello');
      fs.symlinkSync(path.join(root, 'real-dir'), path.join(root, 'alias'));

      // 'alias' is a symlink, but it points to `real-dir`, which is itself
      // inside `root` — the real location never leaves the sandbox, so this
      // must be allowed.
      expect(resolveSafePath(root, 'alias/file.txt')).toBe(path.join(root, 'alias', 'file.txt'));
    });

    it('allows a write path to a NEW file under a real in-sandbox subdir (deepest-existing-ancestor containment)', () => {
      fs.mkdirSync(path.join(root, 'sub'));
      // 'new-file.txt' doesn't exist yet — containment must walk up to the
      // deepest existing ancestor ('sub', which is real and in-root) rather
      // than failing because the leaf itself can't be realpath'd.
      expect(resolveSafePath(root, 'sub/new-file.txt')).toBe(path.join(root, 'sub', 'new-file.txt'));
    });

    it('throws when the write target is a new file under a symlinked-out directory', () => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pathsandbox-outside-'));
      fs.symlinkSync(outside, path.join(root, 'out-link'));

      expect(() => resolveSafePath(root, 'out-link/new-file.txt')).toThrow(/escapes sandbox/i);

      fs.rmSync(outside, { recursive: true, force: true });
    });

    it('throws for a DANGLING in-root symlink whose target is outside root and does not exist', () => {
      // The target directory itself doesn't exist (and is never created) —
      // this is the write-escape case: `existsSync` follows symlinks and
      // reports a dangling target as "not existing", so a naive
      // deepest-existing-ancestor walk would climb PAST this symlink leaf up
      // to its in-root parent, see that parent resolves inside root, and
      // wrongly ALLOW the write. `fs.writeFile`/`appendFile` would then
      // follow the dangling symlink and create a new file OUTSIDE root. The
      // lstat-based exists check must keep `probe` on the symlink leaf so
      // `realpathSync` throws ENOENT and this is rejected instead.
      const outsideParent = fs.mkdtempSync(path.join(os.tmpdir(), 'pathsandbox-outside-'));
      const danglingTarget = path.join(outsideParent, 'planted.txt');
      fs.symlinkSync(danglingTarget, path.join(root, 'dangling-link'));

      expect(fs.existsSync(danglingTarget)).toBe(false);
      expect(() => resolveSafePath(root, 'dangling-link')).toThrow(/escapes sandbox|cannot resolve/i);

      fs.rmSync(outsideParent, { recursive: true, force: true });
    });
  });
});

describe('resolveSafePath — absolute path with sandbox-root prefix', () => {
  // Pre-2026-05-20 these tests asserted a loud reject. In production the
  // design agent kept emitting `node.data.path = "/app/data/home/blog/..."`
  // on file nodes and the reject made the executor agent fumble through
  // several retries before falling back to a different path entirely. The
  // resolved path after stripping the prefix is identical to writing the
  // same path with `prefix` removed — still strictly inside the sandbox,
  // no escape risk. Switching the policy from "reject loud" to "strip and
  // continue" eliminates the fumble without weakening security; the
  // ../-escape and resolves-outside-sandbox guards below still apply.
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pathsandbox-prefix-test-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('normalizes an absolute path with the sandbox-root prefix to the prefix-stripped path', () => {
    expect(resolveSafePath(root, path.join(root, 'foo.json'))).toBe(path.join(root, 'foo.json'));
  });

  it('normalizes the prefix on a subdir absolute path', () => {
    fs.mkdirSync(path.join(root, 'sub', 'dir'), { recursive: true });
    expect(resolveSafePath(root, path.join(root, 'sub', 'dir', 'foo.json')))
      .toBe(path.join(root, 'sub', 'dir', 'foo.json'));
  });

  it('normalizes an absolute path that IS exactly the sandbox root', () => {
    expect(resolveSafePath(root, root)).toBe(root);
  });

  it('does NOT double the prefix when an absolute-with-prefix path is normalized', () => {
    // Sanity: the old comment in pathSandbox warned about silent clamping
    // producing /<root>/<root>/foo.json. Strip-first-then-resolve must not
    // reintroduce that bug.
    const result = resolveSafePath(root, path.join(root, 'foo.json'));
    const base = path.basename(root);
    expect(result).not.toContain(`${base}/${base}/`);
    expect(result).toBe(path.join(root, 'foo.json'));
  });

  it('accepts a relative path (unchanged)', () => {
    fs.mkdirSync(path.join(root, 'subdir'));
    expect(resolveSafePath(root, 'foo.json')).toBe(path.join(root, 'foo.json'));
    expect(resolveSafePath(root, 'subdir/foo.json')).toBe(path.join(root, 'subdir', 'foo.json'));
  });

  it('still treats a leading slash NOT matching the prefix as relative-to-root (existing clamp policy)', () => {
    expect(resolveSafePath(root, '/other/foo.json')).toBe(path.join(root, 'other', 'foo.json'));
  });

  it('still rejects path that resolves outside sandbox via ..', () => {
    expect(() => resolveSafePath(root, '../outside.txt')).toThrow(/outside sandbox/);
  });

  it('still rejects path that escapes via prefix-stripped traversal', () => {
    // Defense-in-depth: even when we strip the sandbox-root prefix, the
    // resulting tail must not escape via ../ segments. Built via string
    // concatenation (not path.join, which would normalize away the '..'
    // before it ever reaches resolveSafePath) to match what the design
    // agent actually emits: a literal unnormalized `<root>/../escape.txt`.
    expect(() => resolveSafePath(root, `${root}/../escape.txt`))
      .toThrow(/outside sandbox/);
  });
});

describe('assertRealpathWithin', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'assertrealpath-test-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('throws when the sandbox root itself does not exist', () => {
    const missingRoot = path.join(root, 'does-not-exist');
    expect(() => assertRealpathWithin(missingRoot, path.join(missingRoot, 'file.txt')))
      .toThrow(/sandbox root does not exist/i);
  });

  it('passes for a path exactly equal to root', () => {
    expect(() => assertRealpathWithin(root, root)).not.toThrow();
  });

  it('passes for a real existing file inside root', () => {
    fs.writeFileSync(path.join(root, 'file.txt'), 'hi');
    expect(() => assertRealpathWithin(root, path.join(root, 'file.txt'))).not.toThrow();
  });

  it('throws for a path whose real location is outside root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'assertrealpath-outside-'));
    fs.symlinkSync(outside, path.join(root, 'escape'));
    expect(() => assertRealpathWithin(root, path.join(root, 'escape', 'file.txt')))
      .toThrow(/escapes sandbox/i);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('throws for a dangling in-root symlink leaf (target outside root, not yet created)', () => {
    const outsideParent = fs.mkdtempSync(path.join(os.tmpdir(), 'assertrealpath-outside-'));
    const danglingTarget = path.join(outsideParent, 'planted.txt');
    fs.symlinkSync(danglingTarget, path.join(root, 'dangling-link'));

    expect(fs.existsSync(danglingTarget)).toBe(false);
    // Pre-fix (existsSync-based ancestor walk): existsSync(danglingTarget's
    // symlink) follows the link, sees the missing target, reports "not
    // exists", and the walk climbs past the symlink to `root` itself —
    // which realpaths inside root, so this WRONGLY passed. Post-fix
    // (lstat-based): the symlink itself lstats fine, so `probe` stays on
    // the leaf and `realpathSync` throws ENOENT.
    expect(() => assertRealpathWithin(root, path.join(root, 'dangling-link')))
      .toThrow(/cannot resolve path/i);

    fs.rmSync(outsideParent, { recursive: true, force: true });
  });
});
