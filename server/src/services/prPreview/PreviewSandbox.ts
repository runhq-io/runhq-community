/**
 * PreviewSandbox — argv builder + network-namespace provisioning for PR-preview FS confinement.
 *
 * Produces the `ip netns exec <ns> bwrap <fs-args> -- bash -lc '<inner>'`
 * invocation that runs a dev-server command inside:
 *   - a pre-provisioned network namespace (deny-by-default egress), and
 *   - bubblewrap FS confinement (worktree + dataDir rw; system dirs ro;
 *     host secrets invisible via --clearenv).
 *
 * Provisioning (`provision`) and teardown (`teardown`) translate the exact
 * command sequences of the validated preview-sandbox recipe.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { AllowlistProxy } from './AllowlistProxy.js';

const execFileAsync = promisify(execFile);

// ─── Injectable exec primitive ────────────────────────────────────────────────

/** Injectable executor: runs a single command with args, resolves on exit-0. */
export type ExecFn = (cmd: string, args: string[]) => Promise<void>;

const defaultExec: ExecFn = async (cmd, args) => {
  await execFileAsync(cmd, args);
};

// ─── SandboxSpec ─────────────────────────────────────────────────────────────

export interface SandboxSpec {
  /** Stable job identifier, used to derive the netns name and subnet. */
  jobId: string;
  /** Absolute path to the git worktree for this preview (mounted rw at /work). */
  worktreePath: string;
  /** Absolute path to the per-preview scratch data directory (mounted rw at /data). */
  dataDir: string;
  /** TCP port the dev server should listen on. */
  port: number;
  /** Pre-provisioned network namespace name (e.g. `preview_job_abc`). */
  netns: string;
  /** Opaque preview identifier injected as PREVIEW_ID env var. */
  previewId: string;
  /**
   * URL of the per-preview AllowlistProxy bound on the host veth IP.
   * Injected as HTTPS_PROXY / HTTP_PROXY so all outbound traffic routes
   * through the proxy's allowlist — a preview that ignores the proxy simply
   * cannot connect (deny-by-default network namespace).
   *
   * Added here (not in the original brief's SandboxSpec) because the
   * validated recipe requires these env
   * vars to be set inside the sandbox.  Omitting them would silently break
   * egress for any preview that respects standard proxy env vars.
   */
  proxyUrl: string;
}

// ─── Pure helpers ─────────────────────────────────────────────────────────────

/**
 * Returns the deterministic network-namespace name for a job.
 * Sanitises the jobId to `[a-zA-Z0-9_]` so the result is valid for `ip netns`.
 */
export function netnsName(jobId: string): string {
  return `preview_${jobId.replace(/[^a-zA-Z0-9_]/g, '_')}`;
}

/**
 * Subnet allocation range: 1..254 (255 × /30 subnets = 10.200.1.0/30 .. 10.200.254.0/30).
 * Using 1-based so we never produce 10.200.0.x which looks like a network address.
 */
const SUBNET_RANGE = 254;

/**
 * A simple, deterministic djb2-style hash — fast, no dependencies.
 */
function hashJobId(jobId: string): number {
  let h = 5381;
  for (let i = 0; i < jobId.length; i++) {
    h = ((h << 5) + h) ^ jobId.charCodeAt(i);
    h = h >>> 0; // keep as unsigned 32-bit
  }
  return h;
}

/**
 * Returns the deterministic /30 subnet allocation for a job.
 *
 * Layout: `10.200.<n>.0/30`
 *   HOST_IP = `10.200.<n>.1`  (bound on the host veth interface)
 *   NS_IP   = `10.200.<n>.2`  (inside the network namespace)
 *
 * Veth interface names are capped at 15 chars (kernel limit); derived from `<n>`:
 *   `vh_<n>` (host side) and `vn_<n>` (namespace side).
 *
 * PROXY_PORT is also derived from `<n>` so it is unique per preview and
 * consistent with the proxyUrl embedded in the SandboxSpec.
 */
export function subnetFor(jobId: string): {
  n: number;
  hostIp: string;
  nsIp: string;
  subnet: string;
  vethHost: string;
  vethNs: string;
  proxyPort: number;
} {
  const n = (hashJobId(jobId) % SUBNET_RANGE) + 1; // 1..254
  const hostIp = `10.200.${n}.1`;
  const nsIp = `10.200.${n}.2`;
  const subnet = `10.200.${n}.0/30`;
  const vethHost = `vh_${n}`;  // e.g. "vh_42"  — always ≤ 8 chars, well within 15
  const vethNs = `vn_${n}`;   // e.g. "vn_42"
  const proxyPort = 18000 + n; // 18001..18254 — well outside common service ports

  return { n, hostIp, nsIp, subnet, vethHost, vethNs, proxyPort };
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

/**
 * Runs a single networking step and swallows "already exists" / "not found" errors
 * so that `provision` and `teardown` are idempotent, mirroring WorktreeManager.delete.
 */
async function tryRun(run: ExecFn, cmd: string, args: string[]): Promise<void> {
  try {
    await run(cmd, args);
  } catch {
    // ignore — step is best-effort / idempotent
  }
}

/** Active proxies keyed by jobId — module-level so teardown can close them. */
const activeProxies = new Map<string, AllowlistProxy>();

/**
 * Provisions the network namespace and veth pair for a preview, then starts the
 * AllowlistProxy.  Translates the exact "Provision" section of the
 * preview-sandbox recipe verbatim.
 *
 * Steps:
 *  1. ip netns add <NS>
 *  2. ip link add <VH> type veth peer name <VN>
 *  3. ip link set <VN> netns <NS>
 *  4. ip addr add <HOST_IP>/30 dev <VH>; ip link set <VH> up
 *  5. ip netns exec <NS> ip addr add <NS_IP>/30 dev <VN>
 *  6. ip netns exec <NS> ip link set <VN> up
 *  7. ip netns exec <NS> ip link set lo up
 *  8. ip netns exec <NS> ip route add default via <HOST_IP>
 *  9. iptables  -A FORWARD -s <SUBNET> -j DROP
 * 10. ip6tables -A FORWARD -s <SUBNET> -j DROP
 * 11. Start AllowlistProxy on HOST_IP:PROXY_PORT
 *
 * Every step is wrapped in try/catch so re-provisioning an existing sandbox
 * (e.g. after a restart) does not fail.
 *
 * @returns `{ proxy }` — the running AllowlistProxy instance.
 */
export async function provision(
  spec: SandboxSpec,
  allow: string[],
  run: ExecFn = defaultExec,
): Promise<{ proxy: AllowlistProxy }> {
  const { hostIp, nsIp, subnet, vethHost, vethNs, proxyPort } = subnetFor(spec.jobId);
  const ns = spec.netns;

  // 1. Create network namespace (idempotent: an "already exists" error is fine).
  await tryRun(run, 'ip', ['netns', 'add', ns]);

  // 1b. Fail CLOSED if the namespace isn't actually there. `ip netns add` can
  // fail for real reasons (missing CAP_SYS_ADMIN, no /var/run/netns, a read-only
  // mount) and tryRun swallows those errors for idempotency — so without this
  // check we would silently continue and hand the caller an
  // `ip netns exec <ns> …` command targeting a namespace that does not exist.
  // That surfaces much later as the opaque "Cannot open network namespace"
  // error inside the preview terminal. Running a no-op inside the namespace
  // throws iff it is missing/unusable, turning a broken-but-"successful"
  // provision into a clean, reported failure (PreviewSlotService.fail →
  // status=failed; the dev-server command is never written to the PTY).
  await run('ip', ['netns', 'exec', ns, 'true']);

  // 2. Create veth pair
  await tryRun(run, 'ip', ['link', 'add', vethHost, 'type', 'veth', 'peer', 'name', vethNs]);

  // 3. Move namespace-side veth into the netns
  await tryRun(run, 'ip', ['link', 'set', vethNs, 'netns', ns]);

  // 4a. Assign host IP to the host-side veth
  await tryRun(run, 'ip', ['addr', 'add', `${hostIp}/30`, 'dev', vethHost]);

  // 4b. Bring host-side veth up
  await tryRun(run, 'ip', ['link', 'set', vethHost, 'up']);

  // 5. Assign namespace IP to the namespace-side veth (inside the netns)
  await tryRun(run, 'ip', ['netns', 'exec', ns, 'ip', 'addr', 'add', `${nsIp}/30`, 'dev', vethNs]);

  // 6. Bring namespace-side veth up
  await tryRun(run, 'ip', ['netns', 'exec', ns, 'ip', 'link', 'set', vethNs, 'up']);

  // 7. Bring loopback up inside the netns
  await tryRun(run, 'ip', ['netns', 'exec', ns, 'ip', 'link', 'set', 'lo', 'up']);

  // 8. Default route inside the netns — all traffic goes to the host via the veth
  await tryRun(run, 'ip', ['netns', 'exec', ns, 'ip', 'route', 'add', 'default', 'via', hostIp]);

  // 9. Belt-and-suspenders: DROP forwarded packets from this subnet (no NAT/masquerade)
  await tryRun(run, 'iptables', ['-A', 'FORWARD', '-s', subnet, '-j', 'DROP']);

  // 10. Same for IPv6 (belt-and-suspenders)
  await tryRun(run, 'ip6tables', ['-A', 'FORWARD', '-s', subnet, '-j', 'DROP']);

  // 11. Start the AllowlistProxy on the host veth IP
  const proxy = new AllowlistProxy({ allow });
  await proxy.listen(hostIp, proxyPort);

  activeProxies.set(spec.jobId, proxy);

  return { proxy };
}

/**
 * Tears down the network namespace, veth pair, and firewall rules created by
 * `provision`, then closes the AllowlistProxy.  Translates the exact "Teardown"
 * section of the preview-sandbox recipe verbatim.
 *
 * All steps are best-effort (errors are swallowed) so partial teardown never
 * throws.
 *
 * Steps (in order — proxy closed first, then OS resources freed):
 *  1. Close AllowlistProxy
 *  2. ip netns del <NS>        (also destroys the namespace-side veth automatically)
 *  3. ip link del <VH>         (clean up host-side veth if still present)
 *  4. iptables  -D FORWARD -s <SUBNET> -j DROP
 *  5. ip6tables -D FORWARD -s <SUBNET> -j DROP
 */
export async function teardown(
  spec: SandboxSpec,
  run: ExecFn = defaultExec,
): Promise<void> {
  const { subnet, vethHost } = subnetFor(spec.jobId);
  const ns = spec.netns;

  // 1. Stop the proxy (best-effort)
  const proxy = activeProxies.get(spec.jobId);
  if (proxy) {
    try {
      await proxy.close();
    } catch {
      // ignore
    }
    activeProxies.delete(spec.jobId);
  }

  // 2. Delete network namespace (kernel also removes the vn_<n> veth inside)
  await tryRun(run, 'ip', ['netns', 'del', ns]);

  // 3. Remove host-side veth (may already be gone if netns del cleaned it up)
  await tryRun(run, 'ip', ['link', 'del', vethHost]);

  // 4. Remove iptables DROP rule for this subnet
  await tryRun(run, 'iptables', ['-D', 'FORWARD', '-s', subnet, '-j', 'DROP']);

  // 5. Remove ip6tables DROP rule for this subnet
  await tryRun(run, 'ip6tables', ['-D', 'FORWARD', '-s', subnet, '-j', 'DROP']);
}

// ─── wrapCommand ─────────────────────────────────────────────────────────────

/**
 * Builds the full argv to run `command` inside the sandbox.
 *
 * The returned `{ exec, args }` should be passed directly to `spawn(exec, args)`
 * by the caller — this function performs no I/O.
 *
 * Argv structure (mirrors the validated preview-sandbox recipe):
 *   ip netns exec <netns> bwrap \
 *     --ro-bind /usr /usr ... (system dirs, ro) \
 *     --bind <worktreePath> /work --bind <dataDir> /data \
 *     --die-with-parent --unshare-pid --unshare-ipc --unshare-uts \
 *     --clearenv \
 *     --setenv HOME /work --setenv PATH ... \
 *     --setenv PORT <port> --setenv PREVIEW_ID <id> --setenv RUNHQ_PREVIEW 1 \
 *     --setenv HTTPS_PROXY <proxyUrl> --setenv HTTP_PROXY <proxyUrl> \
 *     --chdir /work \
 *     -- /bin/bash -lc 'export PORT=<port>; <command>'
 *
 * Key design decisions:
 * - NO `--unshare-net` — the network namespace is already supplied by `ip netns exec`.
 * - `--clearenv` strips all host secrets; only an explicit allowlist is re-injected.
 * - PORT is set BOTH as a bwrap `--setenv` (for subprocesses that read env directly)
 *   AND prepended to the inner bash command (for shells that only see exports).
 */
export function wrapCommand(
  spec: SandboxSpec,
  command: string,
): { exec: string; args: string[] } {
  const inner = `export PORT=${spec.port}; ${command}`;

  const bwrapArgs: string[] = [
    // --- Filesystem layout ---
    '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind-try', '/usr/local/bin', '/usr/local/bin',
    '--ro-bind', '/etc/ssl', '/etc/ssl',
    '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    // rw mounts: only the worktree and per-preview scratch dir
    '--bind', spec.worktreePath, '/work',
    '--bind', spec.dataDir, '/data',

    // --- Isolation flags ---
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    // NOTE: do NOT --unshare-net — network namespace is supplied by `ip netns exec`

    // --- Environment: clear everything, then re-inject only safe vars ---
    '--clearenv',
    '--setenv', 'HOME', '/work',
    '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
    '--setenv', 'PORT', String(spec.port),
    '--setenv', 'PREVIEW_ID', spec.previewId,
    '--setenv', 'RUNHQ_PREVIEW', '1',
    // Proxy env vars route outbound traffic through the AllowlistProxy.
    // A preview that ignores these simply cannot connect (deny-by-default).
    '--setenv', 'HTTPS_PROXY', spec.proxyUrl,
    '--setenv', 'HTTP_PROXY', spec.proxyUrl,
    // lowercase variants too — curl and some tools honor only these.
    '--setenv', 'https_proxy', spec.proxyUrl,
    '--setenv', 'http_proxy', spec.proxyUrl,

    '--chdir', '/work',

    // --- Command ---
    '--',
    '/bin/bash', '-lc', inner,
  ];

  return {
    exec: 'ip',
    args: ['netns', 'exec', spec.netns, 'bwrap', ...bwrapArgs],
  };
}
