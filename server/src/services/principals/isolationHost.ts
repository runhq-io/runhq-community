/**
 * What this host offers for isolating jobs: probed once per process, injectable for tests.
 *
 * `setpriv` and a shell are what the guarantee rests on; without them the policy refuses to launch anything isolated
 * (and the self-check says so). The rest — `unshare`/`mount` for a private /tmp, `nice`, `chown`+`tty` for the pty slave —
 * are layers that fail open to "a bit less", never to root.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface IsolationHostIo {
  isExecutable(path: string): boolean;
  /** Effective uid of this process (null where there is no such thing: Windows). */
  euid(): number | null;
  /** Whether this process may create mount namespaces (CAP_SYS_ADMIN): decides the private /tmp layer. */
  canUnshareMount(): boolean;
}

const BIN_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin'];

function find(io: IsolationHostIo, name: string): string | null {
  for (const dir of BIN_DIRS) {
    const candidate = path.join(dir, name);
    if (io.isExecutable(candidate)) return candidate;
  }
  return null;
}

export const nodeIsolationHostIo: IsolationHostIo = {
  isExecutable(p) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  euid: () => process.geteuid?.() ?? null,
  canUnshareMount() {
    // CAP_SYS_ADMIN in the effective set (bit 21), read the way the kernel reports it.
    try {
      const status = fs.readFileSync('/proc/self/status', 'utf8');
      const m = /^CapEff:\s*([0-9a-f]+)/m.exec(status);
      if (!m) return false;
      return (BigInt(`0x${m[1]}`) & (1n << 21n)) !== 0n;
    } catch {
      return false;
    }
  },
};

export interface IsolationHost {
  /** The server runs as root: it can switch uids at all. */
  root: boolean;
  sh: string | null;
  setpriv: string | null;
  unshare: string | null;
  mount: string | null;
  nice: string | null;
  chown: string | null;
  tty: string | null;
  /** A private /tmp per principal is possible (unshare + mount present and CAP_SYS_ADMIN held). */
  privateTmp: boolean;
  /** Why isolated launches are impossible here, or null when they are possible. */
  blocker: string | null;
}

export function detectIsolationHost(io: IsolationHostIo = nodeIsolationHostIo, platform: NodeJS.Platform = process.platform): IsolationHost {
  if (platform !== 'linux') {
    return { root: false, sh: null, setpriv: null, unshare: null, mount: null, nice: null, chown: null, tty: null, privateTmp: false, blocker: `Isolating jobs needs Linux (this is ${platform})` };
  }
  const root = io.euid() === 0;
  const sh = find(io, 'sh');
  const setpriv = find(io, 'setpriv');
  const unshare = find(io, 'unshare');
  const mount = find(io, 'mount');
  const nice = find(io, 'nice');
  const chown = find(io, 'chown');
  const tty = find(io, 'tty');
  const privateTmp = !!unshare && !!mount && io.canUnshareMount();
  let blocker: string | null = null;
  if (!root) blocker = 'The server does not run as root, so it cannot start jobs as other users';
  else if (!sh) blocker = 'No /bin/sh on this host';
  else if (!setpriv) blocker = 'setpriv (util-linux) is not installed on this host';
  return { root, sh, setpriv, unshare, mount, nice, chown, tty, privateTmp, blocker };
}
