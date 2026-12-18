/**
 * Is anything in a terminal waiting for someone to type?
 *
 * A deploy command that stops to ask "Ok to proceed? (Y/n)" (a migration tool,
 * an `apt`, a `read -p`) looks, from its output alone, exactly like one that is
 * busy uploading: the screen just stops changing. The kernel knows the
 * difference. A process waiting for an answer is parked in a syscall whose
 * subject is the terminal itself:
 *
 * - `read(2)` (and `readv`/`pread64`) on the PTY slave — a shell `read`,
 *   Python's `input()`, Go's `fmt.Scan`, anything reading in cooked mode;
 * - `epoll_wait(2)` on an epoll set holding the PTY for `EPOLLIN` WHILE the
 *   terminal is in raw (non-canonical) mode — Node's readline/inquirer/
 *   prompts (libuv), so `wrangler`, `npm init`, Prisma. The mode is part of
 *   the evidence because the registration alone outlives the question:
 *   libuv's `uv_read_stop` (a paused or closed stdin) only clears its own
 *   watcher, and the fd stays in the kernel's epoll set until an event next
 *   arrives on it — so a Node CLI that asked, was answered and went on with
 *   silent work still "listens". Every prompt library switches the terminal
 *   to raw mode to ask and restores cooked mode when done; the termios is
 *   read with `stty` (Node has no ioctl). A Node program reading the terminal
 *   in cooked mode is therefore not seen — a missed wait, never a false one;
 * - `poll(2)`/`ppoll(2)` or `select(2)`/`pselect6(2)` with the PTY in the read
 *   set — GNU readline, curses, many C tools.
 *
 * `/proc/<pid>/task/<tid>/syscall` names the syscall a sleeping thread is in
 * and its raw arguments; the fd arguments are matched to the terminal by
 * device number (`st_rdev` of the fd), which is stable whatever mount
 * namespace — a `bwrap` sandbox — the process sees the PTY through. epoll sets
 * are read from `/proc/<pid>/fdinfo/<epfd>`; poll/select sets from the
 * process's own memory (`/proc/<pid>/task/<tid>/mem`).
 *
 * Everything is best-effort. A process that exits mid-read, or one this server
 * may not inspect (another uid without CAP_SYS_PTRACE), is skipped: the answer
 * is then "no reader seen", never a false "waiting". That includes setuid
 * programs: a `sudo` password prompt runs as root with a non-dumpable image,
 * so its syscall file is closed to an unprivileged server and it goes unseen. Off Linux there is no
 * `/proc` and the answer is always null.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** How a reader is waiting on the terminal. */
export type TerminalReadWait = 'read' | 'epoll' | 'poll' | 'select';

/** A process parked waiting for the terminal to become readable. */
export interface TerminalInputReader {
  pid: number;
  /** The kernel's short name of the process — `node`, `python3`, `bash`. */
  comm: string;
  via: TerminalReadWait;
}

type SyscallKind = 'read' | 'epoll' | 'poll' | 'ppoll' | 'select' | 'pselect6';

/**
 * The syscalls a reader can be parked in, by number, per architecture (the
 * numbers in `/proc/<pid>/syscall` are the native ABI's). Unknown arch → empty
 * table → nothing is ever recognised.
 */
const SYSCALLS: Record<string, Record<number, SyscallKind>> = {
  x64: {
    0: 'read', 17: 'read', 19: 'read', // read, pread64, readv
    7: 'poll', 271: 'ppoll',
    23: 'select', 270: 'pselect6',
    232: 'epoll', 281: 'epoll', 441: 'epoll', // epoll_wait, epoll_pwait, epoll_pwait2
  },
  arm64: {
    63: 'read', 65: 'read', 67: 'read', // read, readv, pread64
    73: 'ppoll',
    72: 'pselect6',
    22: 'epoll', 441: 'epoll', // epoll_pwait, epoll_pwait2
  },
};

const EPOLLIN = 0x1;
const POLLIN = 0x1;
/** `struct pollfd` is { int fd; short events; short revents; }. */
const POLLFD_SIZE = 8;
/** Never read more than this many poll entries / select fds out of a process. */
const MAX_FDS = 4096;

/** A thread's current syscall: its number and raw arguments, or null when it isn't parked in one. */
export interface ParsedSyscall {
  nr: number;
  args: bigint[];
}

/**
 * Parse one `/proc/<pid>/task/<tid>/syscall` line: `<nr> <arg0> … <arg5> <sp>
 * <pc>` in hex for a thread blocked in a syscall, `-1 <sp> <pc>` for one
 * blocked outside one, `running` for one on a CPU.
 */
export function parseSyscallLine(line: string): ParsedSyscall | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 7) return null;
  const nr = Number(parts[0]);
  if (!Number.isInteger(nr) || nr < 0) return null;
  try {
    return { nr, args: parts.slice(1, 7).map((hex) => BigInt(hex)) };
  } catch {
    return null;
  }
}

/** The fds an epoll set waits on for readability, from its `fdinfo`. */
export function parseEpollReadFds(fdinfo: string): number[] {
  const out: number[] = [];
  for (const match of fdinfo.matchAll(/^tfd:\s*(\d+)\s+events:\s*([0-9a-f]+)/gim)) {
    if (parseInt(match[2], 16) & EPOLLIN) out.push(Number(match[1]));
  }
  return out;
}

/** The fds a `struct pollfd[]` waits on for readability. */
export function parsePollReadFds(buf: Buffer): number[] {
  const out: number[] = [];
  for (let off = 0; off + POLLFD_SIZE <= buf.length; off += POLLFD_SIZE) {
    const fd = buf.readInt32LE(off);
    const events = buf.readInt16LE(off + 4);
    if (fd >= 0 && events & POLLIN) out.push(fd);
  }
  return out;
}

/** The fds set in a select(2) `fd_set` bitmap of `nfds` bits. */
export function parseFdSet(buf: Buffer, nfds: number): number[] {
  const out: number[] = [];
  for (let fd = 0; fd < nfds && fd >> 3 < buf.length; fd++) {
    if (buf[fd >> 3] & (1 << (fd & 7))) out.push(fd);
  }
  return out;
}

/**
 * Whether a terminal is in raw (non-canonical) mode, read through any path
 * that opens it; null when it cannot be read.
 */
export type TerminalRawModeReader = (ttyPath: string) => boolean | null;

/** `stty -a` names the canonical-mode flag `icanon`, or `-icanon` when it is off. */
export function parseSttyRawMode(sttyAll: string): boolean | null {
  if (/(^|\s)-icanon(\s|$)/.test(sttyAll)) return true;
  if (/(^|\s)icanon(\s|$)/.test(sttyAll)) return false;
  return null;
}

const sttyRawMode: TerminalRawModeReader = (ttyPath) => {
  try {
    return parseSttyRawMode(execFileSync('stty', ['-F', ttyPath, '-a'], { encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null; // no stty, or the terminal went away
  }
};

export interface InputWaitProbeOptions {
  procRoot?: string;
  /** `process.arch` naming; selects the syscall table. */
  arch?: string;
  /** Reads a terminal's mode; defaults to `stty -F <path> -a`. */
  rawMode?: TerminalRawModeReader;
}

export class TerminalInputWaitProbe {
  private readonly procRoot: string;
  private readonly table: Record<number, SyscallKind>;
  private readonly rawMode: TerminalRawModeReader;

  constructor(options: InputWaitProbeOptions = {}) {
    this.procRoot = options.procRoot ?? '/proc';
    this.table = SYSCALLS[options.arch ?? process.arch] ?? {};
    this.rawMode = options.rawMode ?? sttyRawMode;
  }

  /**
   * The device number of the terminal a PTY's root process runs on — its
   * stdin, which node-pty wires to the PTY slave. Null when unreadable.
   */
  terminalDeviceOf(ptyPid: number): number | null {
    try {
      const st = fs.statSync(path.join(this.procRoot, String(ptyPid), 'fd', '0'));
      return st.isCharacterDevice() ? st.rdev : null;
    } catch {
      return null;
    }
  }

  /**
   * The first of `pids` with a thread parked waiting for terminal `rdev` to
   * become readable, or null when none is.
   */
  findReader(pids: Array<{ pid: number; comm: string }>, rdev: number): TerminalInputReader | null {
    for (const { pid, comm } of pids) {
      const via = this.waitOf(pid, rdev);
      if (via) return { pid, comm, via };
    }
    return null;
  }

  private waitOf(pid: number, rdev: number): TerminalReadWait | null {
    let tids: string[];
    try {
      tids = fs.readdirSync(path.join(this.procRoot, String(pid), 'task'));
    } catch {
      return null;
    }
    for (const tid of tids) {
      const via = this.threadWait(pid, tid, rdev);
      if (via) return via;
    }
    return null;
  }

  private threadWait(pid: number, tid: string, rdev: number): TerminalReadWait | null {
    const taskDir = path.join(this.procRoot, String(pid), 'task', tid);
    let call: ParsedSyscall | null;
    try {
      call = parseSyscallLine(fs.readFileSync(path.join(taskDir, 'syscall'), 'utf8'));
    } catch {
      return null; // exited, or not ours to inspect
    }
    if (!call) return null;
    const kind = this.table[call.nr];
    if (!kind) return null;
    const isTerminal = (fd: number) => this.fdIsTerminal(taskDir, fd, rdev);

    switch (kind) {
      case 'read':
        return isTerminal(Number(call.args[0])) ? 'read' : null;
      case 'epoll': {
        let fdinfo: string;
        try {
          fdinfo = fs.readFileSync(path.join(taskDir, 'fdinfo', String(call.args[0])), 'utf8');
        } catch {
          return null;
        }
        const ttyFd = parseEpollReadFds(fdinfo).find(isTerminal);
        if (ttyFd === undefined) return null;
        // Registered is not asking (see the header): only a raw-mode terminal is.
        return this.rawMode(path.join(taskDir, 'fd', String(ttyFd))) === true ? 'epoll' : null;
      }
      case 'poll':
      case 'ppoll': {
        const nfds = Math.min(Number(call.args[1]), MAX_FDS);
        const buf = this.readMemory(taskDir, call.args[0], nfds * POLLFD_SIZE);
        return buf && parsePollReadFds(buf).some(isTerminal) ? 'poll' : null;
      }
      case 'select':
      case 'pselect6': {
        const nfds = Math.min(Number(call.args[0]), MAX_FDS);
        const buf = this.readMemory(taskDir, call.args[1], Math.ceil(nfds / 8));
        return buf && parseFdSet(buf, nfds).some(isTerminal) ? 'select' : null;
      }
    }
  }

  private fdIsTerminal(taskDir: string, fd: number, rdev: number): boolean {
    if (!Number.isInteger(fd) || fd < 0) return false;
    try {
      const st = fs.statSync(path.join(taskDir, 'fd', String(fd)));
      return st.isCharacterDevice() && st.rdev === rdev;
    } catch {
      return false;
    }
  }

  private readMemory(taskDir: string, address: bigint, length: number): Buffer | null {
    if (address === 0n || length <= 0) return null;
    let fd: number | null = null;
    try {
      fd = fs.openSync(path.join(taskDir, 'mem'), 'r');
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, address);
      return read === length ? buf : null;
    } catch {
      return null;
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
}
