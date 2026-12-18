import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import {
  computeSetupMemoryLimitBytes,
  createMemoryScope,
  cgroupsAvailable,
  resetScopeSweepForTests,
  type CgroupIo,
} from './memoryScope.js';

const GiB = 1024 * 1024 * 1024;
/** What an 8 GB workspace grants a setup command: total − max(1 GiB, 20 %). */
const PAGE = 4096;
const align = (n: number) => Math.floor(n / PAGE) * PAGE;
const LIMIT_8GB = align(8 * GiB - 1.6 * GiB);

/**
 * In-memory stand-in for the cgroup filesystem, faithful in the two ways that
 * decide whether confinement actually engages:
 *
 *  - **cgroupfs never creates files on write.** A write to a control file that
 *    does not exist is ENOENT, so a scope that was built wrong fails here
 *    rather than silently "succeeding".
 *  - **v2 delegates top-down.** A new v2 cgroup is born with `memory.max` only
 *    if its parent's `cgroup.subtree_control` enables memory. Without this the
 *    fake would pass a v2 implementation that can never confine anything on a
 *    real kernel.
 */
function fakeIo(
  layout: Record<string, string>,
  opts: { failWrites?: RegExp; kind?: 'v1' | 'v2'; mkdirAtMs?: number } = {},
) {
  const files = new Map<string, string>(Object.entries(layout));
  const dirs = new Set<string>(Object.keys(layout).map((p) => p.replace(/\/[^/]+$/, '')));
  const kind = opts.kind ?? (layout['/sys/fs/cgroup/cgroup.controllers'] ? 'v2' : 'v1');
  /** Directory creation times, so the sweep's age check can be exercised. */
  const mtimes = new Map<string, number>();
  const io: CgroupIo & { files: Map<string, string>; dirs: Set<string> } = {
    files,
    dirs,
    exists: (p) => files.has(p) || dirs.has(p),
    readFile: (p) => {
      const v = files.get(p);
      if (v === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      return v;
    },
    writeFile: (p, data) => {
      if (opts.failWrites?.test(p)) throw Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' });
      if (!files.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      // The kernel refuses memory.limit_in_bytes > memory.memsw.limit_in_bytes.
      // A negative value means "unlimited", as does the int64 sentinel.
      if (p.endsWith('/memory.limit_in_bytes')) {
        const raw = files.get(p.replace(/memory\.limit_in_bytes$/, 'memory.memsw.limit_in_bytes'));
        const memsw = raw === undefined || Number(raw) < 0 ? Infinity : Number(raw);
        if (Number(data) > memsw) throw Object.assign(new Error(`EINVAL: ${p}`), { code: 'EINVAL' });
      }
      if (p.endsWith('/memory.memsw.limit_in_bytes')) {
        const raw = files.get(p.replace(/memory\.memsw\.limit_in_bytes$/, 'memory.limit_in_bytes'));
        const mem = raw === undefined || Number(raw) < 0 ? 0 : Number(raw);
        if (Number(data) < mem) throw Object.assign(new Error(`EINVAL: ${p}`), { code: 'EINVAL' });
      }
      // The kernel stores v1 limits rounded DOWN to a whole page.
      if (/\/memory(\.memsw)?\.limit_in_bytes$/.test(p) && Number(data) > 0 && Number(data) < 9223372036854771712) {
        files.set(p, String(Math.floor(Number(data) / 4096) * 4096));
        return;
      }
      // `+memory` / `-memory` are edits to the enabled set, not replacements.
      if (p.endsWith('/cgroup.subtree_control') && data.startsWith('+')) {
        const enabled = new Set(files.get(p)!.split(/\s+/).filter(Boolean));
        enabled.add(data.slice(1));
        files.set(p, `${[...enabled].join(' ')}\n`);
        return;
      }
      files.set(p, data);
    },
    mkdir: (p) => {
      if (dirs.has(p)) return;
      dirs.add(p);
      mtimes.set(p, opts.mkdirAtMs ?? 0);
      files.set(`${p}/cgroup.procs`, '');
      if (kind === 'v1') {
        files.set(`${p}/memory.limit_in_bytes`, String(9223372036854771712));
        // The real host has swap accounting on, so a fresh v1 cgroup HAS this
        // file (unlimited). Omitting it made most tests exercise the
        // swap-accounting-disabled branch instead of the production one.
        files.set(`${p}/memory.memsw.limit_in_bytes`, String(9223372036854771712));
        files.set(`${p}/memory.oom_control`, 'oom_kill_disable 0\nunder_oom 0\noom_kill 0\n');
        files.set(`${p}/memory.failcnt`, '0');
        files.set(`${p}/memory.memsw.failcnt`, '0');
        files.set(`${p}/memory.max_usage_in_bytes`, '0');
        return;
      }
      files.set(`${p}/cgroup.subtree_control`, '');
      files.set(`${p}/memory.events`, 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n');
      // memory.max exists only where the parent delegated the controller.
      const parentControl = files.get(`${p.replace(/\/[^/]+$/, '')}/cgroup.subtree_control`) ?? '';
      if (parentControl.split(/\s+/).includes('memory')) files.set(`${p}/memory.max`, 'max');
    },
    rmdir: (p) => {
      if (!dirs.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      if ((files.get(`${p}/cgroup.procs`) ?? '').trim().length > 0) {
        throw Object.assign(new Error(`EBUSY: ${p}`), { code: 'EBUSY' });
      }
      dirs.delete(p);
      for (const key of [...files.keys()]) if (key.startsWith(`${p}/`)) files.delete(key);
    },
    readdir: (p) => {
      if (!dirs.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      const kids = new Set<string>();
      for (const d of dirs) {
        if (d.startsWith(`${p}/`)) kids.add(d.slice(p.length + 1).split('/')[0]);
      }
      return [...kids];
    },
    mtimeMs: (p) => (dirs.has(p) ? (mtimes.get(p) ?? 0) : null),
  };
  return io;
}

const V1_ROOT = { '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712' };
const V2_ROOT = {
  '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory pids\n',
  '/sys/fs/cgroup/cgroup.subtree_control': 'memory\n',
};

beforeEach(() => resetScopeSweepForTests());

describe('computeSetupMemoryLimitBytes', () => {
  it('leaves a fifth of an 8GB workspace for the server and everything else', () => {
    expect(computeSetupMemoryLimitBytes(8 * GiB)).toBe(LIMIT_8GB);
  });

  it('reserves a proportional share on a large box', () => {
    expect(computeSetupMemoryLimitBytes(32 * GiB)).toBe(align(32 * GiB - 6.4 * GiB));
  });

  it('never reserves less than the absolute floor on a small box', () => {
    // 4GB: 20% = 0.8GB, below the 1GB absolute reserve → reserve 1GB.
    expect(computeSetupMemoryLimitBytes(4 * GiB)).toBe(3 * GiB);
    expect(computeSetupMemoryLimitBytes(2 * GiB)).toBe(1 * GiB);
  });

  it('never lets the reserve swallow more than half of a tiny box', () => {
    // A flat 1GB reserve on a 1GB box would leave the setup nothing at all —
    // and a floor that ignores the reserve would hand the setup the whole box,
    // so global pressure hits before the cgroup limit ever does. Half each.
    expect(computeSetupMemoryLimitBytes(1 * GiB)).toBe(512 * 1024 * 1024);
    expect(computeSetupMemoryLimitBytes(512 * 1024 * 1024)).toBe(256 * 1024 * 1024);
  });

  it('always leaves at least as much for the rest of the box as it grants', () => {
    for (const total of [512 * 1024 * 1024, 1 * GiB, 2 * GiB, 4 * GiB, 8 * GiB, 32 * GiB]) {
      const limit = computeSetupMemoryLimitBytes(total)!;
      expect(total - limit).toBeGreaterThanOrEqual(Math.min(limit, 1 * GiB));
    }
  });

  it('honours an explicit operator override', () => {
    expect(computeSetupMemoryLimitBytes(8 * GiB, 3072)).toBe(3072 * 1024 * 1024);
  });

  it('ignores a nonsensical override', () => {
    const dflt = LIMIT_8GB;
    expect(computeSetupMemoryLimitBytes(8 * GiB, 0)).toBe(dflt);
    expect(computeSetupMemoryLimitBytes(8 * GiB, Number.NaN)).toBe(dflt);
    expect(computeSetupMemoryLimitBytes(8 * GiB, -5)).toBe(dflt);
  });

  it('returns null when the box size cannot be determined', () => {
    expect(computeSetupMemoryLimitBytes(0)).toBeNull();
  });

  it('falls back to the computed limit for an override that floors to nothing', () => {
    // A fractional override used to floor to 0 MiB and build a zero-byte
    // cgroup, which kills every command instantly.
    expect(computeSetupMemoryLimitBytes(8 * GiB, 0.5)).toBe(LIMIT_8GB);
    expect(computeSetupMemoryLimitBytes(8 * GiB, 0.99)).toBe(LIMIT_8GB);
  });

  it('is page-aligned, so the applied limit reads back as the one we asked for', () => {
    for (const total of [8 * GiB, 32 * GiB, 3 * GiB + 12345]) {
      expect(computeSetupMemoryLimitBytes(total)! % PAGE).toBe(0);
    }
  });

  it('declines to confine a box too small for a usable limit', () => {
    expect(computeSetupMemoryLimitBytes(1024)).toBeNull();
    expect(computeSetupMemoryLimitBytes(4 * 1024 * 1024)).toBeNull();
  });
});

describe('createMemoryScope on cgroup v1', () => {
  it('creates the scope and applies the memory limit', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-1', { io, memTotalBytes: 8 * GiB });

    expect(scope.limitBytes).toBe(LIMIT_8GB);
    expect(scope.joinPath).toBe('/sys/fs/cgroup/memory/runhq/preview-setup-1/cgroup.procs');
    expect(io.files.get('/sys/fs/cgroup/memory/runhq/preview-setup-1/memory.limit_in_bytes')).toBe(String(LIMIT_8GB));
  });

  it('also caps memory+swap so the limit cannot be dodged via swap', () => {
    const io = fakeIo(V1_ROOT);
    io.mkdir('/sys/fs/cgroup/memory/runhq/preview-setup-2');
    io.files.set('/sys/fs/cgroup/memory/runhq/preview-setup-2/memory.memsw.limit_in_bytes', '-1');
    const scope = createMemoryScope('preview-setup-2', { io, memTotalBytes: 8 * GiB });

    expect(io.files.get('/sys/fs/cgroup/memory/runhq/preview-setup-2/memory.memsw.limit_in_bytes')).toBe(String(LIMIT_8GB));
    scope.release();
  });

  it('reports a kill once the kernel OOM-kills something inside the scope', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-3', { io, memTotalBytes: 8 * GiB });

    expect(scope.memoryKill()).toBeNull();
    io.files.set('/sys/fs/cgroup/memory/runhq/preview-setup-3/memory.failcnt', '3');
    io.files.set(
      '/sys/fs/cgroup/memory/runhq/preview-setup-3/memory.oom_control',
      'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n',
    );
    expect(scope.memoryKill()).toBe('own');
  });

  it('does not blame a run the shared budget killed for exceeding its OWN budget', () => {
    // Two previews build at once. This one never reaches its own cap (failcnt
    // stays 0), but it owns the fattest process, so the parent-budget OOM kill
    // lands here. Telling its coder to shrink a command that was not at fault
    // sends the next attempt off simplifying the wrong thing.
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-innocent', { io, memTotalBytes: 8 * GiB });
    io.files.set(
      '/sys/fs/cgroup/memory/runhq/preview-setup-innocent/memory.oom_control',
      'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n',
    );

    expect(scope.memoryKill()).toBe('shared');
  });

  it('falls back to failcnt on kernels whose oom_control has no oom_kill counter', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-4', { io, memTotalBytes: 8 * GiB });
    io.files.set(
      '/sys/fs/cgroup/memory/runhq/preview-setup-4/memory.oom_control',
      'oom_kill_disable 0\nunder_oom 0\n',
    );
    expect(scope.memoryKill()).toBeNull();
    io.files.set('/sys/fs/cgroup/memory/runhq/preview-setup-4/memory.failcnt', '17');
    expect(scope.memoryKill()).toBe('own');
  });

  it('removes the scope on release', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-5', { io, memTotalBytes: 8 * GiB });
    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-5')).toBe(true);
    scope.release();
    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-5')).toBe(false);
  });

  it('is idempotent on release', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-6', { io, memTotalBytes: 8 * GiB });
    scope.release();
    expect(() => scope.release()).not.toThrow();
  });

  it('caps the shared parent too, so concurrent setups share one budget', () => {
    // Per-run caps alone would let N concurrent preview setups (PR preview,
    // AI-setup verify) commit N × the limit — the
    // same unbounded box, just needing two builds instead of one.
    const io = fakeIo(V1_ROOT);
    createMemoryScope('preview-setup-a', { io, memTotalBytes: 8 * GiB });
    createMemoryScope('preview-setup-b', { io, memTotalBytes: 8 * GiB });

    expect(io.files.get('/sys/fs/cgroup/memory/runhq/memory.limit_in_bytes')).toBe(String(LIMIT_8GB));
  });

  it('reuses (and re-limits) a scope directory left behind by a hard-killed run', () => {
    const io = fakeIo(V1_ROOT);
    io.mkdir('/sys/fs/cgroup/memory/runhq/preview-setup-7');
    io.files.set('/sys/fs/cgroup/memory/runhq/preview-setup-7/memory.limit_in_bytes', '123');
    const scope = createMemoryScope('preview-setup-7', { io, memTotalBytes: 8 * GiB });
    expect(scope.limitBytes).toBe(LIMIT_8GB);
    expect(io.files.get('/sys/fs/cgroup/memory/runhq/preview-setup-7/memory.limit_in_bytes')).toBe(String(LIMIT_8GB));
  });
});

describe('createMemoryScope on cgroup v2', () => {
  it('creates the scope under the unified hierarchy and writes memory.max', () => {
    const io = fakeIo(V2_ROOT);
    const scope = createMemoryScope('preview-setup-v2', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).toBe('/sys/fs/cgroup/runhq/preview-setup-v2/cgroup.procs');
    expect(io.files.get('/sys/fs/cgroup/runhq/preview-setup-v2/memory.max')).toBe(String(LIMIT_8GB));
  });

  it('reports a kill from memory.events', () => {
    const io = fakeIo(V2_ROOT);
    const scope = createMemoryScope('preview-setup-v2b', { io, memTotalBytes: 8 * GiB });
    io.files.set('/sys/fs/cgroup/runhq/preview-setup-v2b/memory.events', 'low 0\nhigh 0\nmax 4\noom 1\noom_kill 1\n');
    expect(scope.memoryKill()).toBe('own');
  });

  it('separates a shared-budget kill from an own-cap kill', () => {
    const io = fakeIo(V2_ROOT);
    const scope = createMemoryScope('preview-setup-v2-shared', { io, memTotalBytes: 8 * GiB });
    // oom_kill without a `max` event: this scope never hit its own limit.
    io.files.set('/sys/fs/cgroup/runhq/preview-setup-v2-shared/memory.events', 'low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\n');
    expect(scope.memoryKill()).toBe('shared');
  });

  it('delegates memory down BOTH levels, or the scope has no memory.max at all', () => {
    // v2 delegation is top-down and per-level: enabling `memory` on the root
    // only gives `runhq` its own `memory.max`. The scopes UNDER `runhq` get
    // theirs only if `runhq` delegates in turn.
    const io = fakeIo(V2_ROOT);
    const scope = createMemoryScope('preview-setup-v2-deep', { io, memTotalBytes: 8 * GiB });

    expect(io.files.get('/sys/fs/cgroup/runhq/cgroup.subtree_control')).toContain('memory');
    expect(io.files.get('/sys/fs/cgroup/runhq/memory.max')).toBe(String(LIMIT_8GB));
    expect(io.files.get('/sys/fs/cgroup/runhq/preview-setup-v2-deep/memory.max')).toBe(String(LIMIT_8GB));
    expect(scope.joinPath).toBe('/sys/fs/cgroup/runhq/preview-setup-v2-deep/cgroup.procs');
  });

  it('asks for the memory controller to be delegated when it is not already', () => {
    const io = fakeIo({
      '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory pids\n',
      '/sys/fs/cgroup/cgroup.subtree_control': 'cpu\n',
    });
    const scope = createMemoryScope('preview-setup-v2d', { io, memTotalBytes: 8 * GiB });

    expect(io.files.get('/sys/fs/cgroup/cgroup.subtree_control')).toContain('memory');
    expect(scope.joinPath).not.toBeNull();
  });

  it('stays unconfined when the memory controller cannot be delegated', () => {
    // The usual case on a VM: the root cgroup holds processes, so the kernel's
    // no-internal-process rule refuses the delegation.
    const io = fakeIo(
      {
        '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory pids\n',
        '/sys/fs/cgroup/cgroup.subtree_control': 'cpu\n',
      },
      { failWrites: /cgroup\.subtree_control$/ },
    );
    const scope = createMemoryScope('preview-setup-v2e', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).toBeNull();
    expect(scope.limitBytes).toBeNull();
  });

  it('does not treat mere `max` pressure events as a kill', () => {
    const io = fakeIo(V2_ROOT);
    const scope = createMemoryScope('preview-setup-v2c', { io, memTotalBytes: 8 * GiB });
    io.files.set('/sys/fs/cgroup/runhq/preview-setup-v2c/memory.events', 'low 0\nhigh 0\nmax 4\noom 0\noom_kill 0\n');
    expect(scope.memoryKill()).toBeNull();
  });
});

describe('createMemoryScope when confinement is impossible', () => {
  it('returns an unconfined scope when no cgroup filesystem is present', () => {
    const io = fakeIo({});
    const scope = createMemoryScope('preview-setup-none', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).toBeNull();
    expect(scope.limitBytes).toBeNull();
    expect(scope.memoryKill()).toBeNull();
    expect(() => scope.release()).not.toThrow();
  });

  it('returns an unconfined scope — never throws — when the hierarchy is read-only', () => {
    const io = fakeIo(V1_ROOT, { failWrites: /.*/ });
    io.mkdir = () => { throw Object.assign(new Error('EROFS'), { code: 'EROFS' }); };
    const scope = createMemoryScope('preview-setup-ro', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).toBeNull();
    expect(scope.limitBytes).toBeNull();
  });

  it('returns an unconfined scope when the box size is unknown', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-unknown', { io, memTotalBytes: 0 });
    expect(scope.joinPath).toBeNull();
  });

  it('cleans up the half-built scope when the limit cannot be written', () => {
    // Fail only the CHILD's write: failing the parent's would abort before a
    // child directory ever exists, so the test would never reach its scenario.
    const io = fakeIo(V1_ROOT, { failWrites: /preview-setup-nolimit\/memory\.(memsw\.)?limit_in_bytes$/ });
    const scope = createMemoryScope('preview-setup-nolimit', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).toBeNull();
    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-nolimit')).toBe(false);
  });
});

describe('cgroupsAvailable (real filesystem probe)', () => {
  it('agrees with what is actually mounted on this host', () => {
    const expected = fs.existsSync('/sys/fs/cgroup/memory') || fs.existsSync('/sys/fs/cgroup/cgroup.controllers');
    expect(cgroupsAvailable()).toBe(expected);
  });
});

describe('createMemoryScope against the real cgroup filesystem', () => {
  const writable = (() => {
    if (!cgroupsAvailable()) return false;
    try {
      const probe = '/sys/fs/cgroup/memory/runhq-write-probe';
      fs.mkdirSync(probe, { recursive: true });
      fs.rmdirSync(probe);
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!writable)('really creates, limits and removes a scope', () => {
    const scope = createMemoryScope(`preview-setup-vitest-${process.pid}`);
    try {
      expect(scope.joinPath).not.toBeNull();
      expect(scope.limitBytes).toBeGreaterThan(0);
      const limitFile = scope.joinPath!.replace(/cgroup\.procs$/, 'memory.limit_in_bytes');
      // The kernel rounds the stored limit down to a whole number of pages.
      const applied = Number(fs.readFileSync(limitFile, 'utf8').trim());
      expect(applied).toBeLessThanOrEqual(scope.limitBytes!);
      expect(scope.limitBytes! - applied).toBeLessThan(4096);
      expect(scope.memoryKill()).toBeNull();
    } finally {
      scope.release();
    }
    expect(fs.existsSync(`/sys/fs/cgroup/memory/runhq/preview-setup-vitest-${process.pid}`)).toBe(false);
  });
});

describe('scope naming', () => {
  it('never lets a caller-supplied label escape the scope root', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('../../escape attempt/x', { io, memTotalBytes: 8 * GiB });
    expect(scope.joinPath).toBe('/sys/fs/cgroup/memory/runhq/______escape-attempt_x/cgroup.procs');
  });
});

describe('release retries a busy scope', () => {
  it('retries when the kernel still has processes in the scope', () => {
    vi.useFakeTimers();
    try {
      const io = fakeIo(V1_ROOT);
      let busy = 2;
      const realRmdir = io.rmdir;
      io.rmdir = (p: string) => {
        if (busy-- > 0) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        realRmdir(p);
      };
      const scope = createMemoryScope('preview-setup-busy', { io, memTotalBytes: 8 * GiB });
      scope.release();
      expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-busy')).toBe(true);
      vi.advanceTimersByTime(2000);
      expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-busy')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createMemoryScope limit writes against kernel rules', () => {
  it('raises memsw BEFORE memory, which the kernel would otherwise refuse', () => {
    // Verified on this host's 6.12 kernel: writing memory.limit_in_bytes above
    // an existing memory.memsw.limit_in_bytes fails EINVAL. Getting the order
    // wrong throws, and the caller's catch silently runs the build unconfined.
    const io = fakeIo(V1_ROOT);
    const dir = '/sys/fs/cgroup/memory/runhq/preview-setup-raise';
    io.mkdir(dir);
    io.files.set(`${dir}/memory.memsw.limit_in_bytes`, String(256 * 1024 * 1024));
    io.files.set(`${dir}/memory.limit_in_bytes`, String(256 * 1024 * 1024));

    const scope = createMemoryScope('preview-setup-raise', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).not.toBeNull();
    expect(io.files.get(`${dir}/memory.limit_in_bytes`)).toBe(String(LIMIT_8GB));
    expect(io.files.get(`${dir}/memory.memsw.limit_in_bytes`)).toBe(String(LIMIT_8GB));
  });

  it('lowers memory BEFORE memsw, for the same reason in reverse', () => {
    const io = fakeIo(V1_ROOT);
    const dir = '/sys/fs/cgroup/memory/runhq/preview-setup-lower';
    io.mkdir(dir);
    io.files.set(`${dir}/memory.memsw.limit_in_bytes`, String(7 * GiB));
    io.files.set(`${dir}/memory.limit_in_bytes`, String(7 * GiB));

    const scope = createMemoryScope('preview-setup-lower', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).not.toBeNull();
    expect(io.files.get(`${dir}/memory.limit_in_bytes`)).toBe(String(LIMIT_8GB));
  });

  it('does not rewrite a limit that is already correct', () => {
    // Writing a memory limit is not a cheap store — if the new value is under
    // current usage the kernel reclaims (and may OOM-kill) inside the write
    // syscall, on the server's event loop. The shared parent is re-visited on
    // every single run, so this is the difference between one such write and
    // one per preview boot forever.
    const io = fakeIo(V1_ROOT);
    createMemoryScope('preview-setup-first', { io, memTotalBytes: 8 * GiB });
    const writes: string[] = [];
    const inner = io.writeFile;
    io.writeFile = (p, d) => { writes.push(p); inner(p, d); };

    createMemoryScope('preview-setup-second', { io, memTotalBytes: 8 * GiB });

    expect(writes).not.toContain('/sys/fs/cgroup/memory/runhq/memory.limit_in_bytes');
    expect(writes).toContain('/sys/fs/cgroup/memory/runhq/preview-setup-second/memory.limit_in_bytes');
  });

  it('refuses to adopt a scope that still has processes in it', () => {
    // Names carry a per-process token so this should be unreachable — but a
    // pid-reusing restart is exactly what makes "unreachable" false, and
    // adopting a live scope would put two runs under one cap and read the
    // other run's kill counters.
    const io = fakeIo(V1_ROOT);
    io.mkdir('/sys/fs/cgroup/memory/runhq/preview-setup-occupied');
    io.files.set('/sys/fs/cgroup/memory/runhq/preview-setup-occupied/cgroup.procs', '4242\n');

    const scope = createMemoryScope('preview-setup-occupied', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).toBeNull();
    expect(scope.limitBytes).toBeNull();
  });

  it('reports scope membership so a silent enrolment failure is visible', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-member', { io, memTotalBytes: 8 * GiB });

    expect(scope.hasMember(99)).toBe(false);
    io.files.set('/proc/99/cgroup', '8:memory:/runhq/preview-setup-member\n0::/\n');
    expect(scope.hasMember(99)).toBe(true);
  });

  it('still counts a process that moved itself into a cgroup BELOW the scope', () => {
    // Such a process is still under our cap. Testing the scope's own member
    // list instead would report it as escaped and warn on every run.
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-nested', { io, memTotalBytes: 8 * GiB });
    io.files.set('/proc/77/cgroup', '8:memory:/runhq/preview-setup-nested/inner\n');

    expect(scope.hasMember(77)).toBe(true);
  });

  it('does not mistake a similarly-named sibling scope for membership', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-sib', { io, memTotalBytes: 8 * GiB });
    io.files.set('/proc/88/cgroup', '8:memory:/runhq/preview-setup-sibling\n');

    expect(scope.hasMember(88)).toBe(false);
  });
});

describe('createMemoryScope adoption and housekeeping', () => {

  it('repairs an unlimited swap cap on the shared parent it adopts every run', () => {
    // The `runhq` parent is the one cgroup genuinely carried across runs and
    // restarts (child scopes are per-run and swept). Returning early because
    // its memory limit already held would leave an unlimited memsw — the
    // escape hatch — in place forever.
    const io = fakeIo(V1_ROOT);
    const parent = '/sys/fs/cgroup/memory/runhq';
    io.mkdir(parent);
    io.files.set(`${parent}/memory.memsw.limit_in_bytes`, String(9223372036854771712));
    io.files.set(`${parent}/memory.limit_in_bytes`, String(LIMIT_8GB));

    createMemoryScope('preview-setup-memsw-repair', { io, memTotalBytes: 8 * GiB });

    expect(io.files.get(`${parent}/memory.memsw.limit_in_bytes`)).toBe(String(LIMIT_8GB));
  });

  it('keeps the parent\'s existing cap rather than failing open when memsw cannot be raised', () => {
    // Raising memory past an unchanged lower memsw is EINVAL, which used to
    // throw out of ensureParent and drop every run to UNCONFINED. A
    // tighter-than-intended cap beats no cap at all.
    const io = fakeIo(V1_ROOT, { failWrites: /runhq\/memory\.memsw/ });
    const parent = '/sys/fs/cgroup/memory/runhq';
    io.mkdir(parent);
    io.files.set(`${parent}/memory.memsw.limit_in_bytes`, String(256 * 1024 * 1024));
    io.files.set(`${parent}/memory.limit_in_bytes`, String(256 * 1024 * 1024));

    const scope = createMemoryScope('preview-setup-stuck', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).not.toBeNull(); // still confined…
    expect(io.files.get(`${parent}/memory.limit_in_bytes`)).toBe(String(256 * 1024 * 1024)); // …at the old cap
  });

  it('sweeps empty scopes left by earlier runs, once per process', () => {
    const io = fakeIo(V1_ROOT);
    io.mkdir('/sys/fs/cgroup/memory/runhq/preview-setup-dead');
    io.mkdir('/sys/fs/cgroup/memory/runhq/preview-setup-busy');
    io.files.set('/sys/fs/cgroup/memory/runhq/preview-setup-busy/cgroup.procs', '1234\n');

    createMemoryScope('preview-setup-new', { io, memTotalBytes: 8 * GiB });

    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-dead')).toBe(false);
    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-busy')).toBe(true);
  });

  it('does not sweep anything that is not one of ours', () => {
    const io = fakeIo(V1_ROOT);
    io.mkdir('/sys/fs/cgroup/memory/runhq/someone-elses-cgroup');

    createMemoryScope('preview-setup-x', { io, memTotalBytes: 8 * GiB });

    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/someone-elses-cgroup')).toBe(true);
  });
});

describe('memoryKill discriminates with the caps this module actually sets', () => {
  it("calls it 'own' when only the MEMSW counter moved — the production case", () => {
    // With memsw == memory (what applyLimit configures) an own-cap kill trips
    // memory.memsw.failcnt and leaves memory.failcnt at 0. Measured on 6.12:
    // own → memory 0 / memsw 54; parent → memory 0 / memsw 0. Testing
    // memory.failcnt alone reported every own-cap kill as 'shared'.
    const io = fakeIo(V1_ROOT);
    const dir = '/sys/fs/cgroup/memory/runhq/preview-setup-memsw-kill';
    const scope = createMemoryScope('preview-setup-memsw-kill', { io, memTotalBytes: 8 * GiB });
    io.files.set(`${dir}/memory.oom_control`, 'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n');
    io.files.set(`${dir}/memory.failcnt`, '0');
    io.files.set(`${dir}/memory.memsw.failcnt`, '54');

    expect(scope.memoryKill()).toBe('own');
  });

  it("calls it 'shared' only when NEITHER counter moved", () => {
    const io = fakeIo(V1_ROOT);
    const dir = '/sys/fs/cgroup/memory/runhq/preview-setup-neither';
    const scope = createMemoryScope('preview-setup-neither', { io, memTotalBytes: 8 * GiB });
    io.files.set(`${dir}/memory.oom_control`, 'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n');

    expect(scope.memoryKill()).toBe('shared');
  });
});

describe('reported limit is the one actually in force', () => {
  /** A parent stuck at 256 MiB: its memsw cannot be raised, so nor can its memory cap. */
  function stuckParent() {
    const io = fakeIo(V1_ROOT, { failWrites: /runhq\/memory\.memsw/ });
    io.mkdir('/sys/fs/cgroup/memory/runhq');
    io.files.set('/sys/fs/cgroup/memory/runhq/memory.memsw.limit_in_bytes', String(256 * 1024 * 1024));
    io.files.set('/sys/fs/cgroup/memory/runhq/memory.limit_in_bytes', String(256 * 1024 * 1024));
    return io;
  }

  it('reports the SHARED PARENT cap, exactly, when it is the tighter one', () => {
    // Otherwise a run killed by a lower parent cap is told it had a budget it
    // never had.
    const io = stuckParent();
    const scope = createMemoryScope('preview-setup-parentcap', { io, memTotalBytes: 8 * GiB });

    expect(io.files.get('/sys/fs/cgroup/memory/runhq/memory.limit_in_bytes')).toBe(String(256 * 1024 * 1024));
    expect(scope.limitBytes).toBe(256 * 1024 * 1024);
  });

  it('does not blame a concurrent preview when this run could exhaust the parent alone', () => {
    // Parent stuck at 256 MiB, this scope capped at 6.4 GiB: one setup reaches
    // the parent's ceiling by itself, so the kernel charges the kill to the
    // parent and both child counters stay 0. Reporting 'shared' would tell the
    // user to wait for a preview that does not exist and retry something that
    // will fail again identically.
    const io = stuckParent();
    const dir = '/sys/fs/cgroup/memory/runhq/preview-setup-alone';
    const scope = createMemoryScope('preview-setup-alone', { io, memTotalBytes: 8 * GiB });
    io.files.set(`${dir}/memory.oom_control`, 'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n');

    expect(scope.memoryKill()).toBe('own');
  });
});

describe('cgroup v2 keeps a usable cap rather than failing open', () => {
  it('retains an existing tighter parent cap when memory.max cannot be rewritten', () => {
    const io = fakeIo(V2_ROOT, { failWrites: /runhq\/memory\.max$/ });
    io.mkdir('/sys/fs/cgroup/runhq');
    io.files.set('/sys/fs/cgroup/runhq/memory.max', String(256 * 1024 * 1024));

    const scope = createMemoryScope('preview-setup-v2-keep', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).not.toBeNull(); // still confined…
    expect(io.files.get('/sys/fs/cgroup/runhq/memory.max')).toBe(String(256 * 1024 * 1024));
    expect(scope.limitBytes).toBe(256 * 1024 * 1024); // …and honest about the cap
  });

  it('still fails open when there is no usable cap to keep', () => {
    const io = fakeIo(V2_ROOT, { failWrites: /runhq\/memory\.max$/ });
    io.mkdir('/sys/fs/cgroup/runhq');
    io.files.set('/sys/fs/cgroup/runhq/memory.max', 'max');

    expect(createMemoryScope('preview-setup-v2-nocap', { io, memTotalBytes: 8 * GiB }).joinPath).toBeNull();
  });

  it('matches membership on the unified `0::` line', () => {
    const io = fakeIo(V2_ROOT);
    const scope = createMemoryScope('preview-setup-v2-member', { io, memTotalBytes: 8 * GiB });
    io.files.set('/proc/42/cgroup', '0::/runhq/preview-setup-v2-member\n');
    expect(scope.hasMember(42)).toBe(true);

    io.files.set('/proc/43/cgroup', '0::/runhq/preview-setup-v2-member-other\n');
    expect(scope.hasMember(43)).toBe(false);
  });
});

describe('hasMember only trusts the memory controller', () => {
  it('ignores a matching path from an unrelated v1 controller', () => {
    // A process can sit in /runhq/<scope> for `cpu` while having escaped the
    // memory hierarchy — exactly the case the caller's warning exists to catch.
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-ctrl', { io, memTotalBytes: 8 * GiB });
    io.files.set('/proc/55/cgroup', '8:memory:/\n7:cpu:/runhq/preview-setup-ctrl/inner\n');

    expect(scope.hasMember(55)).toBe(false);
  });

  it('accepts the memory controller line', () => {
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-ctrl2', { io, memTotalBytes: 8 * GiB });
    io.files.set('/proc/56/cgroup', '7:cpu:/\n8:memory:/runhq/preview-setup-ctrl2\n');

    expect(scope.hasMember(56)).toBe(true);
  });
});

describe('the sweep will not reap a scope another process just created', () => {
  it('leaves a young empty scope alone', () => {
    // A scope created microseconds ago by another server process is empty
    // until its shell enrols — live, and removable if age is not considered.
    const now = 1_000_000_000_000;
    const io = fakeIo(V1_ROOT, { mkdirAtMs: now - 1_000 });
    io.mkdir('/sys/fs/cgroup/memory/runhq/preview-setup-just-born');

    createMemoryScope('preview-setup-mine', { io, memTotalBytes: 8 * GiB, now });

    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-just-born')).toBe(true);
  });

  it('reaps one that has been empty for a long time', () => {
    const now = 1_000_000_000_000;
    const io = fakeIo(V1_ROOT, { mkdirAtMs: now - 60 * 60_000 });
    io.mkdir('/sys/fs/cgroup/memory/runhq/preview-setup-long-dead');

    createMemoryScope('preview-setup-mine2', { io, memTotalBytes: 8 * GiB, now });

    expect(io.dirs.has('/sys/fs/cgroup/memory/runhq/preview-setup-long-dead')).toBe(false);
  });
});

describe('override sanity', () => {
  it('refuses an override so large it overflows into Infinity', () => {
    expect(computeSetupMemoryLimitBytes(8 * GiB, Number.MAX_VALUE)).toBeNull();
    expect(computeSetupMemoryLimitBytes(8 * GiB, Number.MAX_SAFE_INTEGER)).toBeNull();
  });
});

describe('parent-kill attribution is read fresh, on both hierarchies', () => {
  it('does not blame a concurrent preview on cgroup v2 either', () => {
    const io = fakeIo(V2_ROOT, { failWrites: /runhq\/memory\.max$/ });
    io.mkdir('/sys/fs/cgroup/runhq');
    io.files.set('/sys/fs/cgroup/runhq/memory.max', String(256 * 1024 * 1024));
    const scope = createMemoryScope('preview-setup-v2-alone', { io, memTotalBytes: 8 * GiB });
    const dir = '/sys/fs/cgroup/runhq/preview-setup-v2-alone';
    io.files.set(`${dir}/memory.max`, String(LIMIT_8GB)); // child looser than the parent
    io.files.set(`${dir}/memory.events`, 'low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\n');

    expect(scope.memoryKill()).toBe('own');
  });

  it('still reports a genuine concurrent exhaustion as shared on v2', () => {
    const io = fakeIo(V2_ROOT);
    const scope = createMemoryScope('preview-setup-v2-conc', { io, memTotalBytes: 8 * GiB });
    const dir = '/sys/fs/cgroup/runhq/preview-setup-v2-conc';
    io.files.set(`${dir}/memory.events`, 'low 0\nhigh 0\nmax 0\noom 1\noom_kill 1\n');

    expect(scope.memoryKill()).toBe('shared'); // caps equal → could not have done it alone
  });

  it('follows a parent cap that changes while the setup is running', () => {
    // Another process — or an operator — can rewrite the shared parent mid-run.
    // A snapshot taken at creation would blame the wrong party in either
    // direction, and quote a budget that is no longer in force.
    const io = fakeIo(V1_ROOT);
    const scope = createMemoryScope('preview-setup-moving', { io, memTotalBytes: 8 * GiB });
    const dir = '/sys/fs/cgroup/memory/runhq/preview-setup-moving';
    io.files.set(`${dir}/memory.oom_control`, 'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n');
    expect(scope.memoryKill()).toBe('shared'); // caps equal for now
    expect(scope.limitBytes).toBe(LIMIT_8GB);

    // the parent is lowered underneath us
    io.files.set('/sys/fs/cgroup/memory/runhq/memory.limit_in_bytes', String(256 * 1024 * 1024));

    expect(scope.memoryKill()).toBe('own'); // this run alone can now exhaust it
    expect(scope.limitBytes).toBe(256 * 1024 * 1024); // and the quoted budget follows
  });
});

describe('a retained cap must still be usable', () => {
  it('fails open rather than keeping an absurd externally-created cap (v1 raise path)', () => {
    const io = fakeIo(V1_ROOT, { failWrites: /runhq\/memory\.memsw/ });
    io.mkdir('/sys/fs/cgroup/memory/runhq');
    io.files.set('/sys/fs/cgroup/memory/runhq/memory.memsw.limit_in_bytes', '4096');
    io.files.set('/sys/fs/cgroup/memory/runhq/memory.limit_in_bytes', '4096');

    expect(createMemoryScope('preview-setup-absurd-v1', { io, memTotalBytes: 8 * GiB }).joinPath).toBeNull();
  });

  it('still keeps a small BUT USABLE cap on the v1 raise path', () => {
    const io = fakeIo(V1_ROOT, { failWrites: /runhq\/memory\.memsw/ });
    io.mkdir('/sys/fs/cgroup/memory/runhq');
    io.files.set('/sys/fs/cgroup/memory/runhq/memory.memsw.limit_in_bytes', String(64 * 1024 * 1024));
    io.files.set('/sys/fs/cgroup/memory/runhq/memory.limit_in_bytes', String(64 * 1024 * 1024));

    const scope = createMemoryScope('preview-setup-small-usable', { io, memTotalBytes: 8 * GiB });

    expect(scope.joinPath).not.toBeNull();
    expect(scope.limitBytes).toBe(64 * 1024 * 1024);
  });

  it('fails open rather than keeping an absurd externally-created cap', () => {
    const io = fakeIo(V2_ROOT, { failWrites: /runhq\/memory\.max$/ });
    io.mkdir('/sys/fs/cgroup/runhq');
    io.files.set('/sys/fs/cgroup/runhq/memory.max', '4096'); // 4 KiB: kills everything instantly

    expect(createMemoryScope('preview-setup-absurd', { io, memTotalBytes: 8 * GiB }).joinPath).toBeNull();
  });
});
