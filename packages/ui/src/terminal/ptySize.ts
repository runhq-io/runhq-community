/**
 * Which size a terminal viewer tells the server, and which size its xterm
 * takes — the one rule the web viewport and the mobile terminal both follow.
 *
 * A terminal's PTY is shared: the server sizes it to the smallest viewer. Two
 * sizes therefore exist per viewer and must never be confused:
 *
 * - its OWN size — what its box fits, measured (a fit addon's proposal). This
 *   is the only size it ever reports (`terminal:resize`). Reporting anything
 *   else — e.g. the xterm's current size, which follows the PTY — would pin
 *   the shared PTY to someone else's size for every viewer.
 * - the PTY's size — what its xterm must have, so every byte is parsed at the
 *   width it was drawn for. It comes from the attach's snapshot, then from each
 *   `terminal:resized`, which the server sends in the output stream: a size
 *   change lands exactly between the bytes drawn before it and after it.
 *
 * That holds against a server whose attach result says `announcesResize`. An
 * older server announced a size only when several viewers shared the PTY, so
 * against it a viewer also takes each size it reports itself, as its clients
 * always did: alone, the PTY is that size and nothing will say so; shared, the
 * announcement that follows the report corrects it. A size reported while the
 * attach is in flight is taken after the snapshot.
 */

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** A fit addon's proposal as a size, or null when it measured nothing usable. */
export function measuredTerminalSize(dims: { cols: number; rows: number } | null | undefined): TerminalSize | null {
  if (!dims || !Number.isInteger(dims.cols) || !Number.isInteger(dims.rows) || dims.cols <= 0 || dims.rows <= 0) return null;
  return { cols: dims.cols, rows: dims.rows };
}

/** What an attach (`terminal:connect`) answered, as far as sizing goes. */
export interface TerminalAttachSizing {
  /** The size the snapshot was drawn at — the PTY's at that moment. */
  cols?: number;
  rows?: number;
  /** Every later PTY size change reaches this viewer as `terminal:resized` (absent: an older server). */
  announcesResize?: boolean;
}

export interface PtySizeSyncOptions {
  /**
   * Tell the server this viewer's size. Returns whether it was sent — false
   * for a viewer who may not size the PTY (read-only), which then neither
   * records nor takes it.
   */
  report: (size: TerminalSize) => boolean;
}

/** Size the xterm to the PTY's, at this point in the output stream. */
export type FollowPtySize = (size: TerminalSize) => void;

export class PtySizeSync {
  /** The size the server holds for this viewer; null: none (it counts us at the PTY's). */
  private sent: TerminalSize | null = null;
  private announces = false;
  private follow: FollowPtySize | null = null;
  /** Reported while attaching, for an older server: taken once the stream is live. */
  private reportedWhileAttaching: TerminalSize | null = null;

  constructor(private readonly options: PtySizeSyncOptions) {}

  /**
   * An attach is starting, carrying this viewer's size (null: unmeasurable —
   * the server then counts it at the PTY's until it can report). Returns what
   * to send with the attach.
   */
  attach(own: TerminalSize | null): TerminalSize | undefined {
    this.follow = null;
    this.sent = own;
    this.reportedWhileAttaching = null; // the attach carries the latest
    return own ?? undefined;
  }

  /**
   * The attach answered. Returns the size to write its snapshot at: the PTY's
   * as the server drew it — or, from a server that does not say, the size the
   * attach carried (it sized the PTY for it).
   */
  attached(result: TerminalAttachSizing): TerminalSize | null {
    this.announces = result.announcesResize === true;
    return measuredTerminalSize(result.cols && result.rows ? { cols: result.cols, rows: result.rows } : null) ?? this.sent;
  }

  /**
   * The output stream is live — the snapshot has been handed to the xterm and
   * `follow` applies a size in order after it. From here every PTY size goes
   * through `follow`.
   */
  streaming(follow: FollowPtySize): void {
    this.follow = follow;
    const early = this.reportedWhileAttaching;
    this.reportedWhileAttaching = null;
    if (early && !this.announces) follow(early);
  }

  /** A `terminal:resized` for this terminal: the PTY's size, in stream order. */
  announced(size: TerminalSize): void {
    this.follow?.(size);
  }

  /** This viewer measured its own size. */
  reportOwn(own: TerminalSize): void {
    const sent = this.sent;
    if (sent && sent.cols === own.cols && sent.rows === own.rows) return;
    if (!this.options.report(own)) return;
    this.sent = own;
    if (this.announces) return;
    if (this.follow) this.follow(own);
    else this.reportedWhileAttaching = own;
  }

  /** The attach ended (unmounted, or re-attaching): nothing more is followed until the next one. */
  detach(): void {
    this.follow = null;
    this.reportedWhileAttaching = null;
  }
}
