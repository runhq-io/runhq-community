import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SandboxSpawnService, type ProjectSandboxState } from './SandboxSpawnService.js';
import { SandboxedFileOps, SandboxConfinementUnavailableError } from './SandboxedFileOps.js';

const hasBwrap =
  spawnSync('which', ['bwrap']).status === 0 && new SandboxSpawnService().mode() !== 'none';

// Build a strict (confined) sandbox over `proj`, with a sibling project next to
// it that must remain invisible, and a getSandboxParams resolver returning it.
function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sfo-'));
  const proj = path.join(base, 'proj');
  const sibling = path.join(base, 'sibling');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(proj, 'src', 'app.ts'), 'export const NEEDLE = 1;\n');
  fs.writeFileSync(path.join(proj, '.env'), 'PROD_SECRET=super-secret\n');
  fs.writeFileSync(path.join(sibling, '.env'), 'SIBLING=other\n');

  const state: ProjectSandboxState = {
    projectId: 'p1', enabled: false, trusted: false,
    projectFolder: proj, allowlist: [],
    strict: true, deniedGlobs: ['.env', '.env.*', '**/.env', '**/.env.*'],
  };
  const ops = new SandboxedFileOps({
    sandboxSpawnService: new SandboxSpawnService(),
    getSandboxParams: () => ({ state, worktreePath: undefined }),
  });
  return { base, proj, sibling, ops, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

describe.runIf(hasBwrap)('SandboxedFileOps — real bwrap confinement (Option B)', () => {
  it('reads an ordinary project file', () => {
    const { proj, ops, cleanup } = setup();
    try {
      expect(ops.read('p1', 'job', 'src/app.ts').content).toBe('export const NEEDLE = 1;\n');
    } finally { cleanup(); }
    void proj;
  });

  it('CANNOT read the masked .env (the secret never comes back)', () => {
    const { ops, cleanup } = setup();
    try {
      // .env is masked with /dev/null inside the sandbox: either an empty read
      // or a permission error — never the real secret.
      let leaked = false;
      try { leaked = ops.read('p1', 'job', '.env').content.includes('super-secret'); }
      catch { leaked = false; }
      expect(leaked).toBe(false);
    } finally { cleanup(); }
  });

  it('CANNOT reach the sibling project (absent from the namespace)', () => {
    const { ops, sibling, cleanup } = setup();
    try {
      expect(() => ops.read('p1', 'job', path.join(sibling, '.env'))).toThrow();
    } finally { cleanup(); }
  });

  it('writes/append persist on the host inside the project', () => {
    const { proj, ops, cleanup } = setup();
    try {
      ops.write('p1', 'job', 'notes.md', 'hello');
      ops.append('p1', 'job', 'notes.md', ' world');
      expect(fs.readFileSync(path.join(proj, 'notes.md'), 'utf8')).toBe('hello world');
    } finally { cleanup(); }
  });

  it('CANNOT read an absolute host path (clamped to the project root)', () => {
    const { ops, cleanup } = setup();
    try {
      expect(() => ops.read('p1', 'job', '/etc/hostname')).toThrow();
      expect(() => ops.read('p1', 'job', '/proc/self/environ')).toThrow();
    } finally { cleanup(); }
  });

  it('CANNOT traverse out of the project with ..', () => {
    const { ops, cleanup } = setup();
    try {
      expect(() => ops.read('p1', 'job', '../sibling/.env')).toThrow();
    } finally { cleanup(); }
  });

  it('does not leak server env secrets via a symlink to /proc/self/environ', () => {
    const prev = process.env.SFO_PLANTED_SECRET;
    process.env.SFO_PLANTED_SECRET = 'planted-should-not-leak';
    const { proj, ops, cleanup } = setup();
    try {
      // Plant a symlink inside the project pointing at the helper's own environ.
      // Two independent defenses must hold: (1) the realpath clamp rejects the
      // symlink because it escapes the project root; (2) even if it didn't, the
      // helper runs with a scrubbed whitelist env, so the secret isn't present.
      fs.symlinkSync('/proc/self/environ', path.join(proj, 'envlink'));
      let leaked = false;
      try { leaked = ops.read('p1', 'job', 'envlink').content.includes('planted-should-not-leak'); }
      catch { leaked = false; }
      expect(leaked).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.SFO_PLANTED_SECRET;
      else process.env.SFO_PLANTED_SECRET = prev;
      cleanup();
    }
  });

  it('writes a large payload in full (no short write) and overwrites cleanly', () => {
    const { proj, ops, cleanup } = setup();
    try {
      const big = 'x'.repeat(2 * 1024 * 1024) + 'END';
      ops.write('p1', 'job', 'big.txt', big);
      expect(fs.readFileSync(path.join(proj, 'big.txt'), 'utf8')).toBe(big);
      // 'w' truncates+overwrites, not appends
      ops.write('p1', 'job', 'big.txt', 'small');
      expect(fs.readFileSync(path.join(proj, 'big.txt'), 'utf8')).toBe('small');
    } finally { cleanup(); }
  });

  it('lists, finds, and searches within the confined view', () => {
    const { ops, cleanup } = setup();
    try {
      const names = ops.list('p1', 'job', '.').map(e => e.name).sort();
      expect(names).toContain('src');
      expect(ops.find('p1', 'job', '**/*.ts').map(f => f.path)).toContain('src/app.ts');
      const hits = ops.search('p1', 'job', 'NEEDLE');
      expect(hits.some(h => h.file === 'src/app.ts')).toBe(true);
      // the secret is not searchable — .env is masked to empty inside the sandbox
      expect(ops.search('p1', 'job', 'super-secret').length).toBe(0);
    } finally { cleanup(); }
  });
});

describe('SandboxedFileOps — fail closed without a strict sandbox', () => {
  it('throws when getSandboxParams yields no strict state (never falls back to host fs)', () => {
    const ops = new SandboxedFileOps({
      sandboxSpawnService: new SandboxSpawnService(() => 'none'),
      getSandboxParams: () => null,
    });
    expect(() => ops.read('p1', 'job', 'anything')).toThrow(SandboxConfinementUnavailableError);
  });
});
