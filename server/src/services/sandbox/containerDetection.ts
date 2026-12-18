/**
 * Container mode: is THIS server process running inside a RunHQ Community
 * container, so that the container itself can serve as the agents' sandbox
 * boundary when no per-job sandbox (bubblewrap) works inside it?
 *
 * "Some container" is not enough. A developer's own dev container, a CI
 * runner, or the RunHQ Cloud BYOD workspace image all look like containers
 * and say nothing about what the container can reach (a bind-mounted HOME, a
 * mounted docker socket, the host network). The container is accepted as the
 * boundary only when BOTH hold:
 *
 *  1. Runtime evidence that we are in a container, from the kernel's and the
 *     runtime's own markers — not from an environment variable anyone can set:
 *       - `/.dockerenv` (Docker), or `/run/.containerenv` (Podman), or
 *       - PID 1's cgroup naming a container runtime
 *         (docker, containerd, kubepods, libpod, crio, lxc).
 *  2. The image's own marker, `/etc/runhq/community-container.json`, written
 *     at image build time (not at runtime), root-owned, not group/other
 *     writable, containing `{"edition":"community","boundary":"container"}`.
 *     Only the official RunHQ Community image writes it; its compose file is
 *     what guarantees the boundary's shape (no HOME bind, no docker socket,
 *     a named volume for data).
 *
 * And it is refused, even with both, when the container visibly is NOT a
 * boundary:
 *  - the Docker/Podman API socket is reachable inside (`/var/run/docker.sock`,
 *    `/run/podman/podman.sock`) — that is root on the host.
 *
 * Every check reads files; nothing is spawned. All I/O is injectable for tests.
 */
import * as fs from 'node:fs';

export const COMMUNITY_CONTAINER_MARKER = '/etc/runhq/community-container.json';

const CONTAINER_RUNTIME_PATTERN = /\b(docker|containerd|kubepods|libpod|crio|cri-containerd|lxc)\b/;

const HOST_CONTROL_SOCKETS = ['/var/run/docker.sock', '/run/docker.sock', '/run/podman/podman.sock'];

export interface ContainerFs {
  exists(p: string): boolean;
  readFile(p: string): string | null;
  /** lstat → { uid, mode, isFile, isSymlink } or null. */
  stat(p: string): { uid: number; mode: number; isFile: boolean; isSymlink: boolean } | null;
}

export const realContainerFs: ContainerFs = {
  exists: (p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  },
  readFile: (p) => {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  },
  stat: (p) => {
    try {
      const s = fs.lstatSync(p);
      return { uid: s.uid, mode: s.mode, isFile: s.isFile(), isSymlink: s.isSymbolicLink() };
    } catch {
      return null;
    }
  },
};

export type ContainerDetection =
  | { boundary: true; runtime: string }
  | { boundary: false; inContainer: boolean; reason: string };

/** Which container runtime the process is under, or null when none is evident. */
export function detectContainerRuntime(io: ContainerFs = realContainerFs): string | null {
  if (io.exists('/.dockerenv')) return 'docker';
  if (io.exists('/run/.containerenv')) return 'podman';
  // Not /proc/self/mountinfo: a HOST running Docker lists /var/lib/docker mounts there.
  for (const file of ['/proc/1/cgroup']) {
    const text = io.readFile(file);
    const m = text?.match(CONTAINER_RUNTIME_PATTERN);
    if (m) return m[1];
  }
  return null;
}

/**
 * Whether the container this server runs in is a confirmed RunHQ Community
 * container whose boundary may stand in for a per-job sandbox.
 */
export function detectCommunityContainerBoundary(io: ContainerFs = realContainerFs): ContainerDetection {
  const runtime = detectContainerRuntime(io);
  if (!runtime) return { boundary: false, inContainer: false, reason: 'not running in a container' };

  const st = io.stat(COMMUNITY_CONTAINER_MARKER);
  if (!st) return { boundary: false, inContainer: true, reason: `no ${COMMUNITY_CONTAINER_MARKER}: not the RunHQ Community image` };
  if (st.isSymlink || !st.isFile) return { boundary: false, inContainer: true, reason: `${COMMUNITY_CONTAINER_MARKER} is not a regular file` };
  // The marker is an image-build declaration: root-owned and writable only by
  // root, so a non-root server (the official image runs it as one) cannot
  // forge it. A ROOT server could — but a root server already controls the
  // container, so there is no boundary left to protect from it.
  if (st.uid !== 0) return { boundary: false, inContainer: true, reason: `${COMMUNITY_CONTAINER_MARKER} is not owned by root` };
  // eslint-disable-next-line no-bitwise
  if (st.mode & 0o022) return { boundary: false, inContainer: true, reason: `${COMMUNITY_CONTAINER_MARKER} is group/other writable` };

  let marker: unknown;
  try {
    marker = JSON.parse(io.readFile(COMMUNITY_CONTAINER_MARKER) ?? '');
  } catch {
    return { boundary: false, inContainer: true, reason: `${COMMUNITY_CONTAINER_MARKER} is not valid JSON` };
  }
  const m = marker as { edition?: unknown; boundary?: unknown };
  if (m?.edition !== 'community' || m?.boundary !== 'container') {
    return { boundary: false, inContainer: true, reason: `${COMMUNITY_CONTAINER_MARKER} does not declare a Community container boundary` };
  }

  const socket = HOST_CONTROL_SOCKETS.find((s) => io.exists(s));
  if (socket) {
    return { boundary: false, inContainer: true, reason: `${socket} is mounted: the container can control its host, so it is no boundary` };
  }
  return { boundary: true, runtime };
}
