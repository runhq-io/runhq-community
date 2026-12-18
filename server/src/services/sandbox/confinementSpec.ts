/**
 * The confinement of one spawn, as data — what a sandbox backend must enforce,
 * independent of HOW (bubblewrap bind mounts, a Seatbelt profile).
 *
 * The bubblewrap backend (SandboxSpawnService.buildBwrapInvocation) predates
 * this shape and expresses the same policy directly as mounts, including the
 * hardening that only mounts need (mountpoints that can't be renamed). The
 * Seatbelt backend renders THIS spec (seatbeltProfile.ts). Both are fed from
 * the same WrapInput and the same SandboxSpawnOptions, so the policy — what
 * is writable, what is read-only, what is invisible, what is immutable, which
 * network — is decided once.
 */

export type NetworkConfinement =
  /** Shares the host's network (Cloud today; Community trusted projects never get here). */
  | { mode: 'host' }
  /** No network at all. */
  | { mode: 'none' }
  /**
   * Only the egress allowlist proxy (EgressProxy.ts). `proxyUrl` carries the
   * run's proxy credential; `socketPath` is the proxy's unix socket (bwrap
   * binds it into the private network namespace and bridges a loopback port
   * to it — netBridge.ts); `tcpPort` is its loopback TCP listener (Seatbelt,
   * which has no network namespace, allows exactly this port).
   * `loopbackPorts`: the host's 127.0.0.1 ports the run reaches at the same
   * address — its project's model gateways on this machine (a local Ollama);
   * bwrap's bridge tunnels them through the proxy, whose allowlist decides.
   */
  | { mode: 'proxy'; proxyUser: string; proxyPassword: string; socketPath: string; tcpPort: number; loopbackPorts?: number[] };

/** A path that must not change: `self` = only that entry (a file, or a dir that must not be renamed/removed); `tree` = it and everything below. */
export interface ImmutablePath {
  path: string;
  scope: 'self' | 'tree';
}

export interface ConfinementSpec {
  /** Directories (or files) the process may read and write. */
  writable: string[];
  /** Directories (or files) the process may read but not write. Writable entries win inside them. */
  readOnly: string[];
  /**
   * Paths the process may neither read nor write (host credentials, the data
   * dir, `.env*` matches). `reallow` entries inside them stay reachable.
   */
  denied: string[];
  /** Deliberately exposed paths inside denied ones (a job's coder home, its session dir, RunHQ's helper bin). */
  reallow: Array<{ path: string; mode: 'ro' | 'rw' }>;
  /**
   * Paths that must not be created, modified, renamed or removed even inside
   * a writable tree — git's exec-relevant control files (`.git/config`,
   * `.git/hooks`, a linked worktree's `.git`, its gitdir's `commondir`…),
   * which a host-side git op would otherwise run unsandboxed.
   */
  immutable: ImmutablePath[];
  network: NetworkConfinement;
  /** Environment variables removed before the process starts (the server's own secrets). */
  unsetEnv: string[];
  /** Environment variables set for the process. */
  setEnv: Record<string, string>;
  cwd: string;
}
