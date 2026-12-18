import { randomBytes } from 'node:crypto';

/**
 * Completion detection for the deterministic Terminal node.
 *
 * We wrap the command written to the PTY with a unique begin/end sentinel pair,
 * then poll the session's clean scrollback until the end sentinel appears. The
 * text between the sentinels is the command's stdout; the integer in the end
 * sentinel is its exit code. The token is random per execution so the sentinels
 * never collide with real output, and the `%d`-vs-`\d+` distinction excludes the
 * echoed input line (which contains the literal format string, not digits).
 */

const BOC = (token: string): string => `__RUNHQ_BOC_${token}__`;

/** Generate a fresh 16-hex-char sentinel token. */
export function newToken(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Build the PTY line that runs `commandLine` between begin/end sentinels.
 * `commandLine` is the already-rendered shell source (including any
 * `cd <dir> &&` prefix). `$?` is captured right after it so the exit code
 * reflects the command, not the trailing printf.
 */
export function buildWrappedLine(
  commandLine: string,
  token: string,
): { wrapped: string; token: string } {
  const wrapped =
    `printf '${BOC(token)}\\n'; ${commandLine}; ` +
    `printf '__RUNHQ_EOC_${token}__%d__\\n' "$?"`;
  return { wrapped, token };
}

export interface SliceResult {
  /** Text between the printed begin and end sentinels; null when the end sentinel is absent. */
  output: string | null;
  /** Exit code parsed from the end sentinel; null when absent. */
  exitCode: number | null;
}

/**
 * Slice a command's stdout + exit code out of the session scrollback for the
 * given token. Returns `{ output: null, exitCode: null }` when the end sentinel
 * has not appeared yet (caller keeps polling).
 */
export function sliceCommandOutput(scrollback: string, token: string): SliceResult {
  // Scan for the LAST end-sentinel match: the real terminator is always printed
  // after the command finishes, so a look-alike string in the command's own
  // stdout (earlier in the buffer) never wins.
  const eocPattern = `__RUNHQ_EOC_${token}__(\\d+)__`;
  const re = new RegExp(eocPattern, 'g');
  let match: RegExpExecArray | null = null;
  for (let m = re.exec(scrollback); m !== null; m = re.exec(scrollback)) {
    match = m;
  }
  if (!match || match.index === undefined) return { output: null, exitCode: null };
  const exitCode = Number.parseInt(match[1]!, 10);
  const boc = BOC(token);
  const lastBoc = scrollback.lastIndexOf(boc, match.index);
  // When the end sentinel is present but the begin sentinel is not, the begin
  // sentinel was evicted by clean-log size truncation after large output — the
  // retained buffer holds the tail of this command's own output, so slice from
  // the start. exitCode (parsed from the end sentinel) is still reliable.
  const start = lastBoc >= 0 ? lastBoc + boc.length : 0;
  const raw = scrollback.slice(start, match.index);
  // Strip exactly the single newline the PTY inserts after the begin sentinel
  // and before the end sentinel — NOT a full trim, so a command's own trailing
  // blank lines are preserved as legitimate stdout.
  const output = raw.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  return { output, exitCode };
}

export interface PollOptions {
  timeoutMs: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
}

export interface CaptureResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>(resolve => {
    if (!signal) {
      setTimeout(resolve, ms);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Best-effort partial: everything after the last begin sentinel, trimmed. */
function partialOutput(scrollback: string, token: string): string {
  const boc = BOC(token);
  const last = scrollback.lastIndexOf(boc);
  // If the begin sentinel was evicted by log truncation we can't identify this
  // command's output within the shared session — return empty rather than guess.
  // (sliceCommandOutput, which also has the reliable end sentinel + exitCode,
  //  can still slice from position 0; here on timeout we have neither.)
  if (last < 0) return '';
  return scrollback.slice(last + boc.length).replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

/**
 * Poll `read()` (a clean-scrollback getter) until the end sentinel for `token`
 * appears, then resolve with the sliced stdout + exit code. On timeout or
 * abort, resolve with best-effort partial output, `exitCode: null`,
 * `timedOut: true` — never throws, so a misbehaving command surfaces output
 * instead of an opaque failure.
 */
export async function pollForOutput(
  read: () => string,
  token: string,
  opts: PollOptions,
): Promise<CaptureResult> {
  const deadline = Date.now() + opts.timeoutMs;
  for (;;) {
    const scrollback = read();
    const sliced = sliceCommandOutput(scrollback, token);
    if (sliced.output !== null) {
      return { output: sliced.output, exitCode: sliced.exitCode, timedOut: false };
    }
    if (opts.signal?.aborted || Date.now() >= deadline) {
      return { output: partialOutput(scrollback, token), exitCode: null, timedOut: true };
    }
    await sleep(opts.pollIntervalMs, opts.signal);
  }
}

export interface QuiescenceOptions {
  /** Total wait budget. */
  timeoutMs: number;
  pollIntervalMs: number;
  /** How long the scrollback must stay unchanged (after growing) to count as settled. */
  quietMs: number;
  /** Scrollback length the caller has already observed — growth beyond this counts as new output. */
  sinceLength: number;
  signal?: AbortSignal;
}

/**
 * Poll `read()` until output beyond `sinceLength` has appeared AND the
 * scrollback has stayed unchanged for `quietMs`, or until timeout/abort.
 * Resolves void in every case — the caller slices whatever exists when this
 * returns. Never throws. Complements `pollForOutput`: that one detects
 * completion of a sentinel-wrapped command; this one covers output we cannot
 * wrap (a command written before the agent loop started, or a backgrounded
 * process), where "went quiet" is the best available completion signal.
 */
export async function pollForQuiescence(read: () => string, opts: QuiescenceOptions): Promise<void> {
  const deadline = Date.now() + opts.timeoutMs;
  let lastLen = read().length;
  let lastChange = Date.now();
  for (;;) {
    if (opts.signal?.aborted || Date.now() >= deadline) return;
    await sleep(opts.pollIntervalMs, opts.signal);
    const len = read().length;
    const now = Date.now();
    if (len !== lastLen) {
      lastLen = len;
      lastChange = now;
      continue;
    }
    if (len > opts.sinceLength && now - lastChange >= opts.quietMs) return;
  }
}
