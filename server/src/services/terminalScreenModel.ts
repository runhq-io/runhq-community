/**
 * A server-side model of what a terminal session's screen looks like right now.
 *
 * Why this exists: a client that (re)connects to a live terminal used to be sent
 * the session's raw output buffer — up to 512 KB of every byte the PTY ever
 * wrote, capped at a newline — and had to re-parse all of it in its own xterm
 * before the first frame could be drawn. Measured on a real Claude Code
 * session that was ~524 KB on the wire for a 109×28 screen whose serialized
 * state is ~3 KB.
 *
 * This model feeds the same PTY bytes into a headless xterm and, on demand,
 * serializes the current screen + a bounded scrollback as an escape stream a
 * client xterm can write into an empty terminal to land in exactly the same
 * state — the way `tmux attach` redraws a pane instead of replaying history.
 *
 * `write()` is asynchronous (xterm parses queued chunks on its own schedule),
 * so `snapshot()` drains the queue before serializing: everything written
 * before the call is in the snapshot, nothing written after it is.
 */
import { createRequire } from 'node:module';
import type { Terminal as HeadlessTerminal, ITerminalOptions, ITerminalInitOnlyOptions } from '@xterm/headless';
import type { SerializeAddon as SerializeAddonType } from '@xterm/addon-serialize';

// Both packages ship UMD/CommonJS bundles without ESM named exports.
const require = createRequire(import.meta.url);
const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize');

/**
 * Lines of history kept above the screen. Bounds memory (~2.3 MB per model at
 * 192 columns, measured) and the snapshot size (~80–120 KB for a full
 * scrollback of TUI output, vs ~3 KB for the screen alone).
 */
export const SCREEN_MODEL_SCROLLBACK_LINES = 1000;

export interface ScreenSnapshot {
  /** Escape stream that reproduces the screen when written into a fresh xterm. */
  data: string;
  cols: number;
  rows: number;
}

export interface TerminalScreenModelOptions {
  cols: number;
  rows: number;
  scrollback?: number;
}

export class TerminalScreenModel {
  private readonly terminal: HeadlessTerminal;
  private readonly serializer: SerializeAddonType;
  private disposed = false;

  constructor(options: TerminalScreenModelOptions) {
    const termOptions: ITerminalOptions & ITerminalInitOnlyOptions = {
      cols: options.cols,
      rows: options.rows,
      scrollback: options.scrollback ?? SCREEN_MODEL_SCROLLBACK_LINES,
      allowProposedApi: true,
    };
    this.terminal = new Terminal(termOptions);
    this.serializer = new SerializeAddon();
    this.terminal.loadAddon(this.serializer);
  }

  get cols(): number {
    return this.terminal.cols;
  }

  get rows(): number {
    return this.terminal.rows;
  }

  /** Feed PTY output. Queued; parsed asynchronously in order. */
  write(data: string): void {
    if (this.disposed || data.length === 0) return;
    this.terminal.write(data);
  }

  /**
   * Track the PTY's dimensions so the model reflows exactly as a viewer's xterm
   * would: after every byte written before it has been parsed at the old size
   * (xterm parses writes later; resizing now would apply to bytes still queued).
   */
  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    this.terminal.write('', () => {
      if (this.disposed) return;
      if (this.terminal.cols === cols && this.terminal.rows === rows) return;
      this.terminal.resize(cols, rows);
    });
  }

  /**
   * The current screen as an escape stream. Waits for every `write()` issued
   * before this call to be parsed, so the snapshot is exactly "all output so
   * far" — the property a connecting client relies on to splice live output
   * after it without duplicates or gaps.
   */
  async snapshot(): Promise<ScreenSnapshot> {
    if (this.disposed) throw new Error('TerminalScreenModel is disposed');
    // Serialize INSIDE the write callback: xterm's write buffer parses several
    // queued chunks per slice and fires each chunk's callback as it goes, so a
    // continuation scheduled after the callback (a resolved promise) can run
    // after a later chunk was parsed too. Serializing synchronously here is the
    // only point at which "everything before this marker, nothing after" holds.
    return new Promise<ScreenSnapshot>((resolve) => {
      this.terminal.write('', () => {
        resolve({
          data: this.serializer.serialize(),
          cols: this.terminal.cols,
          rows: this.terminal.rows,
        });
      });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminal.dispose();
  }
}
