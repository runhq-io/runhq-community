/**
 * End-to-end slot mechanics against a REAL PreviewManager and REAL sockets.
 *
 * The unit tests stub port allocation, so they prove the state machine but not
 * that the pinned block is actually reservable, actually held while occupied,
 * and actually released on teardown. This drives the full lifecycle —
 * main → takeover → restore → stopMain — with real bind probes, and asserts on
 * observable OS-level state (is the port bindable by someone else?) rather than
 * on mock call records.
 *
 * Terminal sessions are still faked: spawning real dev servers would make this
 * a test of `npm`, not of the slot.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PreviewSlotService, type PreviewSlotServiceDeps } from './PreviewSlotService.js';
import { PreviewManager } from '../PreviewManager.js';

/** A real listener, so the allocator's bind-probe sees a genuinely taken port. */
async function occupy(port: number): Promise<() => Promise<void>> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return () => new Promise<void>((r) => server.close(() => r()));
}

function isBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '0.0.0.0');
  });
}

/**
 * Offsets, from the block base, of every pinned block these tests reserve for
 * real. Each test gets its own 2-port block, so the whole set has to be free
 * before any of them starts.
 */
const BLOCK_OFFSETS = [0, 20, 40, 60, 80];
const BLOCK_SIZE = 2;

/**
 * The bottom of the band the OS hands out on its own — to every `listen(0)` and
 * every outbound connection. Read from the kernel rather than hardcoded: it is
 * tunable per box and differs per platform (Linux defaults to 32768-60999,
 * BSD/macOS to 49152-65535), so no single literal is correct everywhere.
 */
function ephemeralPortFloor(): number {
  try {
    const [low, high] = fs
      .readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8')
      .trim()
      .split(/\s+/)
      .map(Number);
    if (Number.isInteger(low) && Number.isInteger(high) && low > 1024 && high >= low) {
      return low;
    }
  } catch {
    // Not Linux, or procfs unavailable — fall through.
  }
  // The bottom of the IANA dynamic range, at or below every BSD/macOS default.
  return 49152;
}

/**
 * Cross-process claim on a candidate base, held for this file's whole lifetime.
 *
 * Bind-probing cannot provide exclusion on its own. The block is only really
 * bound while a test is mid-flight — `findFreeBase` runs in `beforeAll`, before
 * a single port is taken, and between tests the block is free again. So a
 * second copy of THIS FILE probes the same base as free and takes it, and
 * whichever process binds second sees the other's listener and reports
 * `failed`. That is not hypothetical: the dev box runs the deploy-preflight
 * snapshot and agent worktrees side by side, and the downward scan below is
 * deterministic, so two concurrent runs pick the *same* base every time.
 *
 * An exclusive-create lockfile covers exactly the gaps the probe cannot see. It
 * is advisory and only binds cooperating processes, which is precisely the
 * remaining vector — a non-cooperating foreign process is still caught by the
 * probe.
 */
const LOCK_PREFIX = path.join(os.tmpdir(), 'runhq-preview-slot-e2e-base-');

/** Locks this process holds, released in `afterAll` and on exit. */
const heldLocks = new Set<string>();

function releaseHeldLocks(): void {
  for (const lock of heldLocks) {
    try { fs.rmSync(lock, { force: true }); } catch { /* best effort */ }
  }
  heldLocks.clear();
}
// A crash between claim and `afterAll` would otherwise strand the base forever.
process.once('exit', releaseHeldLocks);

function releaseBase(base: number): void {
  const lock = `${LOCK_PREFIX}${base}.lock`;
  if (!heldLocks.delete(lock)) return;
  try { fs.rmSync(lock, { force: true }); } catch { /* best effort */ }
}

function processAlive(pid: number): boolean {
  try {
    // Signal 0 performs the permission/existence check without delivering.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to another user — still alive.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Claim `base` exclusively, or report that somebody else holds it.
 *
 * Written via a temp file plus `link()` rather than `writeFileSync(…, 'wx')`:
 * both are atomic on the *create*, but `wx` publishes the name before the pid
 * is written, so a racing claimant can read the file back empty and mistake a
 * live lock for a stale one. `link()` only makes the name visible once the
 * content is complete.
 */
function claimBase(base: number): boolean {
  const lock = `${LOCK_PREFIX}${base}.lock`;
  const tmp = `${lock}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, String(process.pid));
    try {
      fs.linkSync(tmp, lock);
      heldLocks.add(lock);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }

  // Held. If the owner died without cleaning up, reclaim it — once. A pid that
  // has been recycled reads as alive, which only costs us this candidate.
  let owner: number;
  try {
    owner = Number(fs.readFileSync(lock, 'utf8').trim());
  } catch {
    // Released between our EEXIST and this read. Skipping is cheaper, and
    // safer, than racing to re-take it.
    return false;
  }
  if (!Number.isInteger(owner) || owner <= 0 || processAlive(owner)) return false;
  try { fs.rmSync(lock, { force: true }); } catch { return false; }
  try {
    fs.writeFileSync(tmp, String(process.pid));
    fs.linkSync(tmp, lock);
    heldLocks.add(lock);
    return true;
  } catch {
    // Another process won the reclaim race; leave the base to them.
    return false;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
}

/**
 * Pick a base for the pinned blocks that nothing else can take from us.
 *
 * These tests reserve REAL ports and assert the slot binds them, so the ports
 * have to be ones the OS will never hand to somebody else. Anything inside the
 * ephemeral range fails that: vitest runs test files across parallel workers and
 * dozens of them call `listen(0)`, every one drawing from that range. A sibling
 * file landing on our block is indistinguishable, to the allocator, from a
 * foreign process squatting the pinned port — so the slot does the correct thing
 * and reports `failed`, and this file blows up somewhere confusing.
 *
 * That is how `BASE = 34100` — inside Linux's 32768-60999, behind a comment
 * claiming otherwise — used to flake. Hardcoding 61100 instead only moves the
 * problem: that is inside the BSD/macOS ephemeral range. BELOW the floor is the
 * one region that is safe on every platform, so scan downward from there for a
 * span that is genuinely bindable right now, which also steps over any real
 * service already on the box.
 *
 * Bindable is necessary but not sufficient — a concurrent copy of this file is
 * invisible to a probe between its tests, so each candidate is also claimed
 * under a cross-process lock. See {@link claimBase}.
 *
 * (Production is unaffected either way: its handoff grace is 10s, which absorbs
 * a transient collision. Only this file shortens it, via `pinnedHandoffMs`.)
 */
async function findFreeBase(): Promise<number> {
  const span = Math.max(...BLOCK_OFFSETS) + BLOCK_SIZE;
  const floor = ephemeralPortFloor();
  // Below this we are into registered-service territory — the 3100-3199
  // PreviewManager scan range and the usual dev-server clutter.
  const LOWEST = 10_000;

  for (let base = floor - span; base >= LOWEST; base -= span) {
    // Claim BEFORE probing: the lock is what makes the choice exclusive, and
    // probing first would leave a window for a peer to claim what we measured.
    if (!claimBase(base)) continue;
    const ports = BLOCK_OFFSETS.flatMap((o) =>
      Array.from({ length: BLOCK_SIZE }, (_, i) => base + o + i));
    let free = true;
    for (const p of ports) {
      if (!(await isBindable(p))) { free = false; break; }
    }
    if (free) return base;
    // Bound by something that does not take our lock — a real service on the
    // box. Give the base back so a later run can use it once that clears.
    releaseBase(base);
  }
  throw new Error(
    `no free, unclaimed ${span}-port span below the ephemeral floor (${floor}) for the pinned-block tests`,
  );
}

/** Resolved once in `beforeAll`, before any test reads it. */
let BASE = 0;

const JOB = {
  id: 'job_1', projectId: 'proj_1', channelId: 'chan_job',
  gitBranch: 'ticket-e2e', gitWorktreePath: '/tmp',
};

function makeDeps(basePort: number, overrides: Partial<PreviewSlotServiceDeps> = {}) {
  const project: any = {
    id: 'proj_1',
    projectPath: null,
    startingFolder: '/tmp',
    previewMode: 'slot',
    previewBasePort: basePort,
    previewMainDisabled: false,
    tabs: [
      { id: 'tab_fe', type: 'terminal', name: 'Frontend', command: 'echo fe' },
      { id: 'tab_be', type: 'terminal', name: 'Backend', command: 'echo be' },
    ],
  };
  const sessions = { created: [] as any[], closed: [] as string[] };
  let n = 1;
  const previewManager = new PreviewManager({ portMin: 3100, portMax: 3199, baseUrl: 'http://localhost' });

  const deps: any = {
    serverId: 'srv_1',
    jobService: {
      getByGitBranch: (_s: string, b: string) => (b === JOB.gitBranch ? { ...JOB } : null),
      setPreview: vi.fn(),
    },
    projectService: {
      get: () => ({ ...project }),
      update: vi.fn((_id: string, patch: any) => Object.assign(project, patch)),
      list: () => [project],
    },
    channelService: { list: () => [] },
    previewManager,
    terminalManager: {
      createSession: (agentId: string, opts: any) => {
        const id = `term-${n++}`;
        sessions.created.push({ id, agentId, ...opts });
        return id;
      },
      write: () => {},
      close: (id: string) => { sessions.closed.push(id); },
    },
    eventBus: { emit: () => {} },
    worktreeExists: () => true,
    // Probe succeeds immediately — we are testing the slot, not a dev server.
    probe: async () => true,
    sleep: async () => {},
    // Real handoff grace is 10s; the conflict cases here are genuine foreign
    // processes that will never free the port, so wait briefly and fail.
    pinnedHandoffMs: 100,
    ...overrides,
  };
  return Object.assign(deps, { sessions, previewManager, project });
}

/**
 * Wait for the fire-and-forget pipeline to reach an observable state.
 *
 * Sleeping a fixed span here races the pipeline rather than synchronising with
 * it: a start that is merely SLOW — a pinned handoff burning its grace, a
 * loaded box — then reads as a start that produced the WRONG result. Poll the
 * state the assertion is about and let the timeout be the only clock.
 */
async function until(what: string, cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (cond()) return;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Predicate: the slot holds `kind` in `status`. */
function holds(
  svc: PreviewSlotService,
  kind: 'main' | 'worktree',
  status: 'ready' | 'failed' = 'ready',
): () => boolean {
  return () => {
    const s = svc.getState('proj_1');
    return !!s && s.occupantKind === kind && s.status === status;
  };
}

/**
 * Observe a window in which nothing must happen. Unlike waiting for a state to
 * arrive, asserting that one never does requires real elapsed time.
 */
function quiet(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('slot lifecycle end-to-end (real PreviewManager, real bind probes)', () => {
  beforeAll(async () => { BASE = await findFreeBase(); });
  // Hold the claim for every test in the file — the block is only actually
  // bound mid-test, so releasing any earlier reopens the race it closes.
  afterAll(() => { releaseHeldLocks(); });

  it('main → worktree takeover → restore, all on the SAME pinned block', async () => {
    const deps = makeDeps(BASE);
    const svc = new PreviewSlotService(deps);

    // 1. Resting state: main occupies the pinned base.
    await svc.startMain('proj_1');
    await until('main ready', holds(svc, 'main'));
    expect(svc.getState('proj_1')).toMatchObject({ occupantKind: 'main', status: 'ready', port: BASE });
    expect(svc.previewForPort(BASE)).toMatchObject({ kind: 'main', projectId: 'proj_1' });

    // 2. Takeover by a worktree — the URL-bearing port does NOT move.
    await svc.start('proj_1', JOB.gitBranch);
    await until('worktree ready', holds(svc, 'worktree'));
    const during = svc.getState('proj_1')!;
    expect(during).toMatchObject({ occupantKind: 'worktree', status: 'ready', port: BASE });
    expect(svc.previewForPort(BASE)).toMatchObject({ kind: 'worktree', branch: JOB.gitBranch });

    // 3. Worktree leaves → main is back, still on the same port.
    svc.stop('proj_1', 'idle');
    await until('main restored', holds(svc, 'main'));
    expect(svc.getState('proj_1')).toMatchObject({ occupantKind: 'main', status: 'ready', port: BASE });

    // 4. Explicit stopMain empties the slot and frees the block for real.
    // Teardown is synchronous, so the release is observable immediately.
    svc.stopMain('proj_1');
    expect(svc.getState('proj_1')).toBeNull();
    expect(await isBindable(BASE)).toBe(true);
    expect(await isBindable(BASE + 1)).toBe(true);
  });

  it('a foreign process on the pinned port fails the preview loudly instead of moving it', async () => {
    const release = await occupy(BASE + 20);
    try {
      const deps = makeDeps(BASE + 20);
      const svc = new PreviewSlotService(deps);
      await svc.startMain('proj_1');
      await until('main to fail on the occupied port', holds(svc, 'main', 'failed'));

      const state = svc.getState('proj_1')!;
      expect(state.status).toBe('failed');
      // The message must name the port so the user can find what holds it.
      expect(state.error).toContain(String(BASE + 20));
      // And it must NOT have silently landed somewhere else.
      expect(state.port).toBeNull();
    } finally {
      await release();
    }
  });

  it('the pinned block is genuinely held while occupied and released on teardown', async () => {
    const deps = makeDeps(BASE + 40);
    const svc = new PreviewSlotService(deps);

    await svc.startMain('proj_1');
    await until('main ready', holds(svc, 'main'));

    // A second slot service sharing the same PreviewManager cannot take it.
    await expect(
      deps.previewManager.reservePortBlock('someone-else', BASE + 40, 2),
    ).rejects.toThrow(/already reserved/);

    svc.stopMain('proj_1');

    // Released — the same block is now reservable.
    await expect(
      deps.previewManager.reservePortBlock('someone-else', BASE + 40, 2),
    ).resolves.toBe(BASE + 40);
  });

  it('a restored main never inherits the worktree occupant’s terminal sessions', async () => {
    const deps = makeDeps(BASE + 60);
    const svc = new PreviewSlotService(deps);

    await svc.startMain('proj_1');
    await until('main ready', holds(svc, 'main'));
    const mainSessions = deps.sessions.created.map((s: any) => s.id);

    await svc.start('proj_1', JOB.gitBranch);
    await until('worktree ready', holds(svc, 'worktree'));
    const wtSessions = deps.sessions.created.map((s: any) => s.id).filter((id: string) => !mainSessions.includes(id));
    expect(wtSessions.length).toBe(2);
    for (const id of mainSessions) expect(deps.sessions.closed).toContain(id);

    svc.stop('proj_1', 'pr_closed');
    await until('main restored', holds(svc, 'main'));

    // The worktree's sessions are closed, and the restored main got fresh ones.
    for (const id of wtSessions) expect(deps.sessions.closed).toContain(id);
    const restored = svc.getState('proj_1')!;
    expect(restored.occupantKind).toBe('main');
    for (const id of restored.terminalSessionIds) {
      expect(wtSessions).not.toContain(id);
      expect(mainSessions).not.toContain(id);
    }
  });

  it('a main occupant that always fails does not spin restoring itself', async () => {
    // Guard against a live-lock: fail() restores main, and main can itself fail.
    const release = await occupy(BASE + 80);
    try {
      const deps = makeDeps(BASE + 80);
      const svc = new PreviewSlotService(deps);
      const startMainSpy = vi.spyOn(svc, 'startMain');

      await svc.startMain('proj_1');
      await until('main to fail on the occupied port', holds(svc, 'main', 'failed'));
      // A restore loop would keep calling startMain after the failure settles,
      // so give it a window in which to misbehave before counting.
      await quiet(250);

      // One explicit call; a restore loop would show many.
      expect(startMainSpy.mock.calls.length).toBeLessThanOrEqual(2);
      expect(svc.getState('proj_1')?.status).toBe('failed');
    } finally {
      await release();
    }
  });
});
