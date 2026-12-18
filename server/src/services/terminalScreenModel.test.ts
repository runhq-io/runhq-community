import { describe, it, expect, afterEach } from 'vitest';
import { TerminalScreenModel } from './terminalScreenModel.js';

/**
 * Round-trip a snapshot through a second, empty model: the property a
 * connecting client depends on is that writing the snapshot into a fresh xterm
 * of the same size reproduces the screen.
 */
async function screenOf(data: string, cols: number, rows: number): Promise<string[]> {
  const probe = new TerminalScreenModel({ cols, rows, scrollback: 0 });
  try {
    probe.write(data);
    const snap = await probe.snapshot();
    // Serialize is deterministic for the same buffer, so comparing snapshots of
    // two models compares their screens.
    return snap.data.split('\r\n');
  } finally {
    probe.dispose();
  }
}

describe('TerminalScreenModel', () => {
  const models: TerminalScreenModel[] = [];
  const make = (opts: ConstructorParameters<typeof TerminalScreenModel>[0]) => {
    const m = new TerminalScreenModel(opts);
    models.push(m);
    return m;
  };
  afterEach(() => {
    for (const m of models.splice(0)) m.dispose();
  });

  it('snapshots the screen, not the byte history', async () => {
    const model = make({ cols: 20, rows: 3 });
    // A TUI-style redraw: the same line rewritten 200 times in place.
    for (let i = 0; i < 200; i++) model.write(`\x1b[H\x1b[2Kframe ${i}`);
    const snap = await model.snapshot();
    expect(snap.data).toContain('frame 199');
    expect(snap.data).not.toContain('frame 198');
    // ~5.4 KB of input became a screen-sized snapshot.
    expect(snap.data.length).toBeLessThan(200);
    expect(snap.cols).toBe(20);
    expect(snap.rows).toBe(3);
  });

  it('includes every write issued before snapshot() — even a large queued burst', async () => {
    const model = make({ cols: 80, rows: 24, scrollback: 50 });
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    // One large write: xterm parses it in chunks across several turns.
    model.write(lines.join('\r\n') + '\r\n');
    model.write('LAST');
    const snap = await model.snapshot();
    expect(snap.data).toContain('LAST');
    expect(snap.data).toContain('line 1999');
  });

  it('excludes writes issued after snapshot() was called', async () => {
    const model = make({ cols: 20, rows: 3 });
    model.write('before');
    const pending = model.snapshot();
    model.write(' after');
    const snap = await pending;
    expect(snap.data).toContain('before');
    expect(snap.data).not.toContain('after');
  });

  it('bounds the scrollback', async () => {
    const model = make({ cols: 20, rows: 2, scrollback: 3 });
    model.write(Array.from({ length: 50 }, (_, i) => `l${i}`).join('\r\n'));
    const snap = await model.snapshot();
    // 2 screen rows + 3 scrollback rows.
    expect(snap.data.split('\r\n')).toHaveLength(5);
    expect(snap.data).toContain('l49');
    expect(snap.data).not.toContain('l44');
  });

  /** A viewer's xterm: parses what was drawn at one size, THEN follows the PTY to another. */
  const viewerAfterResize = async (drawn: string, from: { cols: number; rows: number }, to: { cols: number; rows: number }) => {
    const viewer = make({ ...from, scrollback: 10 });
    viewer.write(drawn);
    await viewer.snapshot();
    viewer.resize(to.cols, to.rows);
    return viewer.snapshot();
  };

  it('reflows on resize like a viewer xterm would', async () => {
    const model = make({ cols: 10, rows: 2, scrollback: 10 });
    model.write('0123456789abcdef');
    model.resize(20, 2);
    const snap = await model.snapshot();
    expect(snap.cols).toBe(20);
    expect(snap.data).toBe((await viewerAfterResize('0123456789abcdef', { cols: 10, rows: 2 }, { cols: 20, rows: 2 })).data);
  });

  it('applies a resize after the bytes written before it, as a viewer xterm does', async () => {
    // Bytes drawn for 10 columns: the cursor goes to column 8. Parsed at the
    // new 5 columns instead, it would clamp to column 5 — a different screen.
    const drawn = '\x1b[1;8HX';
    const model = make({ cols: 10, rows: 4, scrollback: 10 });
    model.write(drawn);
    model.resize(5, 4); // before xterm has parsed the write
    const snap = await model.snapshot();
    expect(snap.cols).toBe(5);
    expect(snap.data).toBe((await viewerAfterResize(drawn, { cols: 10, rows: 4 }, { cols: 5, rows: 4 })).data);
  });

  it('reproduces colors, cursor placement and the alternate screen', async () => {
    const model = make({ cols: 20, rows: 4 });
    model.write('normal\r\n\x1b[31mred\x1b[0m\r\n\x1b[?1049h\x1b[HTUI frame');
    const snap = await model.snapshot();
    expect(snap.data).toContain('\x1b[31mred');
    expect(snap.data).toContain('\x1b[?1049h');
    expect(snap.data).toContain('TUI frame');
    expect(snap.data.indexOf('normal')).toBeLessThan(snap.data.indexOf('\x1b[?1049h'));
  });

  it('is inert after dispose', async () => {
    const model = make({ cols: 20, rows: 3 });
    model.dispose();
    expect(() => model.write('x')).not.toThrow();
    expect(() => model.resize(30, 3)).not.toThrow();
    await expect(model.snapshot()).rejects.toThrow(/disposed/);
  });
});
