/**
 * The argv that runs a workload as its principal. Pure: no I/O, so every shape is
 * unit tested; {@link IsolationPolicy} supplies the host facts and runs the result.
 *
 * Executed by the root server, in this order — the order is the guarantee:
 *
 *   1. join the workload CPU group and any memory scope (`echo $$ > cgroup.procs`): needs root, as today;
 *   2. hand the pty slave to the principal (`chown <uid> $(tty)`), as login(1) does, so programs that reopen their
 *      terminal by name (`script`, `tmux`, `ssh -t`) still can;
 *   3. a private `/tmp` (`unshare --mount` + `mount --bind <own tmp> /tmp`), systemd's PrivateTmp: CAP_SYS_ADMIN, so
 *      skipped where the host lacks it (the dev container) — `TMPDIR` still points at the principal's own directory;
 *   4. become the principal: `setpriv --reuid --regid --groups|--clear-groups --inh-caps=-all --bounding-set=-all
 *      --no-new-privs`. The supplementary groups are stated here, never read from `/etc/group`: a private browser job
 *      holds none (so no shared tree is writable to it, nor any of its files to anyone), a collaborative one exactly
 *      the work group. Measured on a Fly machine: `CapEff 0`, `CapBnd 0`, `NoNewPrivs 1`. **Never optional**: a
 *      host without `setpriv` gets no launch at all (the policy refuses before building this).
 *   5. as the principal: apply the workload's environment, `umask 007` and `nice`, then `exec` the workload. Every
 *      layer execs, so the workload keeps the pid the server spawned: signals, reapers and `/proc` reads aimed at the
 *      child still reach it.
 *
 * **Nothing the workload controls is interpreted while the process is root** (steps 1–4). The root part runs with a
 * fixed, minimal environment ({@link ROOT_PATH} and nothing else of the workload's): every tool is named by an
 * absolute path, so no `PATH` lookup ever happens as root (a job planting `~/.local/bin/tty` once made root run it),
 * and no `LD_PRELOAD`/`GCONV_PATH`/locale variable of the workload reaches root's dynamic loader. The workload's
 * environment travels as opaque data — shell-quoted `export` statements in `RUNHQ_WORKLOAD_ENV_<n>` variables, names
 * neither the loader nor any of the root tools reads — and is `eval`'d only by the shell setpriv starts, after the
 * drop. It stays out of every argv (`/proc/<pid>/cmdline` is world-readable where hidepid is off); `environ` is not.
 */

/** The only `PATH` the root part of a launch ever has. It is never searched: every tool is absolute. */
export const ROOT_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';

/** Prefix of the variables carrying the workload's environment past the drop (`_0`, `_1`, …). */
export const WORKLOAD_ENV_VAR = 'RUNHQ_WORKLOAD_ENV';

/**
 * The kernel limits ONE environment string to MAX_ARG_STRLEN (32 pages, 128 KiB, NUL included); the workload's
 * environment is split over as many carrier variables as it needs, each under that.
 */
const MAX_ENV_STRING = 128 * 1024 - 1;
const ENV_CHUNK_BYTES = 96 * 1024;

export interface IsolatedLaunchSpec {
  /** The account to become. */
  uid: number;
  gid: number;
  /** The supplementary groups, exactly (empty: none at all). */
  groups: readonly number[];
  /** `cgroup.procs` files to join before dropping privileges (the workload group, a memory scope). */
  joinCgroups: readonly string[];
  /** The principal's own temp dir; bound over `/tmp` when `unshare` is available. Never in a principal-writable dir. */
  tmpDir: string;
  /** Resolved host tools, absolute paths. `setpriv` and `sh` are required; the rest are layers that fail open. */
  tools: {
    sh: string;
    setpriv: string;
    unshare: string | null;
    mount: string | null;
    nice: string | null;
    chown: string | null;
    tty: string | null;
  };
  /** The workload: looked up on the workload's own PATH, after the drop. */
  command: string;
  args: readonly string[];
  /** The niceness of the workload (the server runs at 0). */
  niceness: number;
  /** The workload's environment: applied after the drop, never seen by the root part. */
  env: Readonly<Record<string, string>>;
}

export interface IsolatedLaunch {
  command: string;
  args: string[];
  /** The environment to SPAWN with (the root part's): {@link ROOT_PATH} and the opaque carriers, nothing else. */
  env: Record<string, string>;
  /** Variables of the workload's environment that a POSIX shell cannot carry (not a portable name): left out. */
  skippedEnv: string[];
}

/** A name POSIX `export` can set (the portable environment-variable charset). */
export function isPortableEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !name.startsWith(WORKLOAD_ENV_VAR);
}

/**
 * The workload's environment as `export 'K=V'` statements, packed into carrier values of at most ENV_CHUNK_BYTES
 * (a single statement over that gets a carrier of its own; one the kernel could never pass at all is refused).
 */
export function workloadEnvCarriers(env: Readonly<Record<string, string>>): { carriers: string[]; skipped: string[] } {
  const carriers: string[] = [];
  const skipped: string[] = [];
  let current = '';
  for (const [name, value] of Object.entries(env)) {
    if (!isPortableEnvName(name) || value.includes('\0')) {
      skipped.push(name);
      continue;
    }
    const statement = `export ${shellQuote(`${name}=${value}`)}\n`;
    const bytes = Buffer.byteLength(statement);
    if (bytes + WORKLOAD_ENV_VAR.length + 8 > MAX_ENV_STRING) {
      throw new Error(`The environment variable ${name} is too large to pass to a process (${bytes} bytes).`);
    }
    if (current && Buffer.byteLength(current) + bytes > ENV_CHUNK_BYTES) {
      carriers.push(current);
      current = '';
    }
    current += statement;
  }
  if (current) carriers.push(current);
  return { carriers, skipped };
}

/** POSIX single-quote a word for `sh -c`. */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * The root-side shell script. `"$@"` is the workload (positional parameters), so its arguments are never
 * re-parsed by the shell; everything else is quoted here. `envCarriers` is how many `RUNHQ_WORKLOAD_ENV_<n>` the
 * dropped shell evaluates (the root part never expands them).
 */
export function isolatedLaunchScript(spec: Omit<IsolatedLaunchSpec, 'command' | 'args' | 'env'>, envCarriers = 0): string {
  const lines: string[] = [];
  for (const procs of spec.joinCgroups) {
    lines.push(`echo $$ > ${shellQuote(procs)} 2>/dev/null`);
  }
  if (spec.tools.chown && spec.tools.tty) {
    // Only when stdin is a terminal: the chat coders' pipes have no tty to hand over. Both tools absolute: as root,
    // nothing is ever looked up on a PATH.
    lines.push(`if [ -t 0 ]; then ${shellQuote(spec.tools.chown)} ${spec.uid} "$(${shellQuote(spec.tools.tty)})" 2>/dev/null; fi`);
  }
  // What the principal's own shell runs, after the drop: its environment (eval of the carriers — as the principal,
  // so whatever they hold reaches only what it could do itself), the carriers gone, then the workload.
  const carriers = Array.from({ length: envCarriers }, (_, i) => `${WORKLOAD_ENV_VAR}_${i}`);
  const dropped = [
    'umask 007',
    ...carriers.map((v) => `eval "$${v}"`),
    ...(carriers.length ? [`unset ${carriers.join(' ')}`] : []),
    `exec ${spec.tools.nice ? `${shellQuote(spec.tools.nice)} -n ${spec.niceness} -- ` : ''}"$@"`,
  ].join('; ');
  const become = [
    shellQuote(spec.tools.setpriv),
    `--reuid=${spec.uid}`,
    `--regid=${spec.gid}`,
    spec.groups.length > 0 ? `--groups=${spec.groups.join(',')}` : '--clear-groups',
    '--inh-caps=-all',
    '--bounding-set=-all',
    '--no-new-privs',
    '--',
    shellQuote(spec.tools.sh),
    '-c',
    shellQuote(dropped),
    'sh',
    '"$@"',
  ].join(' ');
  if (spec.tools.unshare && spec.tools.mount) {
    // A private /tmp, or no launch: a failed bind would leave the workload in the machine's shared /tmp, beside every
    // other workload's files there (fail closed; the self-check's private_tmp probe is required for browser jobs).
    const inner = `${shellQuote(spec.tools.mount)} --bind ${shellQuote(spec.tmpDir)} /tmp || { echo 'runhq: could not give this workload a private /tmp' >&2; exit 126; }; exec ${become}`;
    lines.push(
      `exec ${shellQuote(spec.tools.unshare)} --mount --propagation slave -- ${shellQuote(spec.tools.sh)} -c ${shellQuote(inner)} sh "$@"`,
    );
  } else {
    lines.push(`exec ${become}`);
  }
  return lines.join('\n');
}

/**
 * `sh -c <script> sh <command> <args...>`, spawned with {@link IsolatedLaunch.env}: the workload is `"$@"` all the
 * way down, and its environment reaches only the dropped shell.
 */
export function buildIsolatedLaunch(spec: IsolatedLaunchSpec): IsolatedLaunch {
  for (const [name, tool] of Object.entries(spec.tools)) {
    if (tool !== null && !tool.startsWith('/')) throw new Error(`The isolation wrapper's ${name} must be an absolute path (got ${tool}).`);
  }
  const { carriers, skipped } = workloadEnvCarriers(spec.env);
  const env: Record<string, string> = { PATH: ROOT_PATH };
  carriers.forEach((c, i) => { env[`${WORKLOAD_ENV_VAR}_${i}`] = c; });
  return {
    command: spec.tools.sh,
    args: ['-c', isolatedLaunchScript(spec, carriers.length), 'sh', spec.command, ...spec.args],
    env,
    skippedEnv: skipped,
  };
}
