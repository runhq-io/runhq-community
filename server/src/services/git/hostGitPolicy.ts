/**
 * Hardening policy for HOST-SIDE git — every git invocation the SERVER makes.
 *
 * ## Why
 *
 * The server runs git unsandboxed, in-process, as root (the image never switches
 * `USER`). Git reads command-EXECUTION directives out of the repository it is
 * pointed at: `core.hooksPath`, `core.fsmonitor`, `core.sshCommand`, `core.pager`,
 * `alias.*`, the `ext::` remote helper, and the commands behind arbitrary-named
 * `filter.<n>.clean` / `diff.<n>.command` / `merge.<n>.driver` drivers. Anything
 * that can write a project's `.git` can therefore get code executed as host root
 * the next time the server runs `git status` / `checkout` / `merge` / `add` there.
 *
 * `SandboxSpawnService` freezes those control files for sandbox-enabled projects
 * (the producer side). This is the consumer side, and it is NOT redundant:
 *
 *  - Producer-side freezing cannot neutralise a directive that ALREADY exists in a
 *    repo (a hostile `core.fsmonitor` committed upstream, say), nor one reached via
 *    `include.path`. These `-c` overrides do.
 *  - These `-c` overrides cannot enumerate ARBITRARY-named drivers
 *    (`filter.<anything>.clean`) — git has no glob for config keys. Producer-side
 *    freezing does, because a driver name in `.gitattributes` is inert unless its
 *    command is DEFINED IN CONFIG.
 *
 * Neither layer is complete alone; together they close the class for a directive
 * DEFINED FROM INSIDE the sandbox (which is the threat model — a hostile
 * dependency / prompt-injected agent). One residual is out of scope: an
 * arbitrary-named driver (`filter.<x>.clean`) that was ALREADY in `.git/config`
 * before the sandbox ever confined the repo — e.g. a maliciously pre-crafted repo
 * imported by the user, or planted during a sandbox-OFF→ON history (in which case
 * the server's host git already executed it while unconfined). The producer freeze
 * preserves such an existing config verbatim, and the `-c` layer can't enumerate
 * the arbitrary name — so enabling the sandbox does not RETROACTIVELY remediate a
 * pre-planted driver. It only guarantees none can be added going forward. Vetting
 * imported-repo config is a separate concern.
 *
 * ## What is deliberately NOT scrubbed
 *
 * The GLOBAL gitconfig (`~/.gitconfig`) is ours, not the project's: `entrypoint.sh`
 * writes `credential.helper=/usr/local/bin/runhq-git-credential` there, and it
 * carries the commit identity. It is bound READ-ONLY inside the sandbox, so
 * in-sandbox code can't rewrite it. Killing it (`GIT_CONFIG_GLOBAL=/dev/null`)
 * would break every push, fetch, and commit for every user. The attacker-writable
 * config is the REPO-LOCAL one, and that is what these overrides neutralise.
 */

/** Subcommands that talk to a remote and therefore need the credential helper. */
const NETWORK_SUBCOMMANDS = new Set(['fetch', 'push', 'clone', 'pull', 'ls-remote', 'remote', 'submodule']);

/** Subcommands that accept the diff-family suppression flags. */
const DIFF_SUBCOMMANDS = new Set(['diff', 'log', 'show']);

/**
 * Git's global options that take a SEPARATE value (`-c core.x=y`, `-C <path>`).
 * The value does not start with `-`, so a naive "first non-flag token" scan would
 * mistake it for the subcommand — and misclassifying a `fetch` as a local op would
 * strip its credential helper and break the push/fetch. Skip the value too.
 */
const VALUE_TAKING_GLOBALS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

/** The first non-option token — the actual subcommand. */
export function gitSubcommand(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (VALUE_TAKING_GLOBALS.has(a)) {
      i += 1; // skip its value
      continue;
    }
    if (a.startsWith('-')) continue; // a flag, or `--opt=value` (self-contained)
    return a;
  }
  return null;
}

export function isNetworkGit(args: string[]): boolean {
  const sub = gitSubcommand(args);
  return sub !== null && NETWORK_SUBCOMMANDS.has(sub);
}

/**
 * `-c` overrides prepended to EVERY host-side invocation, plus the subcommand-
 * specific suppressions. Command-line `-c` beats repo config (verified), so a
 * hostile `.git/config` directive is inert under these.
 */
export function hostGitArgs(args: string[]): string[] {
  const network = isNetworkGit(args);
  const sub = gitSubcommand(args);

  const overrides = [
    // Hooks: the headline vector. `/dev/null` is not executable, so no hook —
    // repo-local, `core.hooksPath`-redirected, or template-installed — can run.
    '-c', 'core.hooksPath=/dev/null',
    // Executed by an ordinary `git status`/`add` when set. Verified.
    '-c', 'core.fsmonitor=false',
    // We never page or open an editor; both are exec vectors when repo-set.
    '-c', 'core.pager=cat',
    '-c', 'core.editor=/bin/true',
    '-c', 'sequence.editor=/bin/true',
    '-c', 'core.askPass=/bin/false',
    // `ext::<command>` remote helpers are arbitrary code execution by design.
    '-c', 'protocol.ext.allow=never',
    // Runs a command to enumerate alternate refs.
    '-c', 'core.alternateRefsCommand=/bin/false',
    // A repo-set external diff driver.
    '-c', 'diff.external=',
    // Background maintenance can trigger hooks on its own schedule.
    '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false',
  ];

  if (network) {
    // Network ops need the GLOBAL credential helper, so we must not reset the
    // helper list. Neutralise the repo-local SSH exec vector by pinning the
    // command to plain `ssh` rather than disabling it (SSH remotes must keep
    // working).
    overrides.push('-c', 'core.sshCommand=ssh');
  } else {
    // A local op never needs a credential or a network transport. Reset the helper
    // list (a repo-local `credential.helper` is an exec vector) and hard-disable
    // SSH.
    overrides.push('-c', 'credential.helper=');
    overrides.push('-c', 'core.sshCommand=/bin/false');
  }

  // `--no-pager` must precede the subcommand.
  const out = ['--no-pager', ...overrides, ...args];

  // Suppress the .gitattributes-driven diff execution surface (textconv / external
  // diff). Only these subcommands accept the flags.
  if (sub !== null && DIFF_SUBCOMMANDS.has(sub)) {
    const at = out.indexOf(sub);
    out.splice(at + 1, 0, '--no-ext-diff', '--no-textconv');
  }

  return out;
}

/**
 * Ambient environment variables that let a caller — or a compromised parent —
 * redirect git's execution or config resolution. Stripped from every host-side
 * invocation. We keep the rest of `process.env` (notably `PATH` and `HOME`), which
 * the credential helper and the global gitconfig depend on.
 */
const SCRUBBED_ENV = [
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT',
  'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS',
  'GIT_ASKPASS', 'SSH_ASKPASS',
  'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR',
  'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_SYSTEM',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PAGER', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR',
  'GIT_PROXY_COMMAND',
];

export function hostGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of SCRUBBED_ENV) delete env[k];
  // Indexed GIT_CONFIG_KEY_<n>/GIT_CONFIG_VALUE_<n> pairs are only honoured
  // alongside GIT_CONFIG_COUNT (deleted above), but drop them anyway.
  for (const k of Object.keys(env)) {
    if (k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) delete env[k];
  }
  // Never block on an interactive credential prompt in a background server op.
  env.GIT_TERMINAL_PROMPT = '0';
  // /etc/gitconfig is not attacker-writable, but nothing here needs it.
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}
