/**
 * Reading an append-only JSONL file from its end — the way a coder CLI's
 * conversation log (claude's transcript, codex's rollout) is read when what
 * matters is its newest records and the file can be tens of megabytes.
 */
import * as fs from 'node:fs';

/**
 * Bytes addressed by offset that are not one open file: a conversation whose
 * log is several files end to end (a Codex thread that was forked or rewound
 * keeps its earlier history in the file it came from). Every reader here
 * takes one in place of a file descriptor.
 */
export interface ByteSource {
  readonly size: number;
  /** Read up to `length` bytes at `position` into the start of `buffer`; the count read. */
  read(buffer: Buffer, length: number, position: number): number;
}

/** An open file, or bytes that read like one. */
export type JsonlBytes = number | ByteSource;

/** Read up to `length` bytes at `position` into the start of `buffer`; the count read. */
export function readBytesAt(source: JsonlBytes, buffer: Buffer, length: number, position: number): number {
  return typeof source === 'number' ? fs.readSync(source, buffer, 0, length, position) : source.read(buffer, length, position);
}

/** How much of the file one backwards read takes. */
const READ_CHUNK_BYTES = 1 << 20;

/** The offset just past the file's last newline — the end of its last complete line (0 when it has none). */
export function completeLinesEnd(fd: JsonlBytes, size: number): number {
  let pos = size;
  while (pos > 0) {
    const len = Math.min(READ_CHUNK_BYTES, pos);
    pos -= len;
    const buf = Buffer.alloc(len);
    readBytesAt(fd, buf, len, pos);
    const nl = buf.lastIndexOf(0x0a);
    if (nl !== -1) return pos + nl + 1;
  }
  return 0;
}

/** Does a line start at `offset` — the file's start, or just past a newline? */
export function isLineStart(fd: JsonlBytes, offset: number): boolean {
  if (offset === 0) return true;
  const buf = Buffer.alloc(1);
  return readBytesAt(fd, buf, 1, offset - 1) === 1 && buf[0] === 0x0a;
}

/** One line of the file, without its newline, and the offset it starts at. */
export interface BackwardLine {
  line: Buffer;
  start: number;
}

/**
 * The lines of `[0, end)`, last first. `end` sits just past a newline. Reads
 * the file in chunks from the end, so a caller that stops early never reads
 * what it did not need. Empty lines are skipped.
 */
export function* linesBackward(fd: JsonlBytes, end: number): Generator<BackwardLine> {
  // The line being assembled, its pieces in file order — a line longer than a
  // chunk arrives over several reads.
  let pieces: Buffer[] = [];
  let pos = end;
  while (pos > 0) {
    const len = Math.min(READ_CHUNK_BYTES, pos);
    pos -= len;
    const buf = Buffer.alloc(len);
    readBytesAt(fd, buf, len, pos);
    let lineEnd = len;
    for (let nl = buf.lastIndexOf(0x0a, lineEnd - 1); nl !== -1; nl = lineEnd > 0 ? buf.lastIndexOf(0x0a, lineEnd - 1) : -1) {
      pieces.unshift(buf.subarray(nl + 1, lineEnd));
      const line = Buffer.concat(pieces);
      pieces = [];
      if (line.length > 0) yield { line, start: pos + nl + 1 };
      lineEnd = nl;
    }
    if (lineEnd > 0) pieces.unshift(buf.subarray(0, lineEnd));
  }
  const first = Buffer.concat(pieces);
  if (first.length > 0) yield { line: first, start: 0 };
}
