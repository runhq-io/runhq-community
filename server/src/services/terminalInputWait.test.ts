import { describe, it, expect, afterEach } from 'vitest';
import * as pty from 'node-pty';
import { snapshotProcSubtrees } from './procTree.js';
import {
  TerminalInputWaitProbe,
  parseSttyRawMode,
  parseEpollReadFds,
  parseFdSet,
  parsePollReadFds,
  parseSyscallLine,
} from './terminalInputWait.js';

/**
 * The detector against real programs on a real PTY: each prompt style a deploy
 * command can stop on (shell `read`, Python `input()`, Node readline, a Node
 * raw-mode keypress prompt like wrangler's "Ok to proceed?"), and the busy /
 * sleeping / not-reading cases that must NOT read as waiting.
 */

const linux = process.platform === 'linux';
const live: pty.IPty[] = [];

afterEach(() => {
  for (const p of live.splice(0)) {
    try { p.kill('SIGKILL'); } catch { /* gone */ }
  }
});

function spawn(command: string): { pty: pty.IPty; output: () => string } {
  const p = pty.spawn('/bin/bash', ['-c', command], { name: 'xterm-256color', cols: 120, rows: 30, cwd: process.cwd(), env: process.env as Record<string, string> });
  live.push(p);
  let out = '';
  p.onData((d) => { out += d; });
  return { pty: p, output: () => out };
}

function readerOf(p: pty.IPty) {
  const probe = new TerminalInputWaitProbe();
  const rdev = probe.terminalDeviceOf(p.pid);
  if (rdev === null) return null;
  const snapshot = snapshotProcSubtrees([p.pid]);
  const pids = [snapshot.infoOf(p.pid), ...snapshot.descendantsOf(p.pid)].filter((i) => i !== undefined).map((i) => ({ pid: i!.pid, comm: i!.comm }));
  return probe.findReader(pids, rdev);
}

/** Wait until the program has printed `marker` and then settled into its wait. */
async function settle(output: () => string, marker: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!output().includes(marker)) {
    if (Date.now() > deadline) throw new Error(`never printed ${JSON.stringify(marker)}; got ${JSON.stringify(output())}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 300));
}

describe.skipIf(!linux)('TerminalInputWaitProbe on a real PTY', () => {
  it('sees a shell `read -p` waiting on a blocking read', async () => {
    const t = spawn('read -p "Ok to proceed? (Y/n) " answer; echo "got $answer"');
    await settle(t.output, 'Ok to proceed?');
    expect(readerOf(t.pty)).toMatchObject({ comm: 'bash', via: 'read' });
  });

  it('sees Python input() waiting', async () => {
    const t = spawn(`python3 -c 'input("Apply migrations? ")'`);
    await settle(t.output, 'Apply migrations?');
    expect(readerOf(t.pty)).toMatchObject({ comm: 'python3' });
  });

  it('sees a Node readline question waiting (libuv epoll on the tty)', async () => {
    const t = spawn(`node -e 'const rl=require("readline").createInterface({input:process.stdin,output:process.stdout});rl.question("Continue? ",()=>rl.close())'`);
    await settle(t.output, 'Continue?');
    expect(readerOf(t.pty)).toMatchObject({ comm: 'node', via: 'epoll' });
  });

  it('sees a Node raw-mode keypress prompt waiting (the wrangler/prompts style)', async () => {
    const t = spawn(`node -e 'process.stdin.setRawMode(true);process.stdout.write("? Ok to proceed? (Y/n) ");process.stdin.once("data",()=>process.exit(0))'`);
    await settle(t.output, 'Ok to proceed?');
    expect(readerOf(t.pty)).toMatchObject({ comm: 'node', via: 'epoll' });
  });

  it('stops seeing the reader once the question is answered', async () => {
    const t = spawn('read -p "Ok? " a; echo "answered $a"; sleep 30');
    await settle(t.output, 'Ok?');
    expect(readerOf(t.pty)).not.toBeNull();
    t.pty.write('y\r');
    await settle(t.output, 'answered y');
    expect(readerOf(t.pty)).toBeNull();
  });

  // libuv keeps a paused/closed stdin in its epoll set until the next keystroke:
  // a Node CLI that asked, was answered and went on with silent work (wrangler
  // applying the migrations) must not read as asking again.
  it('stops seeing a Node prompt once it is answered, though stdin stays registered', async () => {
    const t = spawn(`node -e 'const rl=require("readline").createInterface({input:process.stdin,output:process.stdout});rl.question("Continue? ",()=>{rl.close();console.log("answered");setTimeout(()=>{},30000)})'`);
    await settle(t.output, 'Continue?');
    expect(readerOf(t.pty)).toMatchObject({ comm: 'node', via: 'epoll' });
    t.pty.write('y\r');
    await settle(t.output, 'answered');
    await new Promise((r) => setTimeout(r, 1_500));
    expect(readerOf(t.pty)).toBeNull();
  });

  it('does not see a command that is sleeping, busy, or waiting on something else', async () => {
    const sleeping = spawn('echo start; sleep 30');
    const busy = spawn(`echo start; node -e 'for(;;){}'`);
    // A Node process waiting on a timer (like one waiting on the network) never registered the tty.
    const timer = spawn(`node -e 'console.log("start"); setTimeout(()=>{}, 30000)'`);
    // Reading a pipe, not the terminal.
    const pipe = spawn('echo start; sleep 30 | cat');
    for (const t of [sleeping, busy, timer, pipe]) await settle(t.output, 'start');
    for (const t of [sleeping, busy, timer, pipe]) expect(readerOf(t.pty)).toBeNull();
  });
});

describe('terminalInputWait parsers', () => {
  it('parses a parked syscall and ignores running / outside-syscall threads', () => {
    expect(parseSyscallLine('0 0x3 0x7f6df400d000 0x20000 0x0 0x0 0x0 0x7ffc374c1ae8 0x7f6df41292ad')).toEqual({ nr: 0, args: [3n, 0x7f6df400d000n, 0x20000n, 0n, 0n, 0n] });
    expect(parseSyscallLine('running')).toBeNull();
    expect(parseSyscallLine('-1 0x7ffc374c1ae8 0x7f6df41292ad')).toBeNull();
  });

  it('reads EPOLLIN targets out of an epoll fdinfo', () => {
    const fdinfo = [
      'pos:\t0', 'flags:\t02000002', 'mnt_id:\t15', 'ino:\t1057',
      'tfd:       17 events:       19 data:               11  pos:0 ino:6 sdev:16',
      'tfd:       12 events:        4 data:                c  pos:0 ino:7 sdev:16',
    ].join('\n');
    expect(parseEpollReadFds(fdinfo)).toEqual([17]);
  });

  it('reads POLLIN entries out of a pollfd array', () => {
    const buf = Buffer.alloc(24);
    buf.writeInt32LE(0, 0); buf.writeInt16LE(1, 4); // fd 0 POLLIN
    buf.writeInt32LE(5, 8); buf.writeInt16LE(4, 12); // fd 5 POLLOUT
    buf.writeInt32LE(-1, 16); buf.writeInt16LE(1, 20); // ignored entry
    expect(parsePollReadFds(buf)).toEqual([0]);
  });

  it('reads raw mode out of stty -a', () => {
    expect(parseSttyRawMode('isig -icanon iexten -echo echoe')).toBe(true);
    expect(parseSttyRawMode('isig icanon iexten echo echoe')).toBe(false);
    expect(parseSttyRawMode('')).toBeNull();
  });

  it('reads the fds set in an fd_set', () => {
    expect(parseFdSet(Buffer.from([0b00000101, 0b00000010]), 10)).toEqual([0, 2, 9]);
  });
});
