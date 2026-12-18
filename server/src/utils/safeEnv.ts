/**
 * Safe environment variable filtering for child processes.
 *
 * Server secrets (SERVER_TOKEN, FLY_API_TOKEN, TUNNEL_TOKEN, ANTHROPIC_API_KEY, etc.)
 * must never reach third-party code (MCP servers, OpenClaw, etc.).
 *
 * Two strategies:
 * - getSafeProcessEnv(): whitelist — returns only vars that child processes legitimately need.
 *   Use for MCP servers, OpenClaw, and other third-party/untrusted processes.
 * - stripServerSecrets(): blacklist — removes known server secrets from process.env.
 *   Use for terminal sessions where users need a broad environment.
 */

/** Env var prefixes/names that are safe for any child process */
const SAFE_ENV_PREFIXES = [
  'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_', 'TERM', 'COLORTERM',
  'TMPDIR', 'TMP', 'TEMP',
  'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'NPM_', 'PNPM_',
  'VITEST_', // worker-count tuning set by entrypoint.sh; not a secret
  'XDG_', 'DISPLAY', 'WAYLAND_DISPLAY',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'IS_SANDBOX',
  'HOSTNAME', 'PWD', 'OLDPWD', 'SHLVL', 'LOGNAME',
  'EDITOR', 'VISUAL', 'PAGER',
  'GIT_', // git config vars
  'SSH_AUTH_SOCK', // agent forwarding (not keys themselves)
  'RUST', 'CARGO', 'GOPATH', 'GOROOT', 'JAVA_HOME', 'PYTHON', // language runtimes
];

function isSafeEnvVar(key: string): boolean {
  return SAFE_ENV_PREFIXES.some(prefix =>
    prefix.endsWith('_') ? key.startsWith(prefix) : key === prefix
  );
}

/**
 * Whitelist-based env filtering. Returns only environment variables that
 * child processes legitimately need (PATH, HOME, LANG, runtime vars, etc.).
 * All server secrets are excluded by default.
 */
export function getSafeProcessEnv(): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && isSafeEnvVar(key)) {
      safe[key] = value;
    }
  }
  return safe;
}

/**
 * Server secrets that must never leak to user-facing processes (terminals, agents).
 * Blacklist approach — use for terminal sessions where users need a broad env.
 */
export const SERVER_SECRETS = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  // The workspace server's own listen address (the image sets HOST=0.0.0.0 for
  // it). Inherited, it made every dev server a job starts listen on all
  // interfaces, and a RunHQ server run in a job with AUTH_MODE=none an open
  // shell (config.ts now refuses that). Previews reach apps on 127.0.0.1.
  'PORT', 'HOST',
  // SERVER_SESSION_SECRET is no longer read by any code path but kept in the
  // redaction list — older Fly machines created before the Phase 2 rollout
  // may still carry the value until they pick up the image update that drops
  // it (see FlyService.updateMachineImage). Redacting it keeps the dead
  // secret out of terminal sessions in the meantime.
  'SERVER_TOKEN', 'SERVER_SESSION_SECRET', 'SERVER_SESSION_PUBLIC_KEY_PEM', 'STATIC_TOKEN',
  'CLOUD_API_URL', 'AUTH_MODE', 'SERVER_ID', 'SERVER_NAME',
  'DATABASE_PATH', 'DEPLOY_SECRET',
  'FLY_API_TOKEN', 'FLY_APP_NAME',
  'ANTHROPIC_API_KEY',
  'TUNNEL_TOKEN',
  'ALLOW_HOT_DEPLOY',
  'PREVIEW_DOMAIN',
  'SERVER_APP',
  'SERVER_MACHINE_AUTOSTOP', 'SERVER_MACHINE_AUTOSTART', 'SERVER_MIN_MACHINES_RUNNING',
] as const;

/**
 * Blacklist-based env filtering. Strips known server secrets from process.env,
 * passes everything else through. Use for terminal sessions.
 */
export function stripServerSecrets(): Record<string, string> {
  const secretSet = new Set<string>(SERVER_SECRETS);
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !secretSet.has(key)) {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Variables that make the dynamic loader (or libc, on its behalf) load code or data from a path the variable names:
 * glibc's own list of what it strips for privileged programs (`UNSECURE_ENVVARS`, sysdeps/generic/unsecvars.h —
 * TMPDIR aside, which the isolation sets itself) and every `LD_*`. Refused in what a workload or an MCP server is
 * configured with: the isolation wrapper never lets them reach a root process, and no
 * configured environment needs to preload code into the processes it starts.
 */
const LOADER_ENV_NAMES = new Set([
  'GCONV_PATH', 'GETCONF_DIR', 'GLIBC_TUNABLES', 'HOSTALIASES', 'LOCALDOMAIN', 'LOCPATH', 'MALLOC_TRACE', 'NIS_PATH',
  'NLSPATH', 'RESOLV_HOST_CONF', 'RES_OPTIONS', 'TZDIR',
]);

export function isLoaderEnvName(name: string): boolean {
  return name.startsWith('LD_') || LOADER_ENV_NAMES.has(name);
}

/** The loader variables an environment carries (see {@link isLoaderEnvName}). */
export function loaderEnvNames(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env).filter(isLoaderEnvName);
}
