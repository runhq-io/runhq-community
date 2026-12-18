import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initDb, resetDb } from '../../db/index.js';
import type { DrizzleDb } from '../../db/index.js';
import { PreviewNotificationService, type PreviewNotificationInput } from './PreviewNotificationService.js';

function makeService(overrides: { send?: (i: PreviewNotificationInput) => Promise<void> } = {}) {
  const db: DrizzleDb = initDb({ path: ':memory:' });
  const sent: PreviewNotificationInput[] = [];
  const send = overrides.send ?? (async (i: PreviewNotificationInput) => { sent.push(i); });
  const svc = new PreviewNotificationService({
    db,
    send,
    projectName: (id) => (id === 'proj_1' ? 'My Project' : null),
    now: () => 42,
  });
  return { svc, sent };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => resetDb());
afterEach(() => resetDb());

describe('watch registry', () => {
  it('persists a watch, reports it, and removes it', () => {
    const { svc } = makeService();
    expect(svc.isWatching('user_a')).toBe(false);
    svc.watch('user_a', 'proj_1', 'job_9');
    expect(svc.isWatching('user_a')).toBe(true);
    svc.unwatch('user_a');
    expect(svc.isWatching('user_a')).toBe(false);
  });

  it('keeps ONE watch per user — a repeat re-points the context', async () => {
    const { svc, sent } = makeService();
    svc.watch('user_a', 'proj_1', 'job_1');
    svc.watch('user_a', 'proj_2', 'job_2');
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ userId: 'user_a', projectId: 'proj_2', jobId: 'job_2' });
  });

  it('previewStarted clears the starter’s own watch', () => {
    const { svc } = makeService();
    svc.watch('user_a', 'proj_1', null);
    svc.previewStarted('user_a');
    expect(svc.isWatching('user_a')).toBe(false);
  });
});

describe('slotFreed', () => {
  it('notifies every watcher once and deletes the watches', async () => {
    const { svc, sent } = makeService();
    svc.watch('user_a', 'proj_1', 'job_1');
    svc.watch('user_b', 'proj_1', null);
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'ticket-x', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();

    expect(sent.map((s) => s.userId).sort()).toEqual(['user_a', 'user_b']);
    for (const s of sent) {
      expect(s.eventType).toBe('preview_freed');
      expect(s.title).toContain('ticket-x');
      expect(s.projectName).toBe('My Project');
    }
    // fires once: a second freed event finds no watches left
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'ticket-y', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();
    expect(sent).toHaveLength(2);
  });

  it('skips the user whose own action freed the slot — and still clears their watch', async () => {
    const { svc, sent } = makeService();
    svc.watch('user_a', 'proj_1', null);
    svc.watch('user_b', 'proj_1', null);
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: 'user_a', endedStartedByUserId: null });
    await flush();
    expect(sent.map((s) => s.userId)).toEqual(['user_b']);
    expect(svc.isWatching('user_a')).toBe(false);
  });

  it('titles the boot-pending flush without a branch name', async () => {
    const { svc, sent } = makeService();
    svc.watch('user_a', 'proj_1', null);
    svc.fireBootPending();
    await flush();
    expect(sent[0].title).toBe('The preview slot is free');
  });

  it('skips the starter of the preview that just ended — their own preview is not news', async () => {
    const { svc, sent } = makeService();
    svc.watch('user_owner', 'proj_1', null);
    svc.watch('user_b', 'proj_1', null);
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'idle', actorUserId: null, endedStartedByUserId: 'user_owner' });
    await flush();
    expect(sent.map((s) => s.userId)).toEqual(['user_b']);
    // consumed without a ping — the slot IS free, they own the reason why
    expect(svc.isWatching('user_owner')).toBe(false);
  });

  it('consumes the watch SYNCHRONOUSLY at the transition — a slow send never leaves it observable', async () => {
    // The exact race a client refetch could hit: occupancy B starts while the
    // freed send is still awaiting the BE. The row must already be gone.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { svc } = makeService({ send: async () => { await gate; } });
    svc.watch('user_a', 'proj_1', null);
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    expect(svc.isWatching('user_a')).toBe(false); // before the send resolves
    release();
    await flush();
    expect(svc.isWatching('user_a')).toBe(false);
  });

  it('a send failure RESTORES the watch so the next freed transition retries it', async () => {
    const sent: PreviewNotificationInput[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let beDown = true;
    const { svc } = makeService({
      send: async (i) => {
        if (beDown && i.userId === 'user_a') throw new Error('BE down');
        sent.push(i);
      },
    });
    svc.watch('user_a', 'proj_1', null);
    svc.watch('user_b', 'proj_1', null);
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();
    // user_b delivered and consumed; user_a failed and SURVIVES
    expect(sent.map((s) => s.userId)).toEqual(['user_b']);
    expect(svc.isWatching('user_a')).toBe(true);
    expect(svc.isWatching('user_b')).toBe(false);
    expect(warn).toHaveBeenCalled();

    // BE back up: the next freed transition delivers the kept watch.
    beDown = false;
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'c', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();
    expect(sent.map((s) => s.userId)).toEqual(['user_b', 'user_a']);
    expect(svc.isWatching('user_a')).toBe(false);
    warn.mockRestore();
  });

  it('a watch re-registered while its send is in flight survives the old send’s consumption', async () => {
    const sent: PreviewNotificationInput[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let clock = 100;
    const db: DrizzleDb = initDb({ path: ':memory:' });
    const svc = new PreviewNotificationService({
      db,
      send: async (i) => { await gate; sent.push(i); },
      projectName: () => null,
      now: () => ++clock,
    });
    svc.watch('user_a', 'proj_1', 'job_old');
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    // While the send is awaiting the BE, the user parks a NEW watch about a
    // NEW occupancy. The old send completing must consume only its own
    // snapshot — not the fresh promise.
    svc.watch('user_a', 'proj_2', 'job_new');
    release();
    await flush();
    expect(sent).toHaveLength(1);
    expect(svc.isWatching('user_a')).toBe(true);
    // …and the surviving watch still carries the NEW context.
    svc.slotFreed({ projectId: 'proj_2', endedBranch: 'c', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();
    expect(sent[1]).toMatchObject({ userId: 'user_a', projectId: 'proj_2', jobId: 'job_new' });
  });

  it('two freed events while a send is in flight do not double-send one watch', async () => {
    const sent: PreviewNotificationInput[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { svc } = makeService({
      send: async (i) => { await gate; sent.push(i); },
    });
    svc.watch('user_a', 'proj_1', null);
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    // second event arrives while the first send is still awaiting the BE
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'c', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    release();
    await flush();
    // The first send consumed the watch; the replay of the second event finds
    // no row and sends nothing.
    expect(sent).toHaveLength(1);
    expect(svc.isWatching('user_a')).toBe(false);
  });

  it('a watch re-registered during another send’s flight fires immediately on ITS OWN event', async () => {
    // W1's send hangs on the BE; the user re-watches (W2); W2's own freed
    // transition arrives while W1 is still in flight. W2 is a live row and
    // must fire for that event right away — consumption is per-transition,
    // never blocked behind an unrelated in-flight send.
    const sent: PreviewNotificationInput[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const { svc } = makeService({
      send: async (i) => {
        calls++;
        if (calls === 1) await gate; // only W1's send hangs
        sent.push(i);
      },
    });
    svc.watch('user_a', 'proj_1', 'job_old');
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    svc.watch('user_a', 'proj_2', 'job_new'); // re-registration while W1's send is in flight
    svc.slotFreed({ projectId: 'proj_2', endedBranch: 'c', endedJobId: null, reason: 'idle', actorUserId: null, endedStartedByUserId: null });
    await flush();
    // W2 already delivered, with its own context and its own event's wording.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ userId: 'user_a', projectId: 'proj_2', jobId: 'job_new' });
    expect(sent[0].title).toContain('c went idle');

    release();
    await flush();
    expect(sent).toHaveLength(2); // W1's delayed delivery lands too
    expect(sent[1]).toMatchObject({ userId: 'user_a', projectId: 'proj_1', jobId: 'job_old' });
    expect(svc.isWatching('user_a')).toBe(false);
  });

  it('a failed send’s restore does NOT resurrect a watch the user cancelled meanwhile', async () => {
    // W1 consumed at E1, send hangs; the user then STARTS a preview (their
    // watch intent is dead — previewStarted funnels through unwatch, bumping
    // the epoch even though the row is already absent). The failed send's
    // restore must not bring W1 back to fire on some unrelated teardown.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { svc } = makeService({
      send: async () => { await gate; throw new Error('BE down'); },
    });
    svc.watch('user_a', 'proj_1', null);
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    svc.previewStarted('user_a'); // intent cancelled while the send hangs
    release();
    await flush();
    expect(svc.isWatching('user_a')).toBe(false);
    warn.mockRestore();
  });

  it('an old failed send cannot resurrect after a NEWER watch was consumed successfully', async () => {
    // E1 consumes W1 (send S1 hangs). User registers W2; E2 consumes W2 and
    // S2 succeeds. S1 then fails — its restore must be a no-op: resurrecting
    // W1 would attach a future event to a long-dead context.
    const sent: PreviewNotificationInput[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { svc } = makeService({
      send: async (i) => {
        calls++;
        if (calls === 1) { await gate; throw new Error('BE down'); }
        sent.push(i);
      },
    });
    svc.watch('user_a', 'proj_1', 'job_old');
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    svc.watch('user_a', 'proj_2', 'job_new');
    svc.slotFreed({ projectId: 'proj_2', endedBranch: 'c', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();
    expect(sent).toHaveLength(1); // W2 delivered
    release(); // S1 now fails
    await flush();
    expect(svc.isWatching('user_a')).toBe(false); // W1 stays dead
    warn.mockRestore();
  });

  it('a failed send’s restore yields to a watch the user re-registered meanwhile', async () => {
    // W1's send fails AFTER the user parked a new watch W2. The compensating
    // restore must not clobber W2 — the newer intent wins.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const sent: PreviewNotificationInput[] = [];
    const { svc } = makeService({
      send: async (i) => {
        calls++;
        if (calls === 1) { await gate; throw new Error('BE down'); }
        sent.push(i);
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    svc.watch('user_a', 'proj_1', 'job_old');
    svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    svc.watch('user_a', 'proj_2', 'job_new'); // newer promise, parked mid-flight
    release();
    await flush();
    // The restore was a no-op; the surviving watch is W2 and fires with W2's context.
    svc.slotFreed({ projectId: 'proj_2', endedBranch: 'c', endedJobId: null, reason: 'manual', actorUserId: null, endedStartedByUserId: null });
    await flush();
    expect(sent[0]).toMatchObject({ userId: 'user_a', projectId: 'proj_2', jobId: 'job_new' });
    warn.mockRestore();
  });

  it('words the ending honestly per stop reason', async () => {
    const cases: Array<[string, RegExp]> = [
      ['manual', /b was stopped/],
      ['idle', /b went idle/],
      ['ttl', /b reached its time limit/],
      ['pr_closed', /b's PR was merged or closed/],
      ['worktree_deleted', /b's worktree was removed/],
    ];
    for (const [reason, pattern] of cases) {
      const { svc, sent } = makeService();
      svc.watch('user_a', 'proj_1', null);
      svc.slotFreed({ projectId: 'proj_1', endedBranch: 'b', endedJobId: null, reason: reason as never, actorUserId: null, endedStartedByUserId: null });
      await flush();
      expect(sent[0].title).toMatch(pattern);
    }
  });
});

describe('previewWaiting', () => {
  it('tells the occupant who is waiting, with the queue size when > 1', async () => {
    const { svc, sent } = makeService();
    svc.previewWaiting({
      userId: 'user_occ', watcherUserId: 'user_t', watcherName: 'Grace', count: 2,
      occupancyKey: 'job_occ#1', projectId: 'proj_1', jobId: 'job_occ', branch: 'ticket-x',
    });
    await flush();
    expect(sent[0]).toMatchObject({ userId: 'user_occ', eventType: 'preview_waiting', jobId: 'job_occ' });
    expect(sent[0].title).toContain('Grace is waiting for your \u201cticket-x\u201d preview');
    expect(sent[0].title).toContain('(2 waiting)');
  });

  it('omits the queue size when the watcher is alone', async () => {
    const { svc, sent } = makeService();
    svc.previewWaiting({
      userId: 'user_occ', watcherUserId: 'user_t', watcherName: null, count: 1,
      occupancyKey: 'b#2', projectId: 'proj_1', jobId: null, branch: 'b',
    });
    await flush();
    expect(sent[0].title).toContain('A teammate is waiting');
    expect(sent[0].title).not.toContain('waiting)');
  });

  it('pings once per watcher per OCCUPANCY — bell toggling cannot spam', async () => {
    const { svc, sent } = makeService();
    const ev = {
      userId: 'user_occ', watcherUserId: 'user_t', watcherName: 'T', count: 1,
      occupancyKey: 'job_occ#100', projectId: 'proj_1', jobId: 'job_occ', branch: 'x',
    };
    svc.previewWaiting(ev);
    svc.previewWaiting(ev); // unwatch+rewatch on the SAME occupancy
    await flush();
    expect(sent).toHaveLength(1);
    // …but a NEW occupancy is genuinely new news.
    svc.previewWaiting({ ...ev, occupancyKey: 'job_occ#200' });
    await flush();
    expect(sent).toHaveLength(2);
    // …and a different watcher on the same occupancy pings too.
    svc.previewWaiting({ ...ev, watcherUserId: 'user_u', occupancyKey: 'job_occ#200' });
    await flush();
    expect(sent).toHaveLength(3);
  });

  it('watch() reports created vs re-pointed, and watchCount counts users', () => {
    const { svc } = makeService();
    expect(svc.watch('u1', 'p', null)).toEqual({ created: true });
    expect(svc.watch('u1', 'p2', 'j')).toEqual({ created: false });
    expect(svc.watch('u2', 'p', null)).toEqual({ created: true });
    expect(svc.watchCount()).toBe(2);
  });
});

describe('previewTaken', () => {
  it('notifies the displaced starter with both branches and the taker’s name', async () => {
    const { svc, sent } = makeService();
    svc.previewTaken({
      userId: 'user_victim', projectId: 'proj_1', jobId: 'job_1',
      branch: 'ticket-old', byBranch: 'ticket-new', byJobId: null, byUserName: 'Ada', byUserId: 'user_taker',
    });
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ userId: 'user_victim', eventType: 'preview_taken', jobId: 'job_1' });
    expect(sent[0].title).toContain('Ada');
    expect(sent[0].title).toContain('ticket-old');
    expect(sent[0].title).toContain('ticket-new');
  });

  it('self-displacement is not news', async () => {
    const { svc, sent } = makeService();
    svc.previewTaken({
      userId: 'user_a', projectId: 'proj_1', jobId: null,
      branch: 'b1', byBranch: 'b2', byJobId: null, byUserName: null, byUserId: 'user_a',
    });
    await flush();
    expect(sent).toHaveLength(0);
  });

  it('an anonymous taker still triggers the notice, worded generically', async () => {
    const { svc, sent } = makeService();
    svc.previewTaken({
      userId: 'user_victim', projectId: 'proj_9', jobId: null,
      branch: 'b1', byBranch: 'b2', byJobId: null, byUserName: null, byUserId: null,
    });
    await flush();
    expect(sent[0].title).toContain('A teammate');
    // unresolvable project name falls back to the id
    expect(sent[0].projectName).toBe('proj_9');
  });
});
