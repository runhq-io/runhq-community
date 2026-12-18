/**
 * Server configuration loaded from environment variables
 */

import * as os from 'os';
import dotenv from 'dotenv';

/**
 * How people sign in to this server.
 *   none   development only: no sign-in, loopback only (auth/localOnlyGuard.ts)
 *   token  one static bearer token (STATIC_TOKEN)
 *   cloud  RunHQ Cloud: BE-minted session JWTs (auth/index.ts CloudAuth)
 *   local  RunHQ Community: accounts in this server's own database (auth/local/)
 */
export type AuthMode = 'none' | 'token' | 'cloud' | 'local';
import { AUDIT_ENGINE_KINDS, type AuditEngineKind } from '@runhq/server-protocol';
export type { AuditEngineKind };
import path from 'path';
import { fileURLToPath } from 'url';
import { isLoopbackHostname } from './auth/localOnlyGuard.js';
import { CLOUD_PROJECT_BASE_DIR } from './config/paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env - in development, check multiple locations for convenience
dotenv.config({ path: path.resolve(__dirname, '../.env'), override: true });

/**
 * Get the default data directory based on platform
 * - Windows: %LOCALAPPDATA%/runhq-server
 * - macOS: ~/Library/Application Support/runhq-server
 * - Linux: ~/.local/share/runhq-server
 */
function getDefaultDataDir(): string {
  const platform = process.platform;
  const home = os.homedir();

  if (platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'runhq-server');
  } else if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'runhq-server');
  } else {
    // Linux and others
    return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'runhq-server');
  }
}

export interface Config {
  // Server
  port: number;
  host: string;

  // Server identity
  serverId: string;
  serverName: string | null;

  // Authentication
  authMode: AuthMode;
  staticToken: string | null;
  cloudApiUrl: string | null;
  serverToken: string | null;  // Token to register with cloud (wst_xxx)
  serverSessionPublicKey: string | null;  // Ed25519 public key (PEM, SPKI) for verifying EdDSA-signed session tokens
  /**
   * Unix seconds. Session JWTs issued (`iat`) before this are refused even
   * though they verify. Set by the cloud API on the machine when the server
   * changes hands (ownership transfer) so the previous owner's still-valid
   * session cannot reconnect; every other member simply re-mints.
   */
  sessionNotBefore?: number | null;
  /** `AUTH_MODE=local` only (edition/community/accounts/README.md): how the server is reached and served. */
  local?: LocalAuthConfig;

  // Database
  databasePath: string;

  // Data directory (for agent data, etc.)
  dataDir: string;

  // API Service (forwards to Claude)
  apiUrl: string | null;

  // Direct Anthropic API key (used as fallback when apiUrl/cloudApiUrl not available)
  anthropicApiKey: string | null;

  // Public URL (for external services to reach back, e.g. Vapi)
  publicUrl: string | null;

  // Preview subdomain routing (e.g. "preview.example.com" → *.preview.example.com). PREVIEW_DOMAIN, else the
  // edition's default (LoadConfigOptions.defaultPreviewDomain; Community on this computer: `localhost`).
  previewDomain: string | null;
  /**
   * Where new projects' folders are made (`PROJECT_BASE_DIR`, else the edition's default: the cloud workspace's
   * `/app/data/home`, Community's `<DATA_DIR>/projects`). config/paths.ts `getProjectBaseDir` reads it.
   */
  projectBaseDir?: string;
  /**
   * Where Isolate jobs keeps this boot's taint record and process baseline: a root-only dir
   * on a tmpfs that a reboot clears. Absent: DEFAULT_TAINT_DIR (/run/runhq-isolation). Env RUNHQ_ISOLATION_RUN_DIR
   * (the test suite points it at a temp dir, so a test booting the server never touches the machine's own record).
   */
  isolationRunDir?: string;

  // URL of the user-facing RunHQ client app, used by the preview proxy
  // to redirect to the gateway page on auth/readiness failures
  // (e.g. "https://app.example.com"). Distinct from CLOUD_API_URL which
  // points to the backend API. When null, the proxy
  // falls through to the original 401/502 error pages.
  clientUrl: string | null;

  // Optional override for the widget.js URL injected into preview pages.
  // When set, the preview proxy builds `<script src=PREVIEW_WIDGET_JS_URL>`
  // instead of defaulting to `${cloudApiUrl}/widget.js`. Use this on dev
  // server machines to point the preview at a local/staging widget bundle
  // (e.g. http://localhost:9000/widget.js) so previewing a local site
  // exercises the local widget too — not the prod one.
  previewWidgetJsUrl: string | null;

  // Misc
  /** The build's identity (git SHA). Update detection compares this. */
  version: string;
  /** The release the build was made as — `vX.Y.Z`, or `vX.Y.Z-N-gSHA` between releases; null when unknown. */
  release?: string | null;

  /**
   * Which engine produces a PR audit's findings (the "find issues" half). This
   * is the server-wide DEFAULT; an owner can override it per server in Server
   * Settings (persisted on ServerSettings.auditEngine).
   *
   *   'auto'             — DEFAULT. Claude Code when the workspace is signed
   *                        in to it, else the API, decided per audit.
   *   'api'              — the metered Claude API call through the cloud proxy.
   *   'claude' | 'codex' — run the review through that coder CLI, headlessly.
   *                        Rides the workspace's existing CLI subscription, the
   *                        same one the "fix issues" half has always used, so an
   *                        audit costs no AI credits.
   *
   * Sourced from RUNHQ_AUDIT_ENGINE. Optional: absent means the built-in default
   * (`FALLBACK_AUDIT_ENGINE`, 'auto'), applied by `resolveDefaultAuditEngine`.
   */
  auditEngine?: AuditEngineKind;
  /**
   * Model the CLI audit engine asks for (`claude --model` / `codex --model`).
   * If unset, each CLI engine uses its built-in audit default. Set empty to
   * accept whatever the CLI defaults to. Sourced from RUNHQ_AUDIT_CLI_MODEL.
   */
  auditCliModel?: string | null;

  // Feature flags
  flags: {
    /** Enable the V1 workflow engine, routes, and boot wiring. Off by default. */
    WORKFLOWS_V1: boolean;
    /**
     * Enable the Claude Code workspace tab — a GUI chat surface backed by the
     * `claude` CLI in stream-json mode, opened alongside terminal/browser tabs.
     * Off by default; purely additive (terminal/browser tabs are unaffected).
     * Optional: absent is treated as off (additive flag — existing config
     * fixtures need not set it).
     */
    CLAUDE_CODE_TAB?: boolean;
    /**
     * The team browser: one real Chrome per workspace,
     * signed in to the team's accounts, for its jobs and members. Withdrawn
     * 2026-11-06 — off unless `RUNHQ_TEAM_BROWSER_ENABLED=true`. Off, the
     * workspace builds none of it: no Chrome, no browser token or note in a
     * job's shell, no "turn it on" requests, no routes, and `/info` says so,
     * so the client hides Server settings › Browser. Optional: absent is off.
     */
    TEAM_BROWSER?: boolean;
  };

  /**
   * Optional service auth token used as the FALLBACK for ClaudeApiService when
   * a workflow run has no per-request user token (cron, webhook, job-started).
   *
   * Chat-triggered runs always carry the user's bearer token through the engine
   * to the adapter and override this value. Without a service token configured,
   * non-user-triggered Agent nodes fail in production because ClaudeApiService
   * refuses unauthenticated calls.
   *
   * Sourced from WORKFLOWS_SERVICE_AUTH_TOKEN. Treat this like SERVER_TOKEN —
   * keep it out of logs, don't embed in client builds.
   */
  workflowsServiceAuthToken: string | null;

  /**
   * Opt-in allowlist of environment variable names that may be substituted
   * into outbound HTTP node header values via the `${NAME}` placeholder.
   *
   * Sourced from `WORKFLOW_SECRETS_ALLOWLIST` (comma-separated). Names NOT
   * in this list are left literal — preventing silent leakage of arbitrary
   * process.env state into outbound requests.
   */
  workflowSecretsAllowlist: string[];
}

/**
 * `AUTH_MODE=local` (RunHQ Community) — see edition/community/accounts/README.md.
 */
export interface LocalAuthConfig {
  /**
   * The one non-loopback name browsers may address this server by
   * (`RUNHQ_PUBLIC_HOSTNAME`, e.g. `runhq.example.com`). Every other `Host`
   * is refused (DNS rebinding); loopback names are always accepted.
   */
  publicHostname: string | null;
  /**
   * `RUNHQ_TRUST_PROXY_TLS=1`: a TLS-terminating reverse proxy (Caddy,
   * Tailscale Serve) sits in front and browsers reach `publicHostname` over
   * https. Only with an explicit `publicHostname`.
   */
  trustProxyTls: boolean;
  /** `TLS_CERT_FILE` + `TLS_KEY_FILE`: the server itself serves https. */
  tls: { certFile: string; keyFile: string } | null;
  /** The built web client served same-origin (`RUNHQ_WEB_DIST`). */
  webDist: string;
  /**
   * `RUNHQ_PUBLISHED_AT=127.0.0.1:3001`: this server runs in a container that
   * listens on all of ITS interfaces, and its port is published on the host's
   * loopback at this address only (compose: `127.0.0.1:3001:3001`). People
   * open the app here, previews use its port, and the listener needs no TLS:
   * the container's interfaces are reachable from the host alone. The operator
   * states it, as with a trusted TLS proxy; only a loopback address is taken.
   */
  publishedAt?: { host: string; port: number } | null;
}

/** Where the Community web client's build lands (`pnpm --filter client build:community` → client/dist-community). */
export const DEFAULT_WEB_DIST = path.resolve(__dirname, '../../client/dist-community');

export const LOCAL_MODE_TLS_DOCS = 'server/src/edition/community/accounts/README.md#serving-beyond-this-computer';

/**
 * Whether `AUTH_MODE=local` may listen on `host` as configured. Loopback is
 * always fine; any other bind needs TLS — served by this server, or by a
 * trusted proxy for an explicit public hostname — because a session cookie
 * and a password sent in clear text on a network are anyone's.
 * Throws with what to do instead.
 */
export function assertLocalModeListenSafety(host: string, local: LocalAuthConfig): void {
  if (local.trustProxyTls && !local.publicHostname) {
    throw new Error(
      'RUNHQ_TRUST_PROXY_TLS=1 needs RUNHQ_PUBLIC_HOSTNAME: the name your TLS proxy serves this server under. ' +
        `See ${LOCAL_MODE_TLS_DOCS}.`,
    );
  }
  if (isLoopbackHostname(host)) return;
  if (local.tls || local.trustProxyTls || local.publishedAt) return;
  throw new Error(
    `AUTH_MODE=local can't listen on HOST=${host} without TLS: passwords and session cookies would cross the network in clear text. ` +
      'Set TLS_CERT_FILE and TLS_KEY_FILE (this server serves https), or put a TLS proxy (Caddy, Tailscale Serve) in front with ' +
      `RUNHQ_TRUST_PROXY_TLS=1 and RUNHQ_PUBLIC_HOSTNAME=<its name>, or use HOST=127.0.0.1 ` +
      `(in a container whose port is published on the host's loopback only: RUNHQ_PUBLISHED_AT=127.0.0.1:<port>). See ${LOCAL_MODE_TLS_DOCS}.`,
  );
}

function loadLocalAuthConfig(): LocalAuthConfig {
  const certFile = getEnvOptional('TLS_CERT_FILE');
  const keyFile = getEnvOptional('TLS_KEY_FILE');
  if (!!certFile !== !!keyFile) {
    throw new Error('TLS_CERT_FILE and TLS_KEY_FILE go together: set both, or neither.');
  }
  const trustRaw = getEnvOptional('RUNHQ_TRUST_PROXY_TLS');
  if (trustRaw !== null && !['0', '1', 'true', 'false', ''].includes(trustRaw)) {
    throw new Error(`RUNHQ_TRUST_PROXY_TLS must be 1 or 0, got: ${JSON.stringify(trustRaw)}`);
  }
  const publicHostname = normalizePublicHostname(getEnvOptional('RUNHQ_PUBLIC_HOSTNAME'));
  return {
    publicHostname,
    trustProxyTls: trustRaw === '1' || trustRaw === 'true',
    tls: certFile && keyFile ? { certFile, keyFile } : null,
    webDist: getEnvOptional('RUNHQ_WEB_DIST') || DEFAULT_WEB_DIST,
    publishedAt: parsePublishedAt(getEnvOptional('RUNHQ_PUBLISHED_AT')),
  };
}

/** `RUNHQ_PUBLISHED_AT`: a loopback `host:port` (IPv6 in brackets); refuses anything else. */
export function parsePublishedAt(raw: string | null): { host: string; port: number } | null {
  if (raw === null || raw.trim() === '') return null;
  const m = /^(\[[0-9a-fA-F:.]+\]|[^:\s/]+):(\d{1,5})$/.exec(raw.trim());
  const port = m ? Number(m[2]) : NaN;
  if (!m || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`RUNHQ_PUBLISHED_AT must be host:port, e.g. 127.0.0.1:3001; got: ${JSON.stringify(raw)}`);
  }
  const host = m[1].toLowerCase();
  if (!isLoopbackHostname(host)) {
    throw new Error(
      `RUNHQ_PUBLISHED_AT must be a loopback address (127.0.0.1, [::1], localhost), got ${JSON.stringify(raw)}. ` +
        `Published beyond this computer the server needs TLS. See ${LOCAL_MODE_TLS_DOCS}.`,
    );
  }
  return { host, port };
}

/** A bare host name (no scheme, port, path or credentials), lower-cased without a trailing dot; refuses anything else. */
export function normalizePublicHostname(raw: string | null): string | null {
  if (raw === null || raw.trim() === '') return null;
  const value = raw.trim().toLowerCase().replace(/\.$/, '');
  let url: URL | null = null;
  try {
    url = new URL(`http://${value}/`);
  } catch {
    url = null;
  }
  if (!url || url.hostname !== value || url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`RUNHQ_PUBLIC_HOSTNAME must be a bare host name like runhq.example.com, got: ${JSON.stringify(raw)}`);
  }
  return url.hostname;
}

/**
 * `SERVER_SESSION_NOT_BEFORE` is a unix-seconds integer or absent. Anything
 * else is a deploy bug, and refusing to start is better than silently
 * accepting every session the value was meant to cut off.
 */
function parseSessionNotBefore(raw: string | null): number | null {
  if (raw === null || raw === '') return null;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`SERVER_SESSION_NOT_BEFORE must be unix seconds, got: ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

function getEnv(key: string, defaultValue?: string): string {
  const value = process.env[key];
  if (value === undefined) {
    if (defaultValue !== undefined) {
      return defaultValue;
    }
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function getEnvOptional(key: string): string | null {
  return process.env[key] ?? null;
}

function getEnvNumber(key: string, defaultValue: number): number {
  const value = process.env[key];
  if (value === undefined) {
    return defaultValue;
  }
  const num = parseInt(value, 10);
  if (isNaN(num)) {
    throw new Error(`Invalid number for environment variable ${key}: ${value}`);
  }
  return num;
}

/** What an edition's default preview domain is decided from: the resolved sign-in and listen settings. */
export interface PreviewDomainContext {
  authMode: AuthMode;
  host: string;
  local?: LocalAuthConfig;
}

export interface LoadConfigOptions {
  /** The auth mode when `AUTH_MODE` is unset: `none` for the cloud build's dev runs, `local` for RunHQ Community. */
  defaultAuthMode?: AuthMode;
  /**
   * The preview domain when `PREVIEW_DOMAIN` is unset; null for none. Absent: none (the cloud's machines are given
   * PREVIEW_DOMAIN). Community: `localhost` when served on this computer only (edition/community/previewDomain.ts).
   */
  defaultPreviewDomain?: (context: PreviewDomainContext) => string | null;
  /** Where projects' folders go when `PROJECT_BASE_DIR` is unset. Absent: the cloud workspace's `/app/data/home`. */
  defaultProjectBaseDir?: (context: { dataDir: string }) => string;
}

export function loadConfig(options: LoadConfigOptions = {}): Config {
  const authMode = getEnv('AUTH_MODE', options.defaultAuthMode ?? 'none') as AuthMode;

  // Validate auth mode
  if (!['none', 'token', 'cloud', 'local'].includes(authMode)) {
    throw new Error(`Invalid AUTH_MODE: ${authMode}. Must be 'none', 'token', 'cloud', or 'local'`);
  }

  // Fail loudly on a typo rather than falling back to the default: silently
  // running the METERED api engine when someone meant to select a CLI (or vice
  // versa) is a billing surprise, and the whole point of this setting is cost.
  // Unset stays unset: the built-in default lives in one place
  // (auditDefaults.ts), not here as well.
  const auditEngineEnv = getEnvOptional('RUNHQ_AUDIT_ENGINE');
  const auditEngine = auditEngineEnv === null ? undefined : auditEngineEnv as AuditEngineKind;
  if (auditEngine !== undefined && !AUDIT_ENGINE_KINDS.includes(auditEngine)) {
    throw new Error(
      `Invalid RUNHQ_AUDIT_ENGINE: ${auditEngine}. Must be ${AUDIT_ENGINE_KINDS.map((k) => `'${k}'`).join(', ')}`,
    );
  }

  // Validate required vars for each auth mode
  if (authMode === 'token') {
    const token = getEnvOptional('STATIC_TOKEN');
    if (!token) {
      throw new Error('STATIC_TOKEN is required when AUTH_MODE=token');
    }
  }

  if (authMode === 'cloud') {
    const cloudApiUrl = getEnvOptional('CLOUD_API_URL');
    const serverToken = getEnvOptional('SERVER_TOKEN');
    const sessionPublicKey = getEnvOptional('SERVER_SESSION_PUBLIC_KEY_PEM');
    if (!cloudApiUrl) {
      throw new Error('CLOUD_API_URL is required when AUTH_MODE=cloud');
    }
    if (!serverToken) {
      throw new Error('SERVER_TOKEN is required when AUTH_MODE=cloud');
    }
    if (!sessionPublicKey) {
      throw new Error(
        'SERVER_SESSION_PUBLIC_KEY_PEM is required when AUTH_MODE=cloud. ' +
          'Without it, session JWTs cannot be verified locally — the previous code silently fell back ' +
          'to per-request cloud-API round-trips for public endpoints while failing on internal ones. ' +
          'Set the EdDSA public key distributed by the backend.',
      );
    }
  }

  // Loopback unless asked: a server is reachable from the network only when
  // whoever runs it says so (the workspace image sets HOST=0.0.0.0 with
  // AUTH_MODE=cloud; server/Dockerfile).
  const host = getEnv('HOST', '127.0.0.1');
  // `none` gives every request owner rights (a terminal, the files, the coder
  // agents). It is for development on this computer only: never on an address
  // other computers can reach. Browsers on this computer are held off by
  // auth/localOnlyGuard.ts.
  if (authMode === 'none' && !isLoopbackHostname(host)) {
    throw new Error(
      `AUTH_MODE=none (no sign-in) can't listen on HOST=${host}: anyone who can reach that address would control this computer. ` +
        `Use HOST=127.0.0.1 for local development, or AUTH_MODE=local (accounts, with TLS) to serve other computers.`,
    );
  }
  const local = authMode === 'local' ? loadLocalAuthConfig() : undefined;
  if (local) assertLocalModeListenSafety(host, local);
  // Set (even empty, which turns previews off) wins; unset, the entry point's edition decides.
  const previewDomain = getEnvOptional('PREVIEW_DOMAIN') ?? options.defaultPreviewDomain?.({ authMode, host, local }) ?? null;

  const dataDir = getEnv('DATA_DIR', getDefaultDataDir());
  const projectBaseDir = getEnvOptional('PROJECT_BASE_DIR') || options.defaultProjectBaseDir?.({ dataDir }) || CLOUD_PROJECT_BASE_DIR;

  return {
    port: getEnvNumber('PORT', 3001),
    host,

    serverId: getEnv('SERVER_ID', 'ws_dev'),
    serverName: getEnvOptional('SERVER_NAME'),

    authMode,
    staticToken: getEnvOptional('STATIC_TOKEN'),
    cloudApiUrl: getEnvOptional('CLOUD_API_URL'),
    serverToken: getEnvOptional('SERVER_TOKEN'),
    serverSessionPublicKey: getEnvOptional('SERVER_SESSION_PUBLIC_KEY_PEM'),
    sessionNotBefore: parseSessionNotBefore(getEnvOptional('SERVER_SESSION_NOT_BEFORE')),
    ...(local ? { local } : {}),

    // In the data dir unless said otherwise: one directory holds the server's state.
    databasePath: getEnv('DATABASE_PATH', path.join(dataDir, 'server.db')),
    dataDir,
    projectBaseDir,

    apiUrl: getEnvOptional('API_URL'),
    anthropicApiKey: getEnvOptional('ANTHROPIC_API_KEY'),
    publicUrl: getEnvOptional('PUBLIC_URL'),
    previewDomain,
    ...(getEnvOptional('RUNHQ_ISOLATION_RUN_DIR') ? { isolationRunDir: getEnvOptional('RUNHQ_ISOLATION_RUN_DIR')! } : {}),
    clientUrl: getEnvOptional('CLIENT_URL'),
    previewWidgetJsUrl: getEnvOptional('PREVIEW_WIDGET_JS_URL'),

    version: getEnv('VERSION', '0.1.0'),
    release: getEnvOptional('RUNHQ_RELEASE'),

    auditEngine,
    // An explicitly-empty value means "whatever the CLI defaults to"; unset means
    // "we choose" (DEFAULT_CLAUDE_CLI_AUDIT_MODEL / DEFAULT_CODEX_CLI_AUDIT_MODEL).
    auditCliModel: getEnvOptional('RUNHQ_AUDIT_CLI_MODEL'),

    flags: {
      WORKFLOWS_V1: process.env.WORKFLOWS_V1 === 'true' || process.env.WORKFLOWS_V1 === '1',
      // On by default: the Claude Code chat tab is how the workspace is driven
      // from a phone, where a PTY is unusable. `=false` is the kill switch.
      CLAUDE_CODE_TAB: process.env.RUNHQ_CLAUDE_CODE_TAB_ENABLED !== 'false',
      // Off by default: the team browser is withdrawn for now. `=true` brings it back.
      TEAM_BROWSER: process.env.RUNHQ_TEAM_BROWSER_ENABLED === 'true',
    },

    workflowsServiceAuthToken: getEnvOptional('WORKFLOWS_SERVICE_AUTH_TOKEN'),

    workflowSecretsAllowlist:
      getEnvOptional('WORKFLOW_SECRETS_ALLOWLIST')
        ?.split(',')
        .map(s => s.trim())
        .filter(Boolean) ?? [],
  };
}

// Singleton config instance
let configInstance: Config | null = null;

export function getConfig(): Config {
  if (!configInstance) {
    configInstance = loadConfig();
  }
  return configInstance;
}

// For testing - reset config
export function resetConfig(): void {
  configInstance = null;
}

// For testing - set config directly
export function setConfig(config: Config): void {
  configInstance = config;
}
