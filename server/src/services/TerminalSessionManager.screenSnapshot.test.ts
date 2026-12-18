/**
 * getScreenSnapshot: what a (re)connecting client is sent instead of the raw
 * output history, and the ordering contract that makes it spliceable with the
 * live output stream.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { createRequire } from 'node:module';
import type { Terminal as HeadlessTerminal } from '@xterm/headless';
import { TerminalSessionManager } from './TerminalSessionManager.js';

const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as { Terminal: typeof HeadlessTerminal };

type DataHandler = (data: string) => void;

function fakePty(pid: number, sink: { onData: DataHandler | null }): IPty {
  return {
    onData: (h: DataHandler) => { sink.onData = h; return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write() {}, kill() {}, pause() {}, resume() {}, resize() {},
    pid, cols: 80, rows: 24, process: 'sh', handleFlowControl: false,
  } as unknown as IPty;
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('TerminalSessionManager.getScreenSnapshot', () => {
  const managers: TerminalSessionManager[] = [];
  afterEach(() => { for (const m of managers.splice(0)) m.closeAll(); });

  function makeSession() {
    const sink: { onData: DataHandler | null } = { onData: null };
    let pid = 100;
    const manager = new TerminalSessionManager({ defaultCwd: process.cwd(), ptySpawn: vi.fn(() => fakePty(pid++, sink)) });
    managers.push(manager);
    const id = manager.createSession('agent-1');
    const outputs: string[] = [];
    manager.on('output', (sid: string, data: string) => { if (sid === id) outputs.push(data); });
    const emit = (data: string) => sink.onData!(data);
    return { manager, id, emit, outputs };
  }

  it('returns null for an unknown session', async () => {
    const { manager } = makeSession();
    expect(await manager.getScreenSnapshot('terminal-nope')).toBeNull();
  });

  it('describes the screen, not the byte history', async () => {
    const { manager, id, emit } = makeSession();
    for (let i = 0; i < 300; i++) emit(`\x1b[H\x1b[2Kframe ${i}`);
    await tick(30);
    const raw = manager.getOutputBuffer(id)!;
    const snap = (await manager.getScreenSnapshot(id))!;
    expect(raw.length).toBeGreaterThan(3000);
    expect(snap.data.length).toBeLessThan(300);
    expect(snap.data).toContain('frame 299');
    expect(snap.cols).toBe(manager.getSession(id)!.cols);
    expect(snap.rows).toBe(manager.getSession(id)!.rows);
  });

  it('models a live session from its first byte, so the first look is never a cold build', async () => {
    const { manager, id, emit } = makeSession();
    expect(manager.getSession(id)!.screen).not.toBeNull();
    emit('before the first look\r\n');
    await tick(30);
    const first = (await manager.getScreenSnapshot(id))!;
    expect(first.data).toContain('before the first look');
    // Fed live from now on.
    emit('after the first look');
    await tick(30);
    const second = (await manager.getScreenSnapshot(id))!;
    expect(second.data).toContain('before the first look');
    expect(second.data).toContain('after the first look');
  });

  it("is a live TUI's last alt-screen frame, over the normal-screen history", async () => {
    const { manager, id, emit } = makeSession();
    emit('pre-alt content\r\n\x1b[?1049h');
    emit('\x1b[Hfirst frame\x1b[H\x1b[2Ksecond frame\x1b[H\x1b[2Kthird frame final');
    await tick(30);

    const snap = (await manager.getScreenSnapshot(id))!;
    expect(snap.data).toContain('\x1b[?1049h');
    expect(snap.data).toContain('third frame final');
    expect(snap.data).not.toContain('second frame');
    expect(snap.data).not.toContain('first frame');
    expect(snap.data).toContain('pre-alt content');
  });

  it('flushes pending output before the snapshot and holds later output until it is delivered', async () => {
    const { manager, id, emit, outputs } = makeSession();
    const frames = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => `\x1b[H\x1b[2K${tag} frame ${i} ${'x'.repeat(60)}`).join('');
    emit(frames(2000, 'old'));
    await tick(80); // broadcast and parsed
    outputs.length = 0;
    // A large batch still pending when the snapshot is requested: it is
    // flushed (broadcast + queued into the model) first, and parsing it takes
    // longer than one output batch interval — the window in which a later
    // batch used to be broadcast before the snapshot that should precede it.
    emit(frames(20000, 'new') + 'A');
    let outputsWhenDelivered: string[] | null = null;
    let deliveredData = '';
    const pending = manager.getScreenSnapshot(id, (snap) => {
      outputsWhenDelivered = [...outputs];
      deliveredData = snap.data;
    });
    // Arrives while the snapshot is being taken.
    emit('B');
    const snap = await pending;
    expect(outputsWhenDelivered).toHaveLength(1);
    expect(outputsWhenDelivered![0].endsWith('A')).toBe(true);
    expect(deliveredData).toContain('new frame 19999');
    expect(deliveredData).toContain('A');
    expect(deliveredData).not.toContain('B');
    expect(snap!.data).toBe(deliveredData);
    // B goes out strictly after delivery, and only once.
    await tick(30);
    expect(outputs).toHaveLength(2);
    expect(outputs[1]).toBe('B');
    // ...and the model has it for the next snapshot.
    const next = (await manager.getScreenSnapshot(id))!;
    expect(next.data).toContain('AB');
  });

  it('never broadcasts a byte twice or drops one across repeated snapshots under streaming', async () => {
    const { manager, id, emit, outputs } = makeSession();
    const sent: string[] = [];
    const snaps: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      const chunk = `c${i};`;
      sent.push(chunk);
      emit(chunk);
      if (i % 7 === 0) snaps.push(manager.getScreenSnapshot(id));
      if (i % 5 === 0) await tick(5);
    }
    await Promise.all(snaps);
    await tick(40);
    expect(outputs.join('')).toBe(sent.join(''));
    const final = (await manager.getScreenSnapshot(id))!;
    expect(final.data).toContain('c39;');
  });

  it('keeps the model at the PTY size across resizes', async () => {
    const { manager, id, emit } = makeSession();
    emit('0123456789abcdef');
    await tick(30);
    const before = (await manager.getScreenSnapshot(id))!;
    manager.resize(id, 10, 4);
    const after = (await manager.getScreenSnapshot(id))!;
    expect(before.cols).toBe(120); // the manager's default session size
    expect(after.cols).toBe(10);
    expect(after.rows).toBe(4);
    expect(after.data).toContain('0123456789');
  });

  /** Output and size changes as one stream, the way a viewer receives them. */
  function streamOf(manager: TerminalSessionManager, id: string) {
    const stream: string[] = [];
    manager.on('output', (sid: string, data: string) => { if (sid === id) stream.push(`output:${data}`); });
    manager.on('resized', (sid: string, cols: number, rows: number) => { if (sid === id) stream.push(`resized:${cols}x${rows}`); });
    return stream;
  }

  it('announces a resize as a point in the output stream: after the bytes drawn at the old size', async () => {
    const { manager, id, emit } = makeSession();
    const stream = streamOf(manager, id);
    emit('drawn at 120'); // still in the output batch
    expect(manager.resize(id, 10, 4)).toBe(true);
    emit('drawn at 10');
    await tick(30);
    expect(stream).toEqual(['output:drawn at 120', 'resized:10x4', 'output:drawn at 10']);
  });

  it('announces nothing when the size does not change', async () => {
    const { manager, id } = makeSession();
    const stream = streamOf(manager, id);
    const { cols, rows } = manager.getSession(id)!;
    expect(manager.resize(id, cols, rows)).toBe(true);
    expect(stream).toEqual([]);
  });

  it('applies a resize asked for during a snapshot after it, and after the output it held', async () => {
    const { manager, id, emit } = makeSession();
    // Enough queued screen that taking the snapshot spans several turns.
    emit(Array.from({ length: 20000 }, (_, i) => `\x1b[H\x1b[2Kframe ${i} ${'x'.repeat(60)}`).join(''));
    await tick(30);
    const stream = streamOf(manager, id);
    let deliveredCols = 0;
    const pending = manager.getScreenSnapshot(id, (snap) => { deliveredCols = snap.cols; });
    emit('B'); // held until the snapshot is delivered
    expect(manager.resize(id, 10, 4)).toBe(true); // another viewer resizes meanwhile
    const snap = (await pending)!;
    expect(deliveredCols).toBe(120);
    expect(snap.cols).toBe(120);
    expect(stream).toEqual(['output:B', 'resized:10x4']);
    expect(manager.getSession(id)!.cols).toBe(10);
  });

  it('builds the model on first look for a session restored from persisted scrollback', async () => {
    const { manager } = makeSession();
    const id = manager.createSession('agent-1', { initialScrollback: 'restored history\r\n' });
    expect(manager.getSession(id)!.screen).toBeNull();
    const snap = (await manager.getScreenSnapshot(id))!;
    expect(snap.data).toContain('restored history');
    expect(manager.getSession(id)!.screen).not.toBeNull();
  });

  it("does not carry a dead process's terminal modes into the restored session's new shell", async () => {
    // The history of a terminal whose full-screen TUI was killed with the
    // server (an OOM kill, a deploy): it entered the alternate screen and
    // turned on mouse tracking, application cursor keys and bracketed paste,
    // and never got to turn any of them off.
    const sink: { onData: DataHandler | null } = { onData: null };
    const manager = new TerminalSessionManager({ defaultCwd: process.cwd(), ptySpawn: vi.fn(() => fakePty(200, sink)) });
    managers.push(manager);
    const id = manager.createSession('agent-1', {
      initialScrollback: 'earlier work\r\n\x1b[?1049h\x1b[?1h\x1b[?2004h\x1b[?1003h\x1b[?1006h\x1b[H\x1b[2Ka full-screen frame',
    });
    // The restored session's PTY is a NEW shell, in a terminal of its own.
    sink.onData!('$ ');
    await tick(30);

    const viewer = new Terminal({ cols: 120, rows: 30, scrollback: 1000, allowProposedApi: true });
    const snap = (await manager.getScreenSnapshot(id))!;
    await new Promise<void>((resolve) => viewer.write(snap.data, resolve));

    // On the alternate screen with no mouse tracking, xterm turns every wheel
    // turn into ↑/↓ keys (and there is nothing to scroll back through).
    expect(viewer.buffer.active.type).toBe('normal');
    expect(viewer.modes.mouseTrackingMode).toBe('none');
    expect(viewer.modes.applicationCursorKeysMode).toBe(false);
    expect(viewer.modes.bracketedPasteMode).toBe(false);
    const text = Array.from({ length: viewer.buffer.active.length }, (_, i) => viewer.buffer.active.getLine(i)?.translateToString(true) ?? '').join('\n');
    expect(text).toContain('earlier work');
    expect(text).toContain('$ ');
    viewer.dispose();
  });

  it('memoises the visible screen until new output arrives', async () => {
    const { manager, id, emit } = makeSession();
    emit('first line\r\n');
    await tick(30);
    const compute = vi.spyOn(manager as any, 'computeVisibleScreen');
    expect(manager.getVisibleScreen(id)).toContain('first line');
    expect(manager.getVisibleScreen(id)).toContain('first line');
    expect(compute).toHaveBeenCalledTimes(1); // second read served from memo
    emit('second line\r\n');
    await tick(30);
    expect(manager.getVisibleScreen(id)).toContain('second line');
    expect(compute).toHaveBeenCalledTimes(2); // recomputed once the bytes changed
  });

  it('groups sessions by job in one pass', () => {
    const { manager, id } = makeSession();
    const other = manager.createSession('agent-2', { jobId: 'job-x' });
    const none = manager.createSession('agent-3');
    const byJob = manager.getSessionsGroupedByJob();
    expect(byJob.get('job-x')?.map((s) => s.id)).toEqual([other]);
    expect([...byJob.values()].flat().map((s) => s.id)).not.toContain(none);
    expect([...byJob.values()].flat().map((s) => s.id)).not.toContain(id); // created without a job
  });

  it('asks for a job\'s expected claude session once, and again only while the job is unknown', () => {
    const lookups: string[] = [];
    let jobs: Record<string, string | null | undefined> = {};
    const sink: { onData: DataHandler | null } = { onData: null };
    const manager = new TerminalSessionManager({
      defaultCwd: process.cwd(),
      ptySpawn: vi.fn(() => fakePty(7, sink)),
      expectedClaudeSessionId: (jobId) => { lookups.push(jobId); return jobs[jobId]; },
    });
    managers.push(manager);
    const withTask = manager.createSession('agent-1', { jobId: 'job-task' });
    const noTask = manager.createSession('agent-1', { jobId: 'job-none' });
    const notYet = manager.createSession('agent-1', { jobId: 'job-later' });
    jobs = { 'job-task': 'sess-abc', 'job-none': null, 'job-later': undefined };

    for (let probe = 0; probe < 3; probe++) {
      expect(manager.expectedClaudeSessionIdFor(withTask)).toBe('sess-abc');
      expect(manager.expectedClaudeSessionIdFor(noTask)).toBeNull();
      expect(manager.expectedClaudeSessionIdFor(notYet)).toBeNull();
    }
    // Known answers (a task, or explicitly none) were read once; the unknown job every time.
    expect(lookups.filter((j) => j === 'job-task')).toHaveLength(1);
    expect(lookups.filter((j) => j === 'job-none')).toHaveLength(1);
    expect(lookups.filter((j) => j === 'job-later')).toHaveLength(3);
    // Once the job exists, it is read once more and then memoised.
    jobs['job-later'] = 'sess-late';
    expect(manager.expectedClaudeSessionIdFor(notYet)).toBe('sess-late');
    expect(manager.expectedClaudeSessionIdFor(notYet)).toBe('sess-late');
    expect(lookups.filter((j) => j === 'job-later')).toHaveLength(4);
  });

  it('disposes the model with the session', async () => {
    const { manager, id, emit } = makeSession();
    emit('x');
    await tick(30);
    await manager.getScreenSnapshot(id);
    manager.close(id);
    expect(await manager.getScreenSnapshot(id)).toBeNull();
  });
});
