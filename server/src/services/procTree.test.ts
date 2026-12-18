import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseProcStat, processAlive, snapshotProcTree, snapshotProcSubtrees } from './procTree.js';

/**
 * The tree is read from a fake `/proc` laid out on disk, so the parsing — the
 * only part that can go wrong — is exercised against the real file shapes.
 */

let root: string;

function stat(pid: number, comm: string, ppid: number, starttime: string): string {
  // Real layout: pid (comm) state ppid pgrp session tty tpgid flags minflt
  // cminflt majflt cmajflt utime stime cutime cstime prio nice threads
  // itrealvalue starttime ...
  const tail = ['S', String(ppid), '1', '1', '0', '-1', '4194560', '0', '0', '0', '0', '0', '0', '0', '0', '20', '0', '1', '0', starttime, '1234', '0'];
  return `${pid} (${comm}) ${tail.join(' ')}\n`;
}

function proc(pid: number, opts: { comm: string; ppid: number; starttime?: string; argv?: string[]; cwd?: string }): void {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'stat'), stat(pid, opts.comm, opts.ppid, opts.starttime ?? '100'));
  if (opts.argv) fs.writeFileSync(path.join(dir, 'cmdline'), opts.argv.join('\0') + '\0');
  if (opts.cwd) fs.symlinkSync(opts.cwd, path.join(dir, 'cwd'));
}

/** Lay down `/proc/<pid>/task/<pid>/children` for every process in the fake tree, as Linux does. */
function writeChildrenFiles() {
  const byParent = new Map<number, number[]>();
  const pids = fs.readdirSync(root).filter((e) => /^\d+$/.test(e)).map(Number);
  for (const pid of pids) {
    const parsed = parseProcStat(pid, fs.readFileSync(path.join(root, String(pid), 'stat'), 'utf8'));
    if (parsed) (byParent.get(parsed.ppid) ?? byParent.set(parsed.ppid, []).get(parsed.ppid)!).push(pid);
  }
  for (const pid of pids) {
    const dir = path.join(root, String(pid), 'task', String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'children'), (byParent.get(pid) ?? []).join(' ') + (byParent.get(pid)?.length ? ' ' : ''));
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fakeproc-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('parseProcStat', () => {
  it('reads ppid and starttime from after the comm parentheses', () => {
    expect(parseProcStat(42, stat(42, 'bash', 7, '832316'))).toEqual({ pid: 42, ppid: 7, comm: 'bash', starttime: '832316' });
  });

  it('survives a comm that contains spaces and a closing paren', () => {
    const parsed = parseProcStat(9, stat(9, 'my (odd) name', 3, '5'));
    expect(parsed?.comm).toBe('my (odd) name');
    expect(parsed?.ppid).toBe(3);
    expect(parsed?.starttime).toBe('5');
  });

  it('rejects garbage', () => {
    expect(parseProcStat(1, 'not a stat line')).toBeNull();
  });
});

describe('snapshotProcTree', () => {
  it('builds parent → children edges and walks descendants nearest-first', () => {
    proc(100, { comm: 'bash', ppid: 1, argv: ['/bin/bash', '--login', '-i'] });
    proc(200, { comm: 'bwrap', ppid: 100, argv: ['bwrap'] });
    proc(300, { comm: 'bash', ppid: 200 });
    proc(400, { comm: 'claude', ppid: 300, argv: ['claude', '--name', 'task:x'], cwd: '/work/x' });
    proc(500, { comm: 'node', ppid: 1, argv: ['node', 'server.js'] });

    const snap = snapshotProcTree(root);
    expect(snap.childrenOf(100)).toEqual([200]);
    expect(snap.descendantsOf(100).map((p) => p.pid)).toEqual([200, 300, 400]);
    expect(snap.infoOf(400)?.argv).toEqual(['claude', '--name', 'task:x']);
    expect(snap.cwdOf(400)).toBe('/work/x');
    expect(snap.descendantsOf(500)).toEqual([]);
  });

  it('skips entries that are not processes or vanished mid-read', () => {
    proc(100, { comm: 'bash', ppid: 1 });
    fs.mkdirSync(path.join(root, 'self'));
    fs.mkdirSync(path.join(root, '999')); // no stat file: exited between readdir and read
    const snap = snapshotProcTree(root);
    expect(snap.infoOf(100)?.comm).toBe('bash');
    expect(snap.infoOf(999)).toBeUndefined();
  });

  it('is empty when there is no /proc at all', () => {
    const snap = snapshotProcTree(path.join(root, 'missing'));
    expect(snap.descendantsOf(1)).toEqual([]);
  });
});

describe('processAlive', () => {
  it('is true only for the same pid AND start time — a recycled pid is a different process', () => {
    proc(100, { comm: 'claude', ppid: 1, starttime: '832316' });
    expect(processAlive(100, '832316', root)).toBe(true);
    expect(processAlive(100, '1', root)).toBe(false);
    expect(processAlive(101, '832316', root)).toBe(false);
  });
});

describe('snapshotProcSubtrees', () => {
  const tree = () => {
    proc(100, { comm: 'bash', ppid: 1, argv: ['/bin/bash', '--login', '-i'] });
    proc(200, { comm: 'bwrap', ppid: 100, argv: ['bwrap'] });
    proc(300, { comm: 'bash', ppid: 200 });
    proc(400, { comm: 'claude', ppid: 300, argv: ['claude', '--name', 'task:x'], cwd: '/work/x' });
    proc(110, { comm: 'bash', ppid: 1 });
    proc(500, { comm: 'node', ppid: 1, argv: ['node', 'server.js'] });
    proc(600, { comm: 'unrelated', ppid: 500 });
  };

  it('reads only the requested shells and their descendants, with the same answers as the full snapshot', () => {
    tree(); writeChildrenFiles();
    const reads: string[] = [];
    const snap = snapshotProcSubtrees([100, 110], root, (file) => reads.push(file));
    const full = snapshotProcTree(root);
    expect(snap.descendantsOf(100).map((p) => p.pid)).toEqual(full.descendantsOf(100).map((p) => p.pid));
    expect(snap.childrenOf(100)).toEqual([200]);
    expect(snap.infoOf(400)?.argv).toEqual(['claude', '--name', 'task:x']);
    expect(snap.cwdOf(400)).toBe('/work/x');
    expect(snap.descendantsOf(110)).toEqual([]);
    // The server's own process and its unrelated child were never touched.
    expect(reads.some((f) => /\/(500|600)\//.test(f))).toBe(false);
    expect(snap.infoOf(500)).toBeUndefined();
  });

  it('falls back to the full tree when the kernel offers no children files', () => {
    tree(); // no writeChildrenFiles()
    const snap = snapshotProcSubtrees([100], root);
    expect(snap.descendantsOf(100).map((p) => p.pid)).toEqual([200, 300, 400]);
    expect(snap.infoOf(500)?.comm).toBe('node');
  });

  it('skips a shell that exited between the list and the read', () => {
    tree(); writeChildrenFiles();
    const snap = snapshotProcSubtrees([100, 999], root);
    expect(snap.infoOf(999)).toBeUndefined();
    expect(snap.childrenOf(100)).toEqual([200]);
  });
});
