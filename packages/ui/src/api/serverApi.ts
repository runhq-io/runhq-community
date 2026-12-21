/**
 * Browser-compatible window.server API
 *
 * This matches the exact structure of the Electron preload script,
 * allowing desktop stores/components to work unchanged in the browser.
 */

import type { EditionWire } from '../types/editionBridge';
import { platform } from '../platform';
import { appForeground } from '../platform/foreground';
import { IS_COMMUNITY } from '../edition/edition';
import { authBackend, useAuthStore } from '../stores/authStore';
import { authedFetch } from '../lib/authedFetch';
import { workspaceAccess } from './workspaceAccess';
import { cloudApiUrl as apiUrl } from './cloudApiUrl';
import { useNetworkBlockStore } from '../stores/networkBlockStore';
import {
  IP_NOT_ALLOWED,
  IP_NOT_ALLOWED_CLOSE_CODE,
  NetworkBlockedError,
  parseIpNotAllowed,
  readIpNotAllowed,
  type IpNotAllowedBody,
} from '../lib/networkBlock';
import { buildPreviewUrl, normalizePreviewUrlInput, parsePreviewPort, withQueryParam, type PreviewAddressing } from '../utils/previewUrl';
import type {
  SandboxStateDTO,
  SandboxAllowlistEntryDTO,
  SandboxScanResultDTO,
} from '../types/sandbox';
import type { WorktreeRulesStateDTO } from '../types/worktreeRules';

import type { ClaudeSessionSummary } from '../claudeCode/present';
import type { JobTranscriptArchiveResult, JobTranscriptResult } from '../claudeCode/jobTranscriptSource';
import type { ClaudeReplayOutlineResult } from '../claudeCode/conversationReplay';
import type { ComposerCommand } from '../claudeCode/composerCompletion';
import type { ClaudeApprovalDecision, ClaudeRewindRestore, ClaudeRewindResult } from '../claudeCode/approvals';
import type { ClaudeSessionSettings } from '../claudeCode/sessionSettings';
import type { ClaudeAuthStatus, ClaudeLoginMethod, ClaudeLoginPhase } from '../claudeCode/login';
import type { CodexAuthStatus, CodexLoginMethod, CodexLoginPhase } from '../claudeCode/codexLogin';

/** What every coder sign-in call answers: the CLI's status and where the flow stands. */
export interface CoderLoginResult<Status, Phase> {
  success: boolean;
  status?: Status;
  login?: Phase;
  code?: string;
  error?: string;
}

export type ClaudeLoginResult = CoderLoginResult<ClaudeAuthStatus, ClaudeLoginPhase>;
export type CodexLoginResult = CoderLoginResult<CodexAuthStatus, CodexLoginPhase>;

type AuthWs = { serverUrl: string | null; buildUrl: (p: string) => string; getHeaders: (ct?: string) => Record<string, string> };

/**
 * One shape for every coder sign-in call. `base` is the scope's prefix —
 * `/api/agents/<channel>/<coder>` for a coder chat's channel, or
 * `/api/coders/<coder>` for the server's coder agents — and `path` the route
 * under it.
 */
async function coderAuthRequest<Status, Phase>(
  ws: AuthWs,
  base: string,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<CoderLoginResult<Status, Phase>> {
  if (!ws.serverUrl) return { success: false, error: 'Not connected' };
  try {
    const res = await fetch(ws.buildUrl(`${base}/${path}`), {
      method,
      headers: ws.getHeaders(body ? 'application/json' : undefined),
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { success: false, error: data.error || `HTTP ${res.status}`, code: data.code };
    return { success: data.success !== false, status: data.status, login: data.login, error: data.error };
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

const claudeAuthRequest = (ws: AuthWs, agentId: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<ClaudeLoginResult> =>
  coderAuthRequest(ws, `/api/agents/${agentId}/claude`, method, path, body);
const codexAuthRequest = (ws: AuthWs, agentId: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<CodexLoginResult> =>
  coderAuthRequest(ws, `/api/agents/${agentId}/codex`, method, path, body);

/** The Claude sign-in calls under one scope prefix. */
function claudeLoginCalls(ws: AuthWs, base: string) {
  return {
    status: (): Promise<ClaudeLoginResult> => coderAuthRequest(ws, base, 'GET', 'login'),
    start: (method: ClaudeLoginMethod = 'claudeai'): Promise<ClaudeLoginResult> => coderAuthRequest(ws, base, 'POST', 'login/start', { method }),
    submitCode: (code: string): Promise<ClaudeLoginResult> => coderAuthRequest(ws, base, 'POST', 'login/code', { code }),
    cancel: (): Promise<ClaudeLoginResult> => coderAuthRequest(ws, base, 'POST', 'login/cancel'),
    logout: (): Promise<ClaudeLoginResult> => coderAuthRequest(ws, base, 'POST', 'logout'),
  };
}

/** The Codex sign-in calls under one scope prefix. */
function codexLoginCalls(ws: AuthWs, base: string) {
  return {
    status: (): Promise<CodexLoginResult> => coderAuthRequest(ws, base, 'GET', 'login'),
    start: (method: CodexLoginMethod = 'chatgpt', apiKey?: string): Promise<CodexLoginResult> =>
      coderAuthRequest(ws, base, 'POST', 'login/start', method === 'api-key' ? { method, apiKey } : { method }),
    cancel: (): Promise<CodexLoginResult> => coderAuthRequest(ws, base, 'POST', 'login/cancel'),
    logout: (): Promise<CodexLoginResult> => coderAuthRequest(ws, base, 'POST', 'logout'),
  };
}

export type ClaudeLoginCalls = ReturnType<typeof claudeLoginCalls>;
export type CodexLoginCalls = ReturnType<typeof codexLoginCalls>;

import type { AssistantContext, Project, DesktopBrowserDevice, DeployRecord, DeployPendingPreview, DeployEnvironmentChange, DeployTicketKind, BranchWorkState, PreviewSetupProgress, PreviewSetupResult, PreviewCoderKind, PreviewCoderKindOption, ResolvedAuditDefaults, ClientDiagnosticReport, JobCoderSwitchResult, Job, NewJobCoderChoice, NewJobCoderOptions, TaskPlacement, ActivityLogEntry, ToolId } from '@runhq/server-protocol';
import { PREVIEW_TICKET_QUERY_PARAM, type LoopbackPreviewOrigin } from '@runhq/server-protocol';
import { DICTATION_CLOUD_SOCKET_PATH, filenameFromContentDisposition, isDictationChoice, type DictationChoice, type DictationEngines, type DictationCloudEngine } from '@runhq/server-protocol';

/** GET /api/desktop-browsers: the member's own RunHQ Browser computers in this workspace. */
export interface DesktopBrowserList {
  devices: DesktopBrowserDevice[];
}

/**
 * Result of a job's open-pr request. `code` disambiguates the "not opened"
 * cases so the UI can react without parsing `error`: `needs_push` (branch has
 * unpushed work → offer the commit-&-push dialog), `empty` (no committed work
 * yet), `no_pushed_commits` (a job without an on-disk worktree, from the BE).
 */
export interface OpenPrResult {
  success: boolean;
  error?: string;
  code?: 'needs_push' | 'empty' | 'no_pushed_commits';
  workState?: BranchWorkState;
  prNumber?: number;
  url?: string;
}

/**
 * What a tier change does to the workspace's disk, as the API states it. A
 * volume can grow but never shrink, so `afterGb` is never below `currentGb`:
 * a tier whose included disk is smaller keeps the current disk (`extend` false).
 */
export interface TierChangeDisk {
  currentGb: number;
  afterGb: number;
  extend: boolean;
}

/**
 * The owner's outstanding ownership transfer for a server. Ownership does not
 * move until the recipient accepts from the emailed link; until then this is
 * what the Danger Zone shows, with a Cancel.
 */
export interface PendingOwnershipTransfer {
  id: string;
  toEmail: string;
  toName: string | null;
  createdAt: string;
  expiresAt: string;
}

/** What the recipient sees on `/transfer/accept?token=…`. */
export interface OwnershipTransferInfo {
  id: string;
  serverId: string;
  serverName: string;
  fromEmail: string;
  fromName: string | null;
  expiresAt: string;
  /** Pending and unexpired — the only state that can be accepted. */
  valid: boolean;
  status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
}

/**
 * Structured refusal from the transfer routes. `server_busy` also carries
 * `busyOp` (the lifecycle op holding the server), like every other lifecycle
 * binding.
 */
export type OwnershipTransferErrorCode =
  | 'not_found' | 'forbidden' | 'no_account' | 'self' | 'already_pending' | 'not_pending'
  | 'expired' | 'stale' | 'server_limit' | 'tier_not_allowed' | 'plan_required'
  | 'plan_has_no_team' | 'server_busy' | 'host_capacity' | 'rotation_failed' | 'not_transferable';

/**
 * Why the server refused a request, in words: the `error` of the routes'
 * `{ success: false, error }` body, else the body as text, else the status.
 * Passing the raw body on put `{"success":false,"error":"Invalid path"}` on
 * screen where `Invalid path` belongs.
 */
async function refusalReason(res: Response): Promise<string> {
  const body = await res.text().catch(() => '');
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string') {
      return (parsed as { error: string }).error;
    }
  } catch {
    // Not JSON (a proxy's error page, plain text): the text is the reason.
  }
  return body || `HTTP ${res.status}`;
}

/**
 * Test-only override for the token refresh interval. Browser test harnesses
 * set `window.__TOKEN_REFRESH_INTERVAL_MS` to make refresh fire quickly.
 * Guarded with `typeof window` so the same module loads cleanly on native
 * (where `window` is undefined). Returns `undefined` when not overridden —
 * callers `||` it with the computed interval.
 */
function tokenRefreshOverrideMs(): number | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as { __TOKEN_REFRESH_INTERVAL_MS?: number }).__TOKEN_REFRESH_INTERVAL_MS;
}

/**
 * Wall-clock ms at which a server-session token is due for replacement: 80% of
 * the way through ITS OWN lifetime (`iat` → `exp`).
 *
 * Read from the token, not from when the socket authenticated: a reconnect
 * re-authenticates with the token it already holds, which may be most of the
 * way to expiry. Restarting a full-lifetime timer there (what this used to do)
 * let the token lapse first — the socket, checked only at the handshake, stayed
 * up while every HTTP call came back `401 Invalid or expired token`.
 *
 * `null` when the token lacks either claim (static-token auth); the caller then
 * keeps the interval schedule. Decoded only to time the refresh — the workspace
 * is what verifies the token.
 */
export function tokenRefreshDueAt(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const { iat, exp } = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { iat?: unknown; exp?: unknown };
    if (typeof iat !== 'number' || typeof exp !== 'number' || exp <= iat) return null;
    return (iat + (exp - iat) * 0.8) * 1000;
  } catch {
    return null;
  }
}

/**
 * Floor on any refresh delay. A token can read as already due (machine woke
 * past its refresh time — refresh promptly), but with the client clock far
 * enough ahead of the BE's, a freshly minted token reads as due too; the floor
 * keeps that from turning into a tight refresh loop against the BE.
 */
const MIN_TOKEN_REFRESH_DELAY_MS = 60_000;

type MessageHandler = (...args: any[]) => void;
type UnsubscribeFn = () => void;

/**
 * How one connect() attempt ended. `authFailed` marks failures where the server
 * explicitly rejected the auth token (as opposed to network errors) — the
 * reconnect loop uses it to refresh the session token before retrying, without
 * matching error strings. `networkBlocked` is the workspace refusing this
 * device's IP ADDRESS (an IP allowlist): no token refresh or retry can change
 * that, so it is terminal until the user retries from the blocked screen.
 */
export interface ConnectResult {
  success: boolean;
  error?: string;
  authFailed?: boolean;
  networkBlocked?: IpNotAllowedBody;
  /**
   * A connect() to another server started before this one finished, and took
   * over (`WebSocketManager.connect`). Not a failure: nothing to report or retry.
   */
  superseded?: boolean;
}

/**
 * A request that was handed to the socket but never answered: the socket
 * closed, or no reply came in time. The server may or may not have acted on
 * it — unlike a reply carrying an error, which says it did not (or how it
 * failed). A caller whose request is not safe to repeat must not read this as
 * "it did not happen".
 */
export class RequestUnansweredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestUnansweredError';
  }
}

/** A request that never left: there was no open socket to hand it to. */
export class RequestNotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestNotSentError';
  }
}

/**
 * How long a chat send keeps asking after its answer was lost: through a
 * reconnect (backoff caps at 30s) and a slow upload of a large picture. The
 * server keeps each send's outcome well beyond this (`SEND_LEDGER_TTL_MS`).
 */
const SEND_RETRY_WINDOW_MS = 2 * 60_000;

export type ClaudeSendContent =
  | string
  | Array<{ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }>;

/** A `claude:agent_transcript` answer (see claudeCode/agentTranscript.ts). */
export interface ClaudeAgentTranscriptResult {
  success: boolean;
  events?: import('../claudeCode/reducer').ClaudeStreamEvent[];
  next?: number;
  reset?: boolean;
  trimmed?: boolean;
  found?: boolean;
  /** The session's transcript is not on file, so neither is the agent's. */
  unavailable?: boolean;
  error?: string;
}

export interface ClaudeSendResult {
  success: boolean;
  delivered?: 'process' | 'terminal' | 'chat';
  instanceId?: string;
  error?: string;
  code?: string;
  /** No answer came within the retry window: it may or may not have been delivered. */
  unconfirmed?: boolean;
}

/**
 * Send a chat message, and keep asking until the server says how it went.
 *
 * A send whose answer is lost — the socket dropped, or no reply in time while
 * a large picture uploads — may well have been delivered; reading that as
 * "not sent" gave the words back to the composer and the person sent the
 * same message twice. With a `messageId` (a UUID per message) the server
 * delivers it once however often it is asked (server:
 * claudeSessions/sendLedger), so a lost answer is asked about again under the
 * same id once the socket is back: first a probe (`recall`, no content — did
 * a send by this id arrive?) so a picture is not uploaded twice, and the
 * message itself only if nothing did. Without an id a lost answer cannot be
 * asked about, and is reported `unconfirmed` straight away.
 */
export async function sendClaudeMessage(
  transport: Pick<WebSocketManager, 'connected' | 'send' | 'whenReady'>,
  instanceId: string,
  content: ClaudeSendContent,
  { messageId }: { messageId?: string } = {},
): Promise<ClaudeSendResult> {
  if (!transport.connected) return { success: false, error: 'Not connected' };
  const message = typeof content === 'string' ? { sessionId: instanceId, text: content } : { sessionId: instanceId, content };
  const full = messageId ? { ...message, messageId } : message;
  const deadline = Date.now() + SEND_RETRY_WINDOW_MS;
  /** Some attempt left and was never answered: it may have been delivered. */
  let unanswered = false;
  let lastError = '';
  for (;;) {
    try {
      if (!unanswered || !messageId) return await transport.send<ClaudeSendResult>('claude:send', full);
      const recalled = await transport.send<ClaudeSendResult & { unrecorded?: boolean }>('claude:send', { sessionId: instanceId, messageId, recall: true });
      if (!recalled?.unrecorded) return recalled;
      // Nothing arrived under this id, so it was never delivered: send it.
      return await transport.send<ClaudeSendResult>('claude:send', full);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (err instanceof RequestUnansweredError) unanswered = true;
      // The server's own answer (an error reply), or no socket before
      // anything left: it was not delivered.
      else if (!(err instanceof RequestNotSentError) || !unanswered) return { success: false, error: lastError };
    }
    if (!messageId) return { success: false, unconfirmed: true, error: lastError };
    const left = deadline - Date.now();
    if (left <= 0 || !(await transport.whenReady(left))) return { success: false, unconfirmed: true, error: lastError };
  }
}

/**
 * How requests to the workspace prove who is asking.
 *
 * The cloud edition holds a server-session token the cloud API mints for each
 * workspace: `Authorization: Bearer`, in the socket's URL, refreshed before it
 * expires. The Community edition has no such token — the workspace server is
 * this page's own origin and its session is an HttpOnly cookie the browser
 * sends by itself; requests that change something carry the session's CSRF
 * header instead. The Community build configures that here at boot
 * (`configureCookieSession`); nothing configured is the cloud's bearer token.
 */
export interface CookieSessionCredentials {
  /** Headers every request carries (the CSRF header). */
  headers(): Record<string, string>;
}

let cookieSession: CookieSessionCredentials | null = null;

export function configureCookieSession(credentials: CookieSessionCredentials | null): void {
  cookieSession = credentials;
}

/** The workspace session is the browser's cookie (Community), not a bearer token. */
export function usesCookieSession(): boolean {
  return cookieSession !== null;
}

/**
 * The headers a request signed by the cookie session carries (the CSRF
 * header), or null when the workspace session is a bearer token.
 */
export function cookieSessionHeaders(): Record<string, string> | null {
  return cookieSession ? { ...cookieSession.headers() } : null;
}

/** A refusal known only by its close code carries no address. */
const UNDESCRIBED_IP_REFUSAL: IpNotAllowedBody = { error: IP_NOT_ALLOWED, ip: null, workspaces: [] };

// Exported for unit tests (serverApi.reconnect.test.ts); app code uses the
// module-level singleton via initServerApi().
export class WebSocketManager {
  private ws: WebSocket | null = null;
  private url: string = '';
  private token: string = '';
  private eventHandlers = new Map<string, Set<MessageHandler>>();
  private requestId = 0;
  private pendingRequests = new Map<number, { resolve: (value: any) => void; reject: (error: any) => void }>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  // Dynamic refresh interval — set from expiresIn after connect/refresh.
  // Override with window.__TOKEN_REFRESH_INTERVAL_MS for testing.
  private tokenRefreshIntervalMs: number = 20 * 60 * 60 * 1000; // 20 hours default
  private tokenExpirySeconds: number = 86400; // Track for retry logic
  private _connected = false;
  /** Open AND authenticated: a request sent now is one the server will act on. */
  private _ready = false;
  private _serverId: string | null = null;
  private _userId: string | null = null;
  private reconnectAttempt = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  // Preserved across reconnects: the local-dev proxy WS URL (desktop local servers) that the
  // initial connect() was given — without it, reconnects would target the
  // wrong endpoint and never succeed on desktop local servers.
  private wsUrlOverride: string | undefined = undefined;
  // Survives connect() nulling _serverId at the start of each attempt —
  // refreshToken() needs a server id mid-reconnect to mint a fresh session.
  private lastServerId: string | null = null;
  // The workspace refused this device's address. While set, nothing retries on
  // its own — not the backoff loop, not wake signals: the address will be
  // refused every time until the network changes, and only the user knows when
  // that is (the blocked screen's "Try again" clears the network block store).
  private networkBlocked = false;
  private unsubscribeNetworkUnblock: (() => void) | null = null;
  // A refusal frame that arrived on the current socket; its close follows.
  private pendingNetworkRefusal: IpNotAllowedBody | null = null;
  private static RECONNECT_BASE_DELAY = 2000; // 2s base, exponential backoff
  // Backoff cap — reconnect retries continue forever. A closed laptop outlasts
  // any fixed attempt budget; wake signals fast-track past the delay.
  private static RECONNECT_MAX_DELAY = 30_000;
  private static HEARTBEAT_INTERVAL_MS = 30_000;
  private static PONG_TIMEOUT_MS = 10_000;

  // Unsubscribes the person-came-back wake signal; see listenForForeground().
  private unsubscribeForeground: (() => void) | null = null;

  constructor() {
    // Recover promptly when the machine wakes from sleep or the network
    // returns: these signals fast-track a pending reconnect and liveness-probe
    // sockets that look open but died while the laptop was asleep. The other
    // wake signal, the person coming back to the app, is the host's: see
    // listenForForeground().
    //
    // Guarded on the CAPABILITY, not on the existence of `window`.
    // React Native (and the jest-expo test env that emulates it) defines
    // `window` as an alias of `globalThis`, so a `typeof window !== 'undefined'`
    // check passes there and then throws on `.addEventListener is not a
    // function` — at module load, since this class is instantiated at the
    // bottom of this file. That took out every mobile test suite at once.
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', () => this.handleWakeSignal());
    }
  }

  /**
   * Wake on the person coming back to the app — the page turning visible or
   * the window regaining focus on the web, AppState turning `active` in the
   * phone app (platform/foreground.ts). Subscribed at the first connect, not in
   * the constructor: this singleton is built at module load, before a native
   * host installs its binding with `configureAppForeground`, so a constructor
   * subscription would hold the DOM's — which never fires in React Native, and
   * a socket that died while the phone app was in the background then went
   * unnoticed for up to a heartbeat + pong timeout after it was reopened.
   * Kept for the manager's life: handleWakeSignal ignores it while there is
   * nothing to wake.
   */
  private listenForForeground(): void {
    if (this.unsubscribeForeground) return;
    this.unsubscribeForeground = appForeground().subscribe(() => this.handleWakeSignal());
  }

  get connected() { return this._connected; }

  /**
   * Resolves true once the socket is open and authenticated — at once if it
   * already is — or false if that has not happened within `timeoutMs`.
   */
  whenReady(timeoutMs: number): Promise<boolean> {
    if (this._ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { off(); resolve(false); }, timeoutMs);
      const off = this.on('server:connected', () => { clearTimeout(timer); off(); resolve(true); });
    });
  }
  get serverId() { return this._serverId; }
  get serverUrl() { return this.url; }

  // ---- /api/init prefetch -------------------------------------------------
  // The workspace's batch init only needs the HTTP credentials, which
  // connect() has before it opens the socket — so the fetch starts alongside
  // the WebSocket handshake instead of after it (measured 0.7–1.3 s of
  // handshake + auth + subscribe that the init used to wait behind). The
  // first init() call after a connect() takes the prefetched promise; any
  // later one (a reconnect's re-hydrate) fetches afresh. disconnect() aborts
  // whatever init is in flight: the previous workspace's 5 MB payload used
  // to keep downloading and parsing right through the next switch.
  private initFetcher: ((controller: AbortController) => Promise<unknown>) | null = null;
  private initPrefetch: { promise: Promise<unknown>; controller: AbortController } | null = null;
  private inFlightInits = new Set<AbortController>();

  setInitFetcher(fetcher: (controller: AbortController) => Promise<unknown>): void {
    this.initFetcher = fetcher;
  }

  private beginInitPrefetch(): void {
    if (!this.initFetcher) return;
    this.abortInits();
    const controller = new AbortController();
    const promise = this.initFetcher(controller);
    // Nobody may ever take it (auth failed, disconnected first): keep the
    // rejection from surfacing as unhandled; the taker gets the real error.
    promise.catch(() => {});
    this.initPrefetch = { promise, controller };
  }

  /** The init started by the current connect(), if it has not been consumed. */
  takeInitPrefetch(): Promise<unknown> | null {
    const pre = this.initPrefetch;
    this.initPrefetch = null;
    if (!pre) return null;
    // Taken or not, it stays abortable by disconnect() until it settles.
    this.trackInit(pre.controller, pre.promise);
    return pre.promise;
  }

  trackInit(controller: AbortController, promise: Promise<unknown>): void {
    this.inFlightInits.add(controller);
    promise.then(() => this.inFlightInits.delete(controller), () => this.inFlightInits.delete(controller));
  }

  private abortInits(): void {
    for (const c of this.inFlightInits) c.abort();
    this.inFlightInits.clear();
    this.initPrefetch?.controller.abort();
    this.initPrefetch = null;
  }
  getToken() { return this.token; }
  /** Whether requests can be signed: an address, and a bearer token or the cookie session. */
  hasSession(): boolean { return !!this.url && (cookieSession !== null || !!this.token); }
  getMachineId() { return this._machineId; }

  /** Set token expiry from session response — adjusts refresh interval before connect(). */
  setTokenExpiry(expiresInSeconds: number): void {
    if (expiresInSeconds > 0) {
      this.tokenExpirySeconds = expiresInSeconds;
      this.tokenRefreshIntervalMs = tokenRefreshOverrideMs()
        || Math.max(expiresInSeconds * 0.8 * 1000, 60_000);
    }
  }

  // Get headers for HTTP requests with optional machine routing
  getHeaders(contentType?: string): Record<string, string> {
    const headers: Record<string, string> = cookieSession
      ? { ...cookieSession.headers() }
      : { Authorization: `Bearer ${this.token}` };
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    if (this._machineId) {
      headers['fly-force-instance-id'] = this._machineId;
    }
    return headers;
  }

  // Build URL with machine routing query parameter
  // This ensures the proxy routes HTTP requests to the correct machine.
  // It also carries whatever the host's gate requires (workspaceAccess.ts):
  // every URL to the workspace is built here, so fetches, media, downloads and
  // navigations made from it all open.
  buildUrl(path: string): string {
    let url = `${this.url}${path}`;
    if (this._machineId) {
      const separator = url.includes('?') ? '&' : '?';
      url += `${separator}fly_instance_id=${encodeURIComponent(this._machineId)}`;
    }
    return workspaceAccess().authorize(url);
  }

  // Debug method to check machine routing state
  debugRouting(): { machineId: string | null; url: string } {
    return {
      machineId: this._machineId,
      url: this.url,
    };
  }

  private _machineId: string | null = null;
  /** The workspace this connection keeps access to (workspaceAccess.ts), when connect() was told. */
  private accessServerId: string | null = null;
  private connecting = false;
  private intentionalDisconnect = false;
  // Settles the in-flight connect() promise (if any) — lets disconnect() end a
  // pending attempt immediately instead of leaving callers on the 30s timeout.
  private settleConnect: ((result: ConnectResult) => void) | null = null;
  // The in-flight connect() attempt, shared by callers for the same target.
  private pendingConnect: Promise<ConnectResult> | null = null;

  /** Whether the current (or in-flight) connection is to this server. */
  private isTarget(url: string, machineId?: string, wsUrlOverride?: string): boolean {
    return this.url === url && this._machineId === (machineId || null) && this.wsUrlOverride === wsUrlOverride;
  }

  /**
   * `serverId`: the workspace this is (its cloud id). With it, whatever the
   * host's gate requires is in hand before the socket opens
   * (workspaceAccess.ts), and is kept for reconnects.
   */
  async connect(url: string, token: string, machineId?: string, wsUrlOverride?: string, serverId?: string): Promise<ConnectResult> {
    // Reset intentional disconnect flag for new connection attempts
    this.intentionalDisconnect = false;
    this.listenForForeground();

    if (serverId) {
      if (this.accessServerId && this.accessServerId !== serverId) workspaceAccess().forget(this.accessServerId);
      this.accessServerId = serverId;
      await workspaceAccess().prepare(serverId);
    }

    // A connect to ANOTHER server while one is in flight is a switch made
    // before the first server finished connecting: the newer target wins. The
    // in-flight attempt ends now as superseded (its socket is closed below,
    // before the new one opens). Waiting for it instead used to report success
    // for the OLD server's socket — the app then took the new server as
    // connected while every request went to the old one.
    if (this.connecting && !this.isTarget(url, machineId, wsUrlOverride)) {
      console.log('[WebSocket] Connect to', url, 'supersedes the attempt to', this.url);
      this.settleConnect?.({ success: false, superseded: true, error: 'Superseded by a connection to another server' });
    }

    // Prevent multiple simultaneous connections to the same target (React
    // StrictMode's double effect can cause this): share the one attempt — its
    // own outcome, so a waiter on an attempt that gets superseded hears that,
    // not the state of whatever socket came next.
    if (this.connecting && this.pendingConnect) {
      console.log('[WebSocket] Already connecting, waiting...');
      return this.pendingConnect;
    }

    // If already connected to same URL AND same machine, return success
    // Must check machineId too - different projects may use same URL but different machines
    if (this._connected && this.url === url && this._machineId === (machineId || null)) {
      // Adopt the token even though the socket stays as it is. Server-session
      // tokens are short-lived and callers re-connect with a fresh one as they
      // rotate; returning early WITHOUT taking it left `getHeaders()` handing
      // out the stale one, so the socket kept working while every HTTP request
      // came back 401 — a workspace that looks connected and is not usable.
      // An empty token means "just ensure connected", so it must not blank the
      // credential the socket authenticated with.
      if (token && token !== this.token) {
        this.token = token;
        this.startTokenRefresh();
      }
      console.log('[WebSocket] Already connected to', url, 'machine:', machineId);
      return { success: true };
    }

    // If connected but switching to different machine, disconnect first
    if (this._connected && this.url === url && this._machineId !== (machineId || null)) {
      console.log('[WebSocket] Switching machines from', this._machineId, 'to', machineId);
      await this.disconnect();
    }

    this.connecting = true;
    // A new attempt is a fresh decision to try; a refusal it meets re-enters
    // the blocked state.
    this.clearNetworkBlocked();
    this.pendingNetworkRefusal = null;

    // Declared first: settle() can run inside the executor (a WebSocket
    // constructor that throws), before `attempt` is assigned.
    let attempt: Promise<ConnectResult> | undefined;
    attempt = new Promise<ConnectResult>((resolve) => {
      this.url = url;
      this.token = token;
      this._machineId = machineId || null;
      this.wsUrlOverride = wsUrlOverride;
      this._serverId = null;
      this._userId = null;

      console.log('[WebSocket] Setting connection state:', {
        url,
        machineId: this._machineId,
        hasMachineId: !!this._machineId,
      });
      this.beginInitPrefetch();

      // Build WebSocket URL with token and optional machine routing. A cookie
      // session sends no token: the browser presents the cookie on the upgrade.
      let wsUrl = cookieSession
        ? url.replace(/^http/, 'ws') + '/ws?'
        : wsUrlOverride
          ? wsUrlOverride + (wsUrlOverride.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token)
          : url.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(token);
      if (machineId) {
        // Route to specific machine via fly_instance_id query param
        wsUrl += '&fly_instance_id=' + encodeURIComponent(machineId);
        console.log('[WebSocket] Routing to machine:', machineId);
      }
      // Pass user display name for presence (auth verifies identity, this is for display only)
      const authUser = useAuthStore.getState().user;
      const userName = authUser?.username || authUser?.name;
      if (userName) {
        wsUrl += (wsUrl.endsWith('?') ? '' : '&') + 'userName=' + encodeURIComponent(userName);
      }
      if (wsUrl.endsWith('?')) wsUrl = wsUrl.slice(0, -1);
      // The socket carries what the host's gate requires too (workspaceAccess.ts).
      wsUrl = workspaceAccess().authorize(wsUrl);

      // Timeout for auth - if no auth result in 30 seconds, fail
      let authTimeout: ReturnType<typeof setTimeout> | undefined;
      let unsubscribeAuth: (() => void) | null = null;

      // Single settle point for this attempt: resolves the promise, releases
      // the auth listener/timeout, and clears `connecting`. Also reachable
      // from disconnect() via this.settleConnect so an in-flight attempt ends
      // immediately instead of stalling callers on the auth timeout.
      const settle = (result: ConnectResult) => {
        if (this.settleConnect === settle) this.settleConnect = null;
        if (attempt && this.pendingConnect === attempt) this.pendingConnect = null;
        if (unsubscribeAuth) {
          unsubscribeAuth();
          unsubscribeAuth = null;
        }
        if (authTimeout) clearTimeout(authTimeout);
        this.connecting = false;
        resolve(result);
      };
      this.settleConnect = settle;

      try {
        // Close existing connection if any — detach handlers first to prevent
        // stale onclose from triggering reconnection after intentionalDisconnect
        // has been reset by this new connect() call. Stop the old heartbeat too:
        // a stale tick during the new socket's pre-auth window would probe,
        // miss its deadline, and tear the in-progress connection down.
        this.stopHeartbeat();
        if (this.ws) {
          this.ws.onopen = null;
          this.ws.onclose = null;
          this.ws.onerror = null;
          this.ws.onmessage = null;
          this.ws.close();
          this.ws = null;
        }
        // That socket is gone: until this one opens, nothing is connected (a
        // superseded attempt's socket may have opened already).
        this._connected = false;
        this._ready = false;
        this.ws = new WebSocket(wsUrl);

        // Set up auth result handler to resolve when authenticated
        /**
         * Drop a socket that is open but never became authenticated.
         *
         * `onopen` sets `_connected` before auth has happened, so without this
         * the app treats an unauthenticated socket as live: `connect()`'s
         * "already connected" early return reports success, every HTTP request
         * goes out and comes back 401, and nothing ever retries. Observed as a
         * workspace stuck on "Connecting…" while polling 401s forever.
         */
        const abandonUnauthenticatedSocket = () => {
          this._serverId = null;
          this._userId = null;
          const wasConnected = this._connected;
          this._connected = false;
          this._ready = false;
          this.stopHeartbeat();
          if (this.ws) {
            this.ws.onopen = null;
            this.ws.onclose = null;
            this.ws.onerror = null;
            this.ws.onmessage = null;
            this.ws.close();
            this.ws = null;
          }
          if (wasConnected) {
            this.emit('server:disconnected');
          }
        };

        const authHandler = (result: { success: boolean; error?: string; serverId?: string; network?: unknown }) => {
          if (result.success) {
            console.log('[WebSocket] Authenticated with serverId:', this._serverId);
            this.reconnectAttempt = 0; // Reset on successful connection
            this._ready = true;
            // Emit connected AFTER auth succeeds, not on WebSocket open.
            // This prevents connectionStore from setting connected=true before auth completes,
            // which was causing the connect effect to re-run and clean up prematurely.
            this.emit('server:connected');
            this.startTokenRefresh();
            this.startHeartbeat();
            settle({ success: true });
          } else if (result.error === IP_NOT_ALLOWED) {
            // The ADDRESS is refused, not the token: refreshing it and retrying
            // would be refused identically, forever. Terminal for this attempt;
            // handleMessage already reported it to the blocked screen.
            const refusal = this.pendingNetworkRefusal ?? UNDESCRIBED_IP_REFUSAL;
            abandonUnauthenticatedSocket();
            this.pendingNetworkRefusal = null;
            this.networkBlocked = true;
            settle({ success: false, error: IP_NOT_ALLOWED, networkBlocked: refusal });
          } else {
            // Auth failed: fully tear down this socket so subsequent retries
            // start cleanly. Detach handlers first so the resulting close event
            // can't double-schedule a reconnect (the caller decides whether to
            // retry based on the resolved error).
            abandonUnauthenticatedSocket();
            settle({ success: false, error: result.error || 'Authentication failed', authFailed: true });
          }
        };
        unsubscribeAuth = this.on('server:auth:result', authHandler);

        authTimeout = setTimeout(() => {
          if (this.connecting) {
            // Same teardown as an auth REJECTION. A silent handshake leaves the
            // socket open and `_connected` true otherwise, which is
            // indistinguishable to the rest of the app from a working
            // connection — and unrecoverable, since nothing retries.
            abandonUnauthenticatedSocket();
            settle({ success: false, error: 'Authentication timeout (30s) - server may be unresponsive' });
          } else if (unsubscribeAuth) {
            unsubscribeAuth();
            unsubscribeAuth = null;
          }
        }, 30000);

        this.ws.onopen = () => {
          console.log('[WebSocket] Connected (auto-auth via URL token)');
          this._connected = true;
          // Don't emit server:connected here - wait for auth to succeed first.
          // Emitting here caused connectionStore to set connected=true prematurely,
          // which triggered the ServerPage connect effect to re-run and abandon retries.
        };

        const currentWs = this.ws;
        this.ws.onclose = (event?: { code?: number }) => {
          // Ignore close events from stale sockets that were replaced by a new connect()
          if (this.ws !== null && this.ws !== currentWs) {
            console.log('[WebSocket] Ignoring stale socket close event');
            return;
          }
          console.log('[WebSocket] Disconnected');
          this.stopHeartbeat();
          const wasConnected = this._connected;
          this._connected = false;
          this._ready = false;
          this.failPendingRequests('WebSocket disconnected');
          // The workspace closed us over this device's address — a live
          // socket re-checked after a policy change, or a refusal whose frame
          // never reached us. Report it BEFORE announcing the disconnect, so
          // listeners (auto-heal) already see why the socket is down.
          const refusal = event?.code === IP_NOT_ALLOWED_CLOSE_CODE
            ? (this.pendingNetworkRefusal ?? UNDESCRIBED_IP_REFUSAL)
            : this.pendingNetworkRefusal;
          this.pendingNetworkRefusal = null;
          if (refusal) {
            this.networkBlocked = true;
            useNetworkBlockStore.getState().report(refusal);
          }
          // Settle a still-pending connect attempt (no-op if already resolved)
          // — covers servers that close the socket pre-auth without an error
          // event, which previously left the promise hanging.
          settle(refusal
            ? { success: false, error: IP_NOT_ALLOWED, networkBlocked: refusal }
            : { success: false, error: 'Connection closed' });
          this.emit('server:disconnected');
          if (this.intentionalDisconnect) return;
          // Only auto-reconnect if we were previously connected (not initial connection failure)
          if (refusal) {
            if (wasConnected) this.resumeWhenUnblocked();
          } else if (wasConnected) {
            this.scheduleReconnect();
          }
        };

        this.ws.onerror = (error) => {
          console.error('[WebSocket] Error:', error);
          this.emit('server:error', 'Connection error');
          settle({ success: false, error: 'Connection error' });
        };

        this.ws.onmessage = (event) => {
          // Any inbound traffic proves the socket is alive — clear the
          // heartbeat deadline (the server's pong is just the guaranteed
          // minimum reply when nothing else is flowing).
          this.clearPongDeadline();
          try {
            const message = JSON.parse(event.data);
            this.handleMessage(message);
          } catch (err) {
            console.error('[WebSocket] Failed to parse message:', err);
          }
        };
      } catch (err) {
        settle({ success: false, error: String(err) });
      }
    });
    // Only while it is in flight (it may have settled already, synchronously).
    if (this.connecting) this.pendingConnect = attempt;
    return attempt;
  }

  async disconnect(opts: { forgetAccess?: boolean } = {}): Promise<{ success: boolean }> {
    if (opts.forgetAccess && this.accessServerId) {
      workspaceAccess().forget(this.accessServerId);
      this.accessServerId = null;
    }
    this.intentionalDisconnect = true;
    this.reconnectAttempt = 0;
    this.clearNetworkBlocked();
    this.pendingNetworkRefusal = null;
    this.abortInits();
    // End any in-flight connect attempt now — otherwise `connecting` stays
    // true until its 30s auth timeout and blocks the next connect().
    if (this.settleConnect) {
      this.settleConnect({ success: false, error: 'Disconnected' });
    }
    this.stopTokenRefresh();
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.failPendingRequests('WebSocket disconnected');
    if (this.ws) {
      // Detach handlers before closing to prevent stale onclose from
      // triggering reconnection after a subsequent connect() resets intentionalDisconnect.
      this.ws.onopen = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }
    this._connected = false;
    this._ready = false;
    return { success: true };
  }

  async getStatus() {
    return {
      connected: this._connected,
      serverUrl: this.url || null,
      serverId: this._serverId,
      userId: this._userId,
      authenticated: this._connected,
    };
  }

  async subscribe(_channels: string[]): Promise<void> {
    // Send subscribe message directly (don't await - server responds with event, not requestId)
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'subscribe', channels: _channels }));
    }
  }

  async unsubscribe(_channels: string[]): Promise<void> {
    // Send unsubscribe message directly (don't await - server responds with event, not requestId)
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'unsubscribe', channels: _channels }));
    }
  }

  /** Send a fire-and-forget message (no response expected) */
  sendRaw(message: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  /**
   * Fetch a fresh server session token from the cloud API.
   * Uses the long-lived cloud auth token (30 days) to authenticate.
   */
  private async refreshToken(): Promise<boolean> {
    // A cookie session has no token to renew: the server keeps the session.
    if (cookieSession) return false;
    // Fall back to the last known server id: connect() nulls _serverId at the
    // start of every attempt, but mid-reconnect token refreshes still need it.
    const serverId = this._serverId ?? this.lastServerId;
    if (!serverId) return false;

    // Dynamic import to avoid circular dependency
    const { useAuthStore } = await import('../stores/authStore');
    const authState = useAuthStore.getState();
    const cloudToken = authState.token;
    if (!cloudToken) {
      console.log('[WebSocket] Token refresh skipped — no cloud token');
      return false;
    }

    try {
      const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!res.ok) {
        console.error('[WebSocket] Token refresh failed:', res.status);
        return false;
      }

      const data = await res.json() as { serverSessionToken?: string; expiresIn?: number };
      if (!data.serverSessionToken) {
        console.error('[WebSocket] Token refresh: no token in response');
        return false;
      }

      // Update refresh interval from server-provided expiry
      if (data.expiresIn && data.expiresIn > 0) {
        this.tokenExpirySeconds = data.expiresIn;
        this.tokenRefreshIntervalMs = tokenRefreshOverrideMs()
          || Math.max(data.expiresIn * 0.8 * 1000, 60_000);
      }

      this.token = data.serverSessionToken;
      console.log('[WebSocket] Token refreshed successfully');
      // Hand it to the open socket too. The workspace acts for the user with
      // the token the socket holds (the assistant's cloud reads), so a refresh
      // that only updates `this.token` leaves the server working from a
      // credential that is about to expire — and then silently failing.
      this.sendRaw({ type: 'auth:refresh', token: data.serverSessionToken });
      this.emit('server:token:refreshed', data.serverSessionToken);
      return true;
    } catch (err) {
      console.error('[WebSocket] Token refresh error:', err);
      return false;
    }
  }

  /**
   * Arm the next refresh for when the token held now is due. Idempotent —
   * re-arming recomputes from the wall clock, which is how a wake signal
   * catches a refresh whose timer slept through its time.
   */
  private startTokenRefresh(): void {
    this.stopTokenRefresh();
    if (cookieSession) return;
    const dueAt = tokenRefreshDueAt(this.token);
    const interval = tokenRefreshOverrideMs()
      || (dueAt === null ? this.tokenRefreshIntervalMs : Math.max(dueAt - Date.now(), MIN_TOKEN_REFRESH_DELAY_MS));
    this.tokenRefreshTimer = setTimeout(async () => {
      this.tokenRefreshTimer = null;
      const success = await this.refreshToken();
      if (!success) {
        // Scale retry interval: 5 min for long expiries, 10% of expiry for short ones
        const retryMs = this.tokenExpirySeconds < 1800
          ? Math.max(this.tokenExpirySeconds * 0.1 * 1000, 30_000)
          : 5 * 60 * 1000;
        console.log(`[WebSocket] Token refresh failed, retrying in ${Math.round(retryMs / 1000)}s`);
        this.tokenRefreshTimer = setTimeout(() => this.startTokenRefresh(), retryMs);
        return;
      }
      // Schedule next refresh
      this.startTokenRefresh();
    }, interval);
  }

  private stopTokenRefresh(): void {
    if (this.tokenRefreshTimer) {
      clearTimeout(this.tokenRefreshTimer);
      this.tokenRefreshTimer = null;
    }
  }

  /**
   * Stay down until the network block clears (the blocked screen's "Try
   * again" got through), then reconnect at once. Only for a socket that WAS
   * live, or a reconnect attempt: an initial connect() that is refused hands
   * the refusal to its caller, which owns that retry.
   */
  private resumeWhenUnblocked(): void {
    this.networkBlocked = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Minting a fresh session would be refused for the same address.
    this.stopTokenRefresh();
    if (this.unsubscribeNetworkUnblock) return;
    this.unsubscribeNetworkUnblock = useNetworkBlockStore.subscribe((state) => {
      if (state.block) return;
      this.clearNetworkBlocked();
      if (this.intentionalDisconnect || !this.url || this._connected) return;
      this.reconnectAttempt = 0;
      this.attemptReconnectNow();
    });
  }

  private clearNetworkBlocked(): void {
    this.networkBlocked = false;
    this.unsubscribeNetworkUnblock?.();
    this.unsubscribeNetworkUnblock = null;
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || !this.url || this.intentionalDisconnect || this.networkBlocked) return;

    this.reconnectAttempt++;
    // Exponential backoff (2s, 4s, 8s, 16s, then capped at 30s) with jitter to
    // avoid synchronized retry storms. Never gives up: a closed laptop outlasts
    // any fixed budget, and wake signals fast-track past the delay anyway.
    const base = Math.min(
      WebSocketManager.RECONNECT_BASE_DELAY * Math.pow(2, this.reconnectAttempt - 1),
      WebSocketManager.RECONNECT_MAX_DELAY
    );
    const delay = base + Math.floor(Math.random() * base * 0.25);
    console.log(`[WebSocket] Reconnect attempt ${this.reconnectAttempt} in ${delay}ms`);
    this.emit('server:reconnecting', { attempt: this.reconnectAttempt });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.attemptReconnectNow();
    }, delay);
  }

  private attemptReconnectNow(): void {
    if (!this.url || this.connecting || this.intentionalDisconnect) return;
    console.log('[WebSocket] Attempting reconnect to machine:', this._machineId);
    // With the workspace id, so access that lapsed while the machine slept is renewed first.
    this.connect(this.url, this.token, this._machineId || undefined, this.wsUrlOverride, this.accessServerId ?? undefined).then(async (result) => {
      if (result.success || this.intentionalDisconnect) return;
      if (result.networkBlocked) {
        this.resumeWhenUnblocked();
        return;
      }
      // A session token that expired while the machine was asleep fails auth
      // on every retry — refresh it before scheduling the next attempt.
      if (result.authFailed) {
        await this.refreshToken();
      }
      this.scheduleReconnect();
    });
  }

  /**
   * Called on wake-from-sleep / network-restored signals (online, and the person coming
   * back to the app: focus / visibilitychange on the web, AppState on the phone).
   * Public so tests can drive it directly.
   */
  handleWakeSignal(): void {
    if (this.intentionalDisconnect || !this.url || this.connecting || this.networkBlocked) return;
    if (!this._connected) {
      // Skip whatever remains of the backoff delay and retry right now.
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectAttempt = 0;
      this.attemptReconnectNow();
    } else {
      // The socket may have died while asleep without ever firing a close
      // event — probe it now instead of waiting for the next heartbeat tick.
      this.probeLiveness();
      // Timers do not run while the machine sleeps, so a refresh that came due
      // meanwhile is still waiting on its timer. Re-arm from the wall clock.
      // Skipped while a refresh is in flight (its callback cleared the timer).
      if (this.tokenRefreshTimer) this.startTokenRefresh();
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this.probeLiveness(), WebSocketManager.HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongDeadline();
  }

  private clearPongDeadline(): void {
    if (this.pongDeadlineTimer) {
      clearTimeout(this.pongDeadlineTimer);
      this.pongDeadlineTimer = null;
    }
  }

  /**
   * Send a ping and require SOME inbound traffic within PONG_TIMEOUT_MS — any
   * message clears the deadline (see onmessage); the server's pong is just the
   * guaranteed minimum. If nothing arrives the socket is dead: typical after
   * laptop sleep, where TCP is gone but the browser never fires a close event.
   */
  private probeLiveness(): void {
    if (!this._connected || !this.ws) return;
    if (this.pongDeadlineTimer) return; // probe already in flight
    this.sendRaw({ type: 'ping' });
    this.pongDeadlineTimer = setTimeout(() => {
      this.pongDeadlineTimer = null;
      console.log('[WebSocket] Heartbeat timeout — connection is dead, reconnecting');
      this.forceReconnect();
    }, WebSocketManager.PONG_TIMEOUT_MS);
  }

  /**
   * Tear down a socket we've determined to be dead and start the reconnect
   * loop immediately. Mirrors the onclose path — needed because a
   * dead-but-open socket never fires close on its own.
   */
  private forceReconnect(): void {
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }
    this.stopHeartbeat();
    this.connecting = false;
    const wasConnected = this._connected;
    this._connected = false;
    this._ready = false;
    this.failPendingRequests('WebSocket disconnected');
    if (wasConnected) {
      this.emit('server:disconnected');
    }
    if (!this.intentionalDisconnect) {
      this.scheduleReconnect();
    }
  }

  /** Reject all in-flight request() promises so callers don't hang until their 30s timeout. */
  private failPendingRequests(reason: string): void {
    if (this.pendingRequests.size === 0) return;
    const pending = Array.from(this.pendingRequests.values());
    this.pendingRequests.clear();
    for (const { reject } of pending) {
      reject(new RequestUnansweredError(reason));
    }
  }

  private handleMessage(message: any) {
    // Handle request responses
    if (message.requestId && this.pendingRequests.has(message.requestId)) {
      const { resolve, reject } = this.pendingRequests.get(message.requestId)!;
      this.pendingRequests.delete(message.requestId);
      if (message.error) {
        reject(new Error(message.error));
      } else {
        resolve(message.data ?? message.result);
      }
      return;
    }

    // Heartbeat reply — liveness was already noted in onmessage, nothing to emit.
    if (message.type === 'pong') {
      return;
    }

    // Handle auth result
    if (message.type === 'auth:result') {
      if (!message.success && message.error === IP_NOT_ALLOWED) {
        // Refused over this device's address — on a fresh handshake, or on a
        // live socket after the workspace's policy changed. The close (4403)
        // follows; remember what the refusal said for it.
        const refusal = parseIpNotAllowed(message.network) ?? UNDESCRIBED_IP_REFUSAL;
        this.pendingNetworkRefusal = refusal;
        useNetworkBlockStore.getState().report(refusal);
      }
      if (message.success) {
        this._serverId = message.serverId || null;
        if (this._serverId) this.lastServerId = this._serverId;
        this._userId = message.userId || null;
        console.log('[WebSocket] Authenticated, serverId:', this._serverId, 'userId:', this._userId);
      }
      this.emit('server:auth:result', message);
      return;
    }

    // Map server events to desktop event names
    const eventMap: Record<string, string> = {
      'agent:created': 'server:agent:created',
      'agent:updated': 'server:agent:updated',
      'agent:deleted': 'server:agent:deleted',
      'agent:message': 'server:agent:message',
      'agent:message_updated': 'server:agent:message_updated',
      'tool:start': 'server:tool:start',
      'tool:end': 'server:tool:end',
      'claude:thinking': 'server:claude:thinking',
      'claude:response': 'server:claude:response',
      'stream:start': 'server:stream:start',
      'stream:end': 'server:stream:end',
      'state:usage_limit': 'server:state:usage_limit',
      'terminal:data': 'server:terminal:data',
      'terminal:output': 'server:terminal:output',
      'terminal:exit': 'server:terminal:exit',
      'terminal:stateChanged': 'server:terminal:stateChanged',
      'terminal:resized': 'server:terminal:resized',
      'claude:event': 'server:claude:event',
      'category:created': 'server:category:created',
      'category:updated': 'server:category:updated',
      'category:deleted': 'server:category:deleted',
      'group:created': 'server:group:created',
      'group:updated': 'server:group:updated',
      'group:deleted': 'server:group:deleted',
      'presence:update': 'server:presence:update',
      'instance:created': 'server:instance:created',
      'instance:closed': 'server:instance:closed',
      'instance:stateChanged': 'server:instance:stateChanged',
      'monitoring:config:changed': 'server:monitoring:config:changed',
      'server_tool:used': 'server:server_tool:used',
      'channel:created': 'server:channel:created',
      'channel:updated': 'server:channel:updated',
      'channel:deleted': 'server:channel:deleted',
      'channel:agent_added': 'server:channel:agent_added',
      'channel:agent_removed': 'server:channel:agent_removed',
      'chat:message': 'server:chat:message',
      'chat:history': 'server:chat:history',
      'chat:message_updated': 'server:chat:message_updated',
      'chat:message_deleted': 'server:chat:message_deleted',
      'chat:channel_created': 'server:chat:channel_created',
      'chat:channel_updated': 'server:chat:channel_updated',
      'chat:channel_deleted': 'server:chat:channel_deleted',
      'chat:agent_typing': 'server:chat:agent_typing',
      'chat:activity': 'server:chat:activity',
      'role:created': 'server:role:created',
      'role:updated': 'server:role:updated',
      'role:deleted': 'server:role:deleted',
      'role:user_assigned': 'server:role:user_assigned',
      'role:user_unassigned': 'server:role:user_unassigned',
      'role:list': 'server:role:list',
      'role:pending_changed': 'server:role:pending_changed',
      // Redesign entity events
      'tank:created': 'server:tank:created',
      'tank:updated': 'server:tank:updated',
      'tank:deleted': 'server:tank:deleted',
      'deploy:update': 'server:deploy:update',
      'agent-entity:created': 'server:agent-entity:created',
      'agent-entity:updated': 'server:agent-entity:updated',
      'agent-entity:deleted': 'server:agent-entity:deleted',
      'todo:created': 'server:todo:created',
      'todo:updated': 'server:todo:updated',
      'todo:upvoted': 'server:todo:updated',
      'todo:deleted': 'server:todo:deleted',
      'activity:created': 'server:activity:created',
      'activity:deleted': 'server:activity:deleted',
      'job:created': 'server:job:created',
      'job:updated': 'server:job:updated',
      'job:closed': 'server:job:closed',
      'job:deleted': 'server:job:deleted',
      // PR AI-audit lifecycle (piggybacked on the 'jobs' subscription channel)
      'pr-audit:updated': 'server:pr-audit:updated',
      // PR linked to a job's branch — drives the live "PR #N" chip.
      'pr:linked': 'server:pr:linked',
      // A merge started or ended for a PR — keeps every viewer's Merge button
      // in agreement, including ones that never clicked.
      'pr-merge:change': 'server:pr-merge:change',
      // What "Merge when ready" concluded about a branch — the job header's word on it.
      'auto-merge:status': 'server:auto-merge:status',
      'branch-status:invalidated': 'server:branch-status:invalidated',
      // The local base branch followed (or failed to follow) a move on GitHub
      // that no client initiated — a push to main, a PR merged on github.com.
      'base-branch:synced': 'server:base-branch:synced',
      // A worktree's background-measured size / base divergence landed — fills
      // in the pending cells of the Git tab's worktree list.
      'worktree-metrics:updated': 'server:worktree-metrics:updated',
      // A storage survey finished (Server settings › Storage) — coarse; refetch.
      'storage:changed': 'server:storage:changed',
      // The Claude account pool moved (Server settings › Claude accounts) — coarse; refetch.
      'claude-accounts:changed': 'server:claude-accounts:changed',
      // The approval-gate queue moved (an agent asked, someone answered, one expired) — coarse; re-read.
      'agent-approvals:changed': 'server:agent-approvals:changed',
      // A member's own browser (Account settings › Remote browser, a job's Browser tab): sent to that member only.
      'remote-browser:changed': 'server:remote-browser:changed',
      'remote-browser:needs-you': 'server:remote-browser:needs-you',
      'remote-browser:screen': 'server:remote-browser:screen',
      'remote-browser:step': 'server:remote-browser:step',
      // The team browser's live view (Server settings › Browser, a job's Browser tab): frames of the tab this socket watches.
      'team-browser:screen': 'server:team-browser:screen',
      // PR-preview lifecycle transitions (preparing/starting/ready/failed/stopped).
      'pr-preview:status': 'server:pr-preview:status',
      // AI preview-command-setup progress (propose→verify→revise loop), piggybacked
      // on the 'jobs' subscription channel like pr-audit/pr-preview above.
      'preview:ai-setup:progress': 'server:preview:ai-setup:progress',
      'project:sandbox-changed': 'server:project:sandbox-changed',
      'project:worktree-rules-changed': 'server:project:worktree-rules-changed',
      // Workflow engine events (piggybacked on the 'jobs' subscription channel)
      'workflow.run.started':  'server:workflow:event',
      'workflow.step.started': 'server:workflow:event',
      'workflow.step.output':  'server:workflow:event',
      'workflow.step.tool':    'server:workflow:event',
      'workflow.step.finished':'server:workflow:event',
      'workflow.step.failed':  'server:workflow:event',
      'workflow.run.finished': 'server:workflow:event',
      // Per-channel canvas-state stream (M2). The server emits these as a
      // separate fan-out so a workflow editor can render live node states
      // without piggybacking on the per-job event stream.
      'workflow:state:event':       'server:workflow:state:event',
      'workflow:state:replay_done': 'server:workflow:state:replay_done',
      'workflow:state:lagged':      'server:workflow:state:lagged',
      // Operator cooperation primitives (M8 D20). The server emits
      // `agent:active_goal` when `set_active_goal` / `clear_active_goal`
      // tool calls succeed; clients keyed on `channelId` patch their
      // `operatorChannelStore.activeGoals[channelId]` cache.
      'agent:active_goal':          'server:agent:active_goal',
      // Agent template-editor chat (feat-agent-template-editor-chat). The
      // server emits this on the 'chat' topic whenever an agent's workflow is
      // saved by the editor meta-agent so the workflow store can invalidate
      // and re-fetch.
      'agentWorkflow:updated':      'server:agentWorkflow:updated',
      // Job workflow fork updates (job-scoped design loop / modify_workflow).
      // Clients use this to refresh the visible job graph without a reload.
      'jobWorkflow:updated':        'server:jobWorkflow:updated',
      // Cross-server notifications. The per-server WS pushes a notification
      // whenever a task on this server transitions to needs_review/done.
      // notificationsStore listens via `server:notification:new` and routes
      // through applyExternal() — no separate browser-to-BE WS connection.
      'notification:new':           'server:notification:new',
      // An agent answering a chat (chat dock). `assistant:tool_call` reaches
      // ONE socket — the one whose turn it is — and the client runs the tool.
      'assistant:message':          'server:assistant:message',
      'assistant:status':           'server:assistant:status',
      'assistant:tool_call':        'server:assistant:tool_call',
      // A turn's process, to everyone viewing the room — see `assistant.onTrace`.
      'assistant:trace':            'server:assistant:trace',
      'assistant:trace_end':        'server:assistant:trace_end',
    };

    const eventName = eventMap[message.type] || message.type;
    // Extract payload based on event type - server sends different structures:
    // instance events: { agentId, instance } - pass full message
    // agent events: { agent } or { agentId }
    // group/category events: { group/category } or { groupId/categoryId }
    // terminal events: { sessionId, data } - pass full message
    // other events: { data } or raw message
    let payload: any;
    if (message.type?.startsWith('instance:') || message.type?.startsWith('terminal:') || message.type?.startsWith('claude:') || message.type?.startsWith('chat:') || message.type?.startsWith('assistant:') || message.type?.startsWith('role:') || message.type?.startsWith('category:') || message.type?.startsWith('channel:') || message.type?.startsWith('workflow:state:') || message.type === 'agent:active_goal' || message.type === 'agentWorkflow:updated' || message.type === 'jobWorkflow:updated' || message.type === 'notification:new') {
      // Instance, terminal, chat, role, category, channel,
      // workflow:state, and workflow-updated events need the full message
      // structure (workflow:state carries `channelId`, `runId`, `seq`, `event`
      // at the top level; agentWorkflow:updated carries `agentEntityId`,
      // `version`, `channelId`; jobWorkflow:updated carries `jobId`,
      // `updatedAt`, `channelId` at the top level — the stores need all fields).
      payload = message;
    } else if (message.type === 'project:sandbox-changed') {
      // Server emits { type, projectId, state } — listeners want the full state.
      payload = message.state;
    } else if (message.type === 'project:worktree-rules-changed') {
      // Server emits { type, projectId, state } — listeners want the full state.
      payload = message.state;
    } else {
      payload = message.data || message.agent || message.group || message.todo || message.tank || message.entity || message.session || message;
    }
    this.emit(eventName, payload);
  }

  emit(event: string, ...args: any[]) {
    const handlers = this.eventHandlers.get(event);
    if (handlers) {
      // DEBUG: Log handler count for thinking/response events to trace duplicate bug
      if (event.includes('thinking') || event.includes('response')) {
        console.log(`[WS] emit ${event}: ${handlers.size} handler(s)`);
      }
      handlers.forEach(handler => handler(...args));
    }
  }

  on(event: string, handler: MessageHandler): UnsubscribeFn {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    const handlers = this.eventHandlers.get(event)!;
    handlers.add(handler);
    // DEBUG: Log when thinking/response handlers are added to trace duplicate bug
    if (event.includes('thinking') || event.includes('response')) {
      console.log(`[WS] on(${event}): added handler, total=${handlers.size}`);
    }
    return () => {
      handlers.delete(handler);
      // DEBUG: Log when handlers are removed
      if (event.includes('thinking') || event.includes('response')) {
        console.log(`[WS] off(${event}): removed handler, total=${handlers.size}`);
      }
    };
  }

  async send<T = any>(type: string, payload?: any): Promise<T> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new RequestNotSentError('WebSocket not connected'));
        return;
      }

      const requestId = ++this.requestId;
      this.pendingRequests.set(requestId, { resolve, reject });

      this.ws.send(JSON.stringify({
        type,
        requestId,
        ...payload,
      }));

      setTimeout(() => {
        if (this.pendingRequests.has(requestId)) {
          this.pendingRequests.delete(requestId);
          reject(new RequestUnansweredError('Request timeout'));
        }
      }, 30000);
    });
  }
}

/**
 * A room upload ref (`<channelId>/<filename>`, or a legacy bare `<filename>`)
 * as URL path segments — or null for anything else. Mirrors the server's
 * `resolveChatUploadPath` so a ref this refuses is one the server would have
 * refused too; the point of refusing here is that the ref never reaches a URL.
 */
export function chatUploadPath(ref: string): string | null {
  if (!ref || ref.includes('..') || ref.includes('\\')) return null;
  const m = /^(?:([A-Za-z0-9_-]+)\/)?([^/\\]+)$/.exec(ref);
  if (!m) return null;
  const [, channelId, filename] = m;
  return channelId ? `${encodeURIComponent(channelId)}/${encodeURIComponent(filename)}` : encodeURIComponent(filename);
}

const ws = new WebSocketManager();

/**
 * Initialize the server API on window.server
 * Matches the exact structure of the Electron preload script
 */
export function initServerApi() {
  const getSenderIdentity = (): { senderId?: string; senderName?: string; senderEmail?: string } => {
    const user = useAuthStore.getState().user;
    return {
      senderId: user?.id?.trim() || undefined,
      senderName: user?.name?.trim() || undefined,
      senderEmail: user?.email?.trim() || undefined,
    };
  };

  // The batch /api/init fetch itself; `init` below hands out the one
  // connect() prefetched, or runs this for a re-hydrate.
  const fetchInit = async (controller: AbortController): Promise<any> => {
    let timedOut = false;
    // Bound the batch payload. This is the largest response the client ever
    // fetches — a mature workspace sends ~10MB here (thousands of todos,
    // hundreds of channels/agents) — and it gates the entire workspace UI:
    // until it settles the shell has no project to render and shows a
    // spinner. Unbounded, a machine that accepts the WebSocket and then
    // stalls on HTTP (auto-suspend mid-flight, a restart, a wedged process)
    // leaves this promise pending forever, and the user sits on a loading
    // screen that no amount of restarting can clear. The WS request path
    // beside this one has always had a 30s timeout; this one had none.
    //
    // The budget is deliberately generous rather than tight: 10MB over a
    // slow mobile link is legitimately slow, and cutting it short would
    // break workspaces that do load today. It exists to convert "hangs
    // forever" into "fails, and the caller can recover and retry".
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 120_000);
    let res: Response;
    try {
      // The lean shape: list-shaped todos + an index, no legacy channels, no
      // system prompts — see todoStore (bodies on open, history paged).
      // `agents=ids`: agents by id only — each is a channel `unifiedChannels`
      // already carries (see `agentsFromInit`). `channels=live`: no archived
      // job's channel; JobView fetches one when that job is opened.
      res = await fetch(ws.buildUrl('/api/init?shape=lean&agents=ids&channels=live'), {
        headers: ws.getHeaders(),
        signal: controller.signal,
      });
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        if (timedOut) throw new Error('Timed out loading workspace data (120s)');
        throw err; // superseded by a disconnect — the caller's generation is over
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
    if (!res.ok) {
      // The workspace refuses this address. Its socket is told the same over
      // the handshake; whichever is heard first puts up the blocked screen.
      const refusal = await readIpNotAllowed(res);
      if (refusal) {
        useNetworkBlockStore.getState().report(refusal);
        throw new NetworkBlockedError(refusal);
      }
      throw new Error(`Failed to fetch init: ${res.status}`);
    }
    const result = await res.json();
    if (result.data?.previewDomain !== undefined) {
      (serverApi as any)._previewDomain = result.data.previewDomain;
    } else if (!(serverApi as any)._previewDomain) {
      // Fallback: try /info endpoint (works with servers that expose previewDomain there)
      try {
        const infoRes = await fetch(ws.buildUrl('/info'), { headers: ws.getHeaders() });
        if (infoRes.ok) {
          const info = await infoRes.json();
          if (info.previewDomain) (serverApi as any)._previewDomain = info.previewDomain;
          if (typeof info.previewHostExtraSuffix === 'string') {
            (serverApi as any)._previewHostExtraSuffix = info.previewHostExtraSuffix;
          }
          if (info.loopbackPreviewOrigin !== undefined) (serverApi as any)._loopbackPreviewOrigin = info.loopbackPreviewOrigin;
        }
      } catch {}
    }
    if (typeof result.data?.previewHostExtraSuffix === 'string') {
      (serverApi as any)._previewHostExtraSuffix = result.data.previewHostExtraSuffix;
    }
    // Under a loopback preview domain (Community) each port's preview is an origin of the server's own.
    if (result.data?.loopbackPreviewOrigin !== undefined) {
      (serverApi as any)._loopbackPreviewOrigin = result.data.loopbackPreviewOrigin;
    }
    return result.data;
  };

  /**
   * A signed-in member's own call to the workspace (remote browsers, RunHQ Browser computers): the workspace's
   * `{ success, data | error }` answer, or an error that says what went wrong.
   */
  const memberCall = async <T,>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> => {
    // No address yet (the connection is not up): a relative URL would ask the app's own origin, whose SPA
    // fallback answers a GET with index.html and a 200.
    if (!ws.serverUrl) throw Object.assign(new Error('Not connected to the workspace yet. Try again in a moment.'), { status: 0 });
    const res = await fetch(ws.buildUrl(`/api${path}`), {
      method,
      headers: ws.getHeaders(body === undefined ? undefined : 'application/json'),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await res.json().catch(() => null);
    if (!res.ok || result?.success !== true) {
      // Not the workspace's JSON: say what did answer, never a bare status (a 200 read as an error explains nothing).
      const type = res.headers.get('content-type');
      const message = result?.error || (result === null ? `${method} /api${path} got HTTP ${res.status}${type ? ` (${type})` : ''}, not the workspace's answer.` : `HTTP ${res.status}`);
      const err = new Error(message) as Error & { status?: number; code?: string };
      err.status = res.status;
      err.code = result?.code;
      throw err;
    }
    return result.data as T;
  };

  const serverApi = {
    // =========================================================================
    // Connection Management
    // =========================================================================
    connection: {
      get serverUrl() { return ws.serverUrl; },
      getToken: () => ws.getToken(),
      /** Whether requests can be signed (a token, or Community's cookie session): see workspaceConnection.ts. */
      hasSession: () => ws.hasSession(),
      /** Build URL with fly_instance_id query param for machine routing */
      buildUrl: (path: string) => ws.buildUrl(path),
      /** Get auth headers (with optional Content-Type) for machine-routed requests */
      getHeaders: (contentType?: string) => ws.getHeaders(contentType),
      connect: (serverUrl: string, token?: string, machineId?: string, wsUrlOverride?: string, serverId?: string) =>
        ws.connect(serverUrl, token || '', machineId, wsUrlOverride, serverId),
      // Leaving the workspace: its access is no longer kept.
      disconnect: () => ws.disconnect({ forgetAccess: true }),
      getStatus: () => ws.getStatus(),
      getMachineId: () => ws.getMachineId(),
      subscribe: (channels: string[]) => ws.subscribe(channels),
      unsubscribe: (channels: string[]) => ws.unsubscribe(channels),
      onConnected: (callback: () => void) => ws.on('server:connected', callback),
      onDisconnected: (callback: () => void) => ws.on('server:disconnected', callback),
      onError: (callback: (error: string) => void) => ws.on('server:error', callback),
      onAuthResult: (callback: (result: { success: boolean; isOwner?: boolean; error?: string }) => void) =>
        ws.on('server:auth:result', callback),
      onReconnecting: (callback: (info: { attempt: number }) => void) =>
        ws.on('server:reconnecting', callback),
      onTokenRefreshed: (callback: (newToken: string) => void) =>
        ws.on('server:token:refreshed', callback),
      /** Set token expiry from session response — adjusts refresh interval before connect(). */
      setTokenExpiry: (expiresInSeconds: number) => ws.setTokenExpiry(expiresInSeconds),
      /** Manually trigger a token refresh (for testing). Usage: window.server.connection.refreshToken() */
      refreshToken: () => (ws as any).refreshToken(),
      /**
       * Subscribe to real-time notification pushes from the connected
       * per-server WS. Used by notificationsStore to receive sub-second
       * in-app updates without a separate browser-to-BE WebSocket.
       */
      onNotificationNew: (callback: (msg: { notification: any }) => void) =>
        ws.on('server:notification:new', callback),
    },


    // =========================================================================
    // The chat dock's agent turns — answered by one of the server's own
    // agents. The conversation runs over the socket; the transcript loads
    // and clears over HTTP.
    // =========================================================================
    assistant: {
      send: (text: string, context?: any) => {
        ws.sendRaw({ type: 'assistant:send', text, context });
      },
      sendToolResult: (turnId: string, toolUseId: string, ok: boolean, result: unknown) => {
        ws.sendRaw({ type: 'assistant:tool_result', turnId, toolUseId, ok, result });
      },
      getMessages: async (limit = 50): Promise<any[]> => {
        const res = await fetch(ws.buildUrl(`/api/assistant/messages?limit=${limit}`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const json = await res.json();
        return json.data || [];
      },
      clearMessages: async (): Promise<boolean> => {
        const res = await fetch(ws.buildUrl('/api/assistant/messages'), { method: 'DELETE', headers: ws.getHeaders() });
        return res.ok;
      },
      /**
       * What an agent chat can run on: the server's own agents, one flagged
       * the default, each with whether its CLI is logged in.
       */
      listAgents: async (): Promise<any[]> => {
        const res = await fetch(ws.buildUrl('/api/assistant/agents'), { headers: ws.getHeaders() });
        const json = await res.json();
        if (!res.ok || !json.success) throw new Error(json.error || 'Failed to list agents');
        return json.data || [];
      },
      /**
       * What a turn did, after the fact (`GET /api/assistant/turns/:turnId/trace`):
       * the events the room saw live, in order, for a viewer who was not
       * there — or whose socket missed a burst. The events are the coder
       * CLI's own stream-json lines (`AssistantTraceEvent`), so the client
       * folds them with the very reducer the job "Formatted" view uses.
       * Throws on any failure, including a turn that left no trace.
       */
      getTrace: async (turnId: string): Promise<{ turnId: string; agentId: string; channelId: string; events: any[] }> => {
        const res = await fetch(ws.buildUrl(`/api/assistant/turns/${encodeURIComponent(turnId)}/trace`), { headers: ws.getHeaders() });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success || !json.data) throw new Error(json?.error || `Failed to load trace (${res.status})`);
        return json.data;
      },
      onMessage: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:assistant:message', callback),
      onStatus: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:assistant:status', callback),
      onToolCall: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:assistant:tool_call', callback),
      /** One event of a turn in flight, for every viewer of the room: `{ channelId, turnId, agentId, seq, event }`. */
      onTrace: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:assistant:trace', callback),
      /** The turn's process is over (its reply follows, or already arrived): `{ channelId, turnId }`. */
      onTraceEnd: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:assistant:trace_end', callback),
      /**
       * Every agent chat the viewer can see that is ACTIVE right now — a turn
       * running, or automations armed (`GET /api/chat/activity`) — keyed by
       * channel id; an idle chat is absent. The start a client keeps with
       * `onActivity`, re-read on every (re)connect. Throws on any failure.
       */
      getActivity: async (): Promise<Record<string, any>> => {
        const res = await fetch(ws.buildUrl('/api/chat/activity'), { headers: ws.getHeaders() });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) throw new Error(json?.error || `Failed to load chat activity (${res.status})`);
        return json.data ?? {};
      },
      /** One chat's activity changed: `{ channelId, activity }`. */
      onActivity: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:activity', callback),
    },

    // =========================================================================
    // Batch init - fetch all entities in one call
    // =========================================================================
    init: async (): Promise<{
      /**
       * With `agentIds`: only the visible agents whose channel is not in
       * `unifiedChannels`. Without (an older server): every visible agent.
       */
      agents: any[];
      /** Every agent this viewer may see, by id (absent on older servers). */
      agentIds?: string[];
      groups: any[];
      channels: any[];
      unifiedChannels?: any[];
      roles: { roles: any[]; userRoles: { userId: string; roleId: string }[] };
      myPermissions?: Record<string, boolean>;
      /** Every visible agent's live terminals and chats (see instanceStore); absent on older servers. */
      terminalInstances?: Array<{
        agentId: string;
        instanceId: string;
        modalityType: 'terminal' | 'claude-code';
        label: string;
        commandId?: string;
        createdAt: number;
        lastActivityAt: number;
        state: Record<string, unknown>;
      }>;
      /** job channel id → the terminal its coder works in, and which coder; absent on older servers. */
      coderTerminals?: Record<string, { label: string; kind: 'claude' | 'codex' }>;
    }> => {
      if (!ws.serverUrl) throw new Error('Not connected');
      const prefetched = ws.takeInitPrefetch();
      if (prefetched) return prefetched as ReturnType<typeof fetchInit>;
      const controller = new AbortController();
      const promise = fetchInit(controller);
      ws.trackInit(controller, promise);
      return promise;
    },

    // =========================================================================
    // Agents (use HTTP for CRUD with Fly.io routing, WebSocket for real-time events)
    // =========================================================================
    agents: {
      list: async (filters?: any) => {
        if (!ws.serverUrl) return [];
        const params = new URLSearchParams();
        if (filters?.serverId) params.set('serverId', filters.serverId);
        if (filters?.status) params.set('status', filters.status);
        if (filters?.groupId) params.set('groupId', filters.groupId);
        const url = ws.buildUrl(`/api/agents${params.toString() ? '?' + params : ''}`);
        const res = await fetch(url, { headers: ws.getHeaders() });
        if (!res.ok) throw new Error(`Failed to list agents: ${res.status}`);
        const result = await res.json();
        return result.data || result.agents || [];
      },
      get: async (agentId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}`), {
          headers: ws.getHeaders(),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || result.agent || null;
      },
      create: async (data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/agents'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          const errorBody = await res.json().catch(() => ({}));
          const errorMsg = errorBody.error || `HTTP ${res.status}`;
          throw new Error(errorMsg);
        }
        const result = await res.json();
        return result.data || result.agent || null;
      },
      update: async (agentId: string, data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to update agent: ${res.status}`);
        const result = await res.json();
        return result.data || result.agent || null;
      },
      delete: async (agentId: string) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        return res.ok;
      },
      start: async (agentId: string, prompt?: string, image?: string) => {
        if (!ws.serverUrl) return null;
        const senderIdentity = getSenderIdentity();
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/start`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ prompt, image, ...senderIdentity }),
        });
        if (!res.ok) throw new Error(`Failed to start agent: ${res.status}`);
        const result = await res.json();
        return result.data || result.agent || null;
      },
      stop: async (agentId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/stop`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        if (!res.ok) throw new Error(`Failed to stop agent: ${res.status}`);
        const result = await res.json();
        return result.data || result.agent || null;
      },
      pause: async (agentId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/pause`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        if (!res.ok) throw new Error(`Failed to pause agent: ${res.status}`);
        const result = await res.json();
        return result.data || result.agent || null;
      },
      reinitialize: async (agentId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/reinitialize`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        if (!res.ok) throw new Error(`Failed to reinitialize agent: ${res.status}`);
        const result = await res.json();
        return result.data || result.agent || null;
      },
      restart: async (
        agentId: string,
      ): Promise<{ agent: any; prompt: string | null; jobWorkflow: any | null }> => {
        if (!ws.serverUrl) return { agent: null, prompt: null, jobWorkflow: null };
        const senderIdentity = getSenderIdentity();
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/restart`), {
          method: 'POST',
          headers: { ...ws.getHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify(senderIdentity),
        });
        if (!res.ok) throw new Error(`Failed to restart agent: ${res.status}`);
        const result = await res.json();
        return {
          agent: result.data || result.agent || null,
          prompt: result.prompt || null,
          jobWorkflow: result.jobWorkflow || null,
        };
      },
      resume: async (agentId: string, message?: string, image?: string) => {
        if (!ws.serverUrl) return null;
        const senderIdentity = getSenderIdentity();
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/resume`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ message, image, ...senderIdentity }),
        });
        if (!res.ok) throw new Error(`Failed to resume agent: ${res.status}`);
        const result = await res.json();
        return result.data || result.agent || null;
      },
      queueMessage: async (agentId: string, message: string, image?: string) => {
        if (!ws.serverUrl) return null;
        const senderIdentity = getSenderIdentity();
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/queue-message`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ message, image, ...senderIdentity }),
        });
        if (!res.ok) throw new Error(`Failed to queue message: ${res.status}`);
        return res.json();
      },
      // Conversation persistence
      getConversation: async (agentId: string): Promise<any[]> => {
        if (!ws.serverUrl) return [];
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/messages`), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) return [];
          const result = await res.json();
          return result.data || result.messages || [];
        } catch (err) {
          console.error('[serverApi] getConversation error:', err);
          return [];
        }
      },
      addMessage: async (agentId: string, role: 'user' | 'assistant' | 'system', content: string, metadata?: Record<string, unknown>): Promise<any | null> => {
        if (!ws.serverUrl) return null;
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/messages`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ role, content, metadata }),
          });
          if (!res.ok) return null;
          const result = await res.json();
          return result.data || result.message || null;
        } catch (err) {
          console.error('[serverApi] addMessage error:', err);
          return null;
        }
      },
      compressConversation: async (agentId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/compress`), {
            method: 'POST',
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            return { success: false, error: data.error || `Failed to compress: ${res.status}` };
          }
          return { success: true };
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      /** Notify server that user viewed a completed agent (transitions completed → idle) */
      viewed: (agentId: string) => {
        ws.sendRaw({ type: 'agent:viewed', agentId });
      },
      onCreated: (callback: (agent: any) => void) => ws.on('server:agent:created', callback),
      onUpdated: (callback: (agent: any) => void) => ws.on('server:agent:updated', callback),
      onDeleted: (callback: (agentId: string) => void) => ws.on('server:agent:deleted', callback),
      onMessage: (callback: (data: any) => void) => ws.on('server:agent:message', callback),
      onMessageUpdated: (callback: (data: any) => void) => ws.on('server:agent:message_updated', callback),
      onToolStart: (callback: (data: any) => void) => ws.on('server:tool:start', callback),
      onToolEnd: (callback: (data: any) => void) => ws.on('server:tool:end', callback),
      onServerTool: (callback: (data: any) => void) => ws.on('server:server_tool:used', callback),
      onThinking: (callback: (data: any) => void) => ws.on('server:claude:thinking', callback),
      onResponse: (callback: (data: any) => void) => ws.on('server:claude:response', callback),
      onStreamStart: (callback: (agentId: string) => void) => ws.on('server:stream:start', callback),
      onStreamEnd: (callback: (agentId: string) => void) => ws.on('server:stream:end', callback),
      onStateComplete: (callback: (data: any) => void) => ws.on('server:state:complete', callback),
      onStateError: (callback: (data: any) => void) => ws.on('server:state:error', callback),
      onStateUsageLimit: (callback: (data: any) => void) => ws.on('server:state:usage_limit', callback),

      // Monitoring configuration
      getMonitoringConfig: async (agentId: string): Promise<{ intervalMs: number | null; nextCheckAt: number | null } | null> => {
        if (!ws.serverUrl) return null;
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/monitoring`), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) return null;
          const data = await res.json();
          return data.data || null;
        } catch (error) {
          console.error('[serverApi] Failed to get monitoring config:', error);
          return null;
        }
      },
      setMonitoringConfig: async (agentId: string, intervalMs: number | null): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/monitoring`), {
            method: 'PUT',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ intervalMs }),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            return { success: false, error: data.error || `Failed to set monitoring config: ${res.status}` };
          }
          return { success: true };
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      triggerMonitoringNow: async (agentId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/monitoring/trigger`), {
            method: 'POST',
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            return { success: false, error: data.error || `Failed to trigger monitoring: ${res.status}` };
          }
          return { success: true };
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      onMonitoringConfigChanged: (callback: (data: any) => void) => ws.on('server:monitoring:config:changed', callback),

      // OpenClaw Agent Methods
      getOpenClawUrl: async (agentId: string): Promise<{ success: boolean; url?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/openclaw-url`), {
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      getOpenClawStatus: async (agentId: string): Promise<{ success: boolean; status?: string; info?: any; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/openclaw-status`), {
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      startOpenClaw: async (agentId: string): Promise<{ success: boolean; port?: number; pid?: number; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/openclaw-start`), {
            method: 'POST',
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      stopOpenClaw: async (agentId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/openclaw-stop`), {
            method: 'POST',
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },

      // Channel Methods (External Messaging)
      getChannels: async (agentId: string): Promise<{ success: boolean; channels?: any[]; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/channels`), {
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      startChannels: async (agentId: string, openclawPort: number, channels: any): Promise<{ success: boolean; channels?: any[]; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/channels/start`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ openclawPort, channels }),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      stopChannels: async (agentId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/channels/stop`), {
            method: 'POST',
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      getChannelMessages: async (agentId: string, conversationId?: string, limit?: number): Promise<{ success: boolean; messages?: any[]; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams();
          if (conversationId) params.set('conversationId', conversationId);
          if (limit) params.set('limit', String(limit));
          const url = ws.buildUrl(`/api/agents/${agentId}/channels/messages${params.toString() ? '?' + params : ''}`);
          const res = await fetch(url, { headers: ws.getHeaders() });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
      getChannelWebhookUrl: async (channelType: string, agentId: string): Promise<{ success: boolean; url?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/channels/${channelType}/webhook-url`), {
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
    },

    // =========================================================================
    // External Messaging Channels (legacy - unused, kept for reference)
    // =========================================================================
    externalChannels: {
      getHealth: async (): Promise<{ success: boolean; health?: any; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/channels/health'), {
            headers: ws.getHeaders(),
          });
          const data = await res.json();
          return data;
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
    },

    // =========================================================================
    // Network — the client address as the WORKSPACE MACHINE sees it. Its
    // ingress can differ from RunHQ's (an IPv6 path to the machine where the
    // API saw IPv4), and an allowlist must cover both, or the admin who wrote
    // it is cut off from the machine.
    // =========================================================================
    network: {
      /** `{ ip }` as the workspace sees it, or null when it cannot say (unreachable, or a server without the endpoint). */
      whoami: async (): Promise<{ ip: string | null } | null> => {
        if (!ws.serverUrl) return null;
        try {
          const res = await fetch(ws.buildUrl('/api/network/whoami'), { headers: ws.getHeaders(), cache: 'no-store' });
          if (!res.ok) return null;
          const body = await res.json() as { ip?: unknown };
          return { ip: typeof body.ip === 'string' && body.ip ? body.ip : null };
        } catch { return null; }
      },
    },

    // =========================================================================
    // Disk Usage
    // =========================================================================
    getDiskUsage: async (): Promise<{ totalBytes: number; usedBytes: number; freeBytes: number; usedPercent: number } | null> => {
      if (!ws.serverUrl) return null;
      try {
        const res = await fetch(ws.buildUrl('/api/disk-usage'), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      } catch { return null; }
    },

    getSystemUsage: async (): Promise<{
      cpu: { percent: number; cores: number; processes?: number };
      memory: { totalBytes: number; usedBytes: number; usedPercent: number };
      disk: { totalBytes: number; usedBytes: number; usedPercent: number } | null;
    } | null> => {
      if (!ws.serverUrl) return null;
      try {
        const res = await fetch(ws.buildUrl('/api/system-usage'), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      } catch { return null; }
    },

    // Client-side diagnostics, persisted in the workspace's log so a stall
    // seen in a browser can be read from the server afterwards
    // (`GET /api/logs?category=browser`). Fire-and-forget: a report must
    // never turn one freeze into a second failure.
    diagnostics: {
      report: async (diagnostic: ClientDiagnosticReport): Promise<void> => {
        if (!ws.serverUrl) return;
        try {
          await fetch(ws.buildUrl('/api/logs/client'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify(diagnostic),
            keepalive: true,
          });
        } catch { /* diagnostics are best-effort */ }
      },
      // The same destination for a thread that cannot go through this
      // module — the main-thread watchdog's worker posts from there while
      // the main thread is stuck. Null while no workspace is connected.
      transport: (): { url: string; headers: Record<string, string> } | null => {
        if (!ws.serverUrl) return null;
        return { url: ws.buildUrl('/api/logs/client'), headers: ws.getHeaders('application/json') };
      },
    },

    getProcesses: async (): Promise<Array<{
      pid: number; name: string; command: string;
      cpu: number; memory: number; rss: number;
      user: string; status: string;
    }> | null> => {
      if (!ws.serverUrl) return null;
      try {
        const res = await fetch(ws.buildUrl('/api/processes'), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      } catch { return null; }
    },

    killProcess: async (pid: number, signal: string = 'SIGTERM'): Promise<{ success: boolean; message?: string; error?: string }> => {
      if (!ws.serverUrl) return { success: false, error: 'Not connected' };
      try {
        const res = await fetch(ws.buildUrl(`/api/processes/${pid}/kill`), {
          method: 'POST',
          headers: { ...ws.getHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ signal }),
        });
        return await res.json();
      } catch (err: any) {
        return { success: false, error: err.message };
      }
    },

    getServerInfo: async (): Promise<import('@runhq/server-protocol').InfoResponse | null> => {
      if (!ws.serverUrl) return null;
      try {
        const res = await fetch(ws.buildUrl('/info'), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        return await res.json();
      } catch { return null; }
    },

    // =========================================================================
    // Categories (unified sidebar organization)
    // =========================================================================
    categories: {
      list: async () => {
        if (!ws.serverUrl) return [];
        const res = await fetch(ws.buildUrl('/api/categories'), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      get: async (categoryId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/categories/${categoryId}`), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      create: async (data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/categories'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to create category: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      update: async (categoryId: string, data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/categories/${categoryId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to update category: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      delete: async (categoryId: string) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl(`/api/categories/${categoryId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        return res.ok;
      },
      onCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:category:created', callback),
      onUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:category:updated', callback),
      onDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:category:deleted', callback),
    },

    // =========================================================================
    // Groups (backward compat, delegates to categories)
    // =========================================================================
    groups: {
      list: async () => {
        if (!ws.serverUrl) return [];
        const res = await fetch(ws.buildUrl('/api/groups'), {
          headers: ws.getHeaders(),
        });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || result.groups || [];
      },
      get: async (groupId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/groups/${groupId}`), {
          headers: ws.getHeaders(),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || result.group || null;
      },
      create: async (data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/groups'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to create group: ${res.status}`);
        const result = await res.json();
        return result.data || result.group || null;
      },
      update: async (groupId: string, data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/groups/${groupId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to update group: ${res.status}`);
        const result = await res.json();
        return result.data || result.group || null;
      },
      delete: async (groupId: string) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl(`/api/groups/${groupId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        return res.ok;
      },
      onCreated: (callback: (group: any) => void) => ws.on('server:group:created', callback),
      onUpdated: (callback: (group: any) => void) => ws.on('server:group:updated', callback),
      onDeleted: (callback: (groupId: string) => void) => ws.on('server:group:deleted', callback),
    },

    // =========================================================================
    // Instances (for modality server, with Fly.io routing)
    // =========================================================================
    instances: {
      getAll: async (agentId: string) => {
        if (!ws.serverUrl) return [];
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/instances`), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) return [];
          const data = await res.json();
          return data.instances || [];
        } catch {
          return [];
        }
      },

      create: async (agentId: string, modalityType: 'terminal' | 'claude-code', params?: Record<string, unknown>) => {
        if (!ws.serverUrl) return { error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/instances`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ modalityType, params }),
          });
          const data = await res.json();
          if (!res.ok) {
            return { error: data.error || 'Failed to create instance' };
          }
          return { instanceId: data.instanceId, modalityType: data.modalityType };
        } catch (error) {
          return { error: String(error) };
        }
      },

      close: async (agentId: string, instanceId: string) => {
        if (!ws.serverUrl) {
          ws.emit('server:instance:closed', { agentId, instanceId });
          return;
        }
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/instances/${instanceId}`), {
            method: 'DELETE',
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            ws.emit('server:instance:closed', { agentId, instanceId });
          }
        } catch {
          ws.emit('server:instance:closed', { agentId, instanceId });
        }
      },

      onCreated: (callback: (data: any) => void) => ws.on('server:instance:created', callback),
      onClosed: (callback: (data: any) => void) => ws.on('server:instance:closed', callback),
    },

    // =========================================================================
    // Project Settings (HTTP-based with Fly.io routing)
    // =========================================================================
    serverSettings: {
      get: async (): Promise<{ success: boolean; settings?: any; effectiveSystemPrompt?: string; auditDefaults?: ResolvedAuditDefaults; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/server-settings'), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            return { success: false, error: data.error || `HTTP ${res.status}` };
          }
          return await res.json();
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },

      update: async (data: any): Promise<{ success: boolean; settings?: any; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/server-settings'), {
            method: 'PATCH',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify(data),
          });
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            return { success: false, error: errData.error || `HTTP ${res.status}` };
          }
          return await res.json();
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
    },

    // =========================================================================
    // Prompts (admin view/edit of system prompts)
    // =========================================================================
    prompts: {
      get: async (): Promise<{ success: boolean; prompts?: any; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/prompts'), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            return { success: false, error: data.error || `HTTP ${res.status}` };
          }
          return await res.json();
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },

      update: async (customSystemPrompt: string | null): Promise<{ success: boolean; effectivePrompt?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/prompts'), {
            method: 'PATCH',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ customSystemPrompt }),
          });
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            return { success: false, error: errData.error || `HTTP ${res.status}` };
          }
          return await res.json();
        } catch (error) {
          return { success: false, error: String(error) };
        }
      },
    },

    // =========================================================================
    // Presence
    // =========================================================================
    presence: {
      onUpdate: (callback: (data: any) => void) => ws.on('server:presence:update', callback),
      setName: (userName: string) => {
        ws.sendRaw({ type: 'presence:set_name', userName });
      },
      setFocus: (channelId: string | null, jobId?: string | null) => {
        ws.sendRaw({ type: 'presence:set_focus', channelId, jobId: jobId || null });
      },
    },

    // =========================================================================
    // Chat Channels
    // =========================================================================
    chat: {
      listChannels: async (): Promise<any[]> => {
        const res = await fetch(ws.buildUrl('/api/chat/channels'), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      // The room an "Agent Chat" becomes on its first message — a project's,
      // or the server's own (projectId null), running on one of the server's
      // agents (assistantAgentId null: the server's default agent).
      // send_messages is enough (POST /chat/channels wants manage_channel).
      startAgentChat: async (projectId: string | null, message: string, assistantAgentId: string | null = null): Promise<any> => {
        const res = await fetch(ws.buildUrl('/api/chat/agent-chats'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ projectId, message, assistantAgentId }),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to start the chat');
        return json.data;
      },
      /** Move an agent chat to a project, or to none (server-wide). */
      moveAgentChat: async (channelId: string, projectId: string | null): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/chat/agent-chats/${encodeURIComponent(channelId)}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ projectId }),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to move the chat');
        return json.data;
      },
      /** Change the agent an agent chat runs on (`null`: the server's default agent). */
      setAgentChatAgent: async (channelId: string, assistantAgentId: string | null): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/chat/agent-chats/${encodeURIComponent(channelId)}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ assistantAgentId }),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to change the agent');
        return json.data;
      },
      createChannel: async (data: { name: string; description?: string; categoryId?: string; isPrivate?: boolean; enabledFeatures?: string[] }): Promise<any> => {
        const res = await fetch(ws.buildUrl('/api/chat/channels'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to create channel');
        return json.data;
      },
      updateChannel: async (channelId: string, data: { name?: string; description?: string | null; categoryId?: string | null; sortOrder?: number; previewUrl?: string | null; enabledFeatures?: string[] | null; agentConfig?: Record<string, unknown> | null; todoConfig?: Record<string, unknown> | null }): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/chat/channels/${channelId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to update channel');
        return json.data;
      },
      deleteChannel: async (channelId: string): Promise<void> => {
        // Use unified channel endpoint — works for both agent and chat channels
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `Delete failed: ${res.status}`);
        }
      },
      cloneChannel: async (channelId: string, overrides?: { name?: string }): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/clone`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(overrides ?? {}),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to clone channel');
        return json.data;
      },
      getMessages: async (channelId: string, opts?: { before?: string; limit?: number }): Promise<any[]> => {
        const params = new URLSearchParams();
        if (opts?.before) params.set('before', opts.before);
        if (opts?.limit) params.set('limit', String(opts.limit));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(ws.buildUrl(`/api/chat/channels/${channelId}/messages${qs}`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      /** Upload a document to a room; the extension decides its type (see the server's allowlist). Resolves `channelId/filename`. */
      uploadChatFile: async (channelId: string, fileData: string, name: string): Promise<string | null> => {
        try {
          const res = await fetch(ws.buildUrl('/api/chat/upload'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ channelId, fileData, name }),
          });
          const json = await res.json();
          if (json.success && json.data?.channelId && json.data?.filename) {
            return `${json.data.channelId}/${json.data.filename}`;
          }
          return null;
        } catch {
          return null;
        }
      },
      /**
       * The bytes of a room upload (`[chat-image:ref]` / `[chat-file:ref]`,
       * ref = `channelId/filename`). Uploads sit behind Bearer auth and
       * machine routing — the header and query `getHeaders`/`buildUrl` add —
       * neither of which a bare `<img src>` or `<a href>` can send, so the
       * client fetches the blob here and hands the element an object URL.
       *
       * The ref is message content — anything a room member typed — so its
       * shape is checked before it becomes a path: exactly the two shapes
       * the server's own `resolveChatUploadPath` serves (channel-scoped,
       * and the flat filename of an upload from before per-channel
       * scoping), never a traversal. Throws on any failure.
       */
      fetchUpload: async (ref: string): Promise<Blob> => {
        const path = chatUploadPath(ref);
        if (!path) throw new Error('Invalid upload ref');
        const res = await fetch(ws.buildUrl(`/api/chat/uploads/${path}`), { headers: ws.getHeaders() });
        if (!res.ok) throw new Error(`Failed to load upload (${res.status})`);
        return res.blob();
      },
      uploadChatImage: async (channelId: string, imageData: string): Promise<string | null> => {
        try {
          const res = await fetch(ws.buildUrl('/api/chat/upload'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ channelId, imageData }),
          });
          const json = await res.json();
          if (json.success && json.data?.channelId && json.data?.filename) {
            return `${json.data.channelId}/${json.data.filename}`;
          }
          return null;
        } catch {
          return null;
        }
      },
      /**
       * `context` is what the SENDER was looking at (the chat sidebar's
       * "Viewing:" line). It rides with the message but is never part of it:
       * the server uses it only to situate an agent turn, and never persists
       * or broadcasts it, because it describes one person's screen.
       */
      sendMessage: (channelId: string, content: string, context?: AssistantContext | null) => {
        ws.sendRaw({ type: 'chat:send', channelId, content, ...(context ? { context } : {}) });
      },
      editMessage: (messageId: string, content: string) => {
        ws.sendRaw({ type: 'chat:edit', messageId, content });
      },
      deleteMessage: (messageId: string) => {
        ws.sendRaw({ type: 'chat:delete', messageId });
      },
      getHistory: (channelId: string, before?: string, limit?: number) => {
        ws.sendRaw({ type: 'chat:get_history', channelId, before, limit });
      },
      onMessage: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:message', callback),
      onHistory: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:history', callback),
      onMessageUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:message_updated', callback),
      onMessageDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:message_deleted', callback),
      onChannelCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:channel_created', callback),
      onChannelUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:channel_updated', callback),
      onChannelDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:channel_deleted', callback),
    },

    // =========================================================================
    // Unified Channels
    // =========================================================================
    channels: {
      list: async (): Promise<any[]> => {
        const res = await fetch(ws.buildUrl('/api/channels'), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      get: async (channelId: string): Promise<any | null> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}`), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const json = await res.json();
        return json.data || null;
      },
      create: async (data: any): Promise<any> => {
        const res = await fetch(ws.buildUrl('/api/channels'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to create channel');
        return json.data;
      },
      update: async (channelId: string, data: any): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to update channel');
        return json.data;
      },
      delete: async (channelId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        return res.ok;
      },
      // Agent operations
      startAgent: async (channelId: string, prompt?: string, image?: string): Promise<any> => {
        const senderIdentity = getSenderIdentity();
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/agent/start`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ prompt, image, ...senderIdentity }),
        });
        const json = await res.json();
        return json.data;
      },
      stopAgent: async (channelId: string): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/agent/stop`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.data;
      },
      pauseAgent: async (channelId: string): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/agent/pause`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.data;
      },
      resumeAgent: async (channelId: string, message?: string, image?: string): Promise<any> => {
        const senderIdentity = getSenderIdentity();
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/agent/resume`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ message, image, ...senderIdentity }),
        });
        const json = await res.json();
        return json.data;
      },
      getAgentMessages: async (channelId: string): Promise<any[]> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/agent/messages`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      getChatMessages: async (channelId: string, opts?: { before?: string; limit?: number }): Promise<any[]> => {
        const params = new URLSearchParams();
        if (opts?.before) params.set('before', opts.before);
        if (opts?.limit) params.set('limit', String(opts.limit));
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/chat/messages${qs}`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      // Channel agent management
      getChannelAgents: async (channelId: string): Promise<any[]> => {
        const res = await fetch(ws.buildUrl(`/api/channels/${channelId}/agents`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      addAgentToChannel: (channelId: string, agentChannelId: string) => {
        ws.send('channel:add_agent', { channelId, agentChannelId });
      },
      removeAgentFromChannel: (channelId: string, agentChannelId: string) => {
        ws.send('channel:remove_agent', { channelId, agentChannelId });
      },
      // WS event listeners
      onCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:channel:created', callback),
      onUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:channel:updated', callback),
      onDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:channel:deleted', callback),
      onAgentTyping: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:chat:agent_typing', callback),
      onAgentAdded: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:channel:agent_added', callback),
      onAgentRemoved: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:channel:agent_removed', callback),
    },

    // =========================================================================
    // Roles & Permissions
    // =========================================================================
    roles: {
      list: async (): Promise<{ roles: any[]; userRoles: { userId: string; roleId: string }[] }> => {
        const res = await fetch(ws.buildUrl('/api/roles'), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || { roles: [], userRoles: [] };
      },
      create: async (data: { name: string; color?: string; position?: number; permissions?: Record<string, boolean> }): Promise<any> => {
        const res = await fetch(ws.buildUrl('/api/roles'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to create role');
        return json.data;
      },
      update: async (roleId: string, data: { name?: string; color?: string; position?: number; permissions?: Record<string, boolean> }): Promise<any> => {
        const res = await fetch(ws.buildUrl(`/api/roles/${roleId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to update role');
        return json.data;
      },
      delete: async (roleId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/roles/${roleId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      reorder: async (roleIds: string[]): Promise<boolean> => {
        const res = await fetch(ws.buildUrl('/api/roles/reorder'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ roleIds }),
        });
        const json = await res.json();
        return json.success;
      },
      assignUser: async (roleId: string, userId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/roles/${roleId}/members/${userId}`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      unassignUser: async (roleId: string, userId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/roles/${roleId}/members/${userId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      // Roles granted to an invited email, held until that person first signs in.
      listPendingGrants: async (): Promise<{ email: string; roleId: string }[]> => {
        const res = await fetch(ws.buildUrl('/api/roles/pending'), { headers: ws.getHeaders() });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Failed to list invited roles');
        return json.data?.grants || [];
      },
      grantPending: async (roleId: string, email: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/roles/pending/${encodeURIComponent(email)}/${roleId}`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      revokePending: async (roleId: string, email: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/roles/pending/${encodeURIComponent(email)}/${roleId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      clearPending: async (email: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/roles/pending/${encodeURIComponent(email)}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      getChannelOverrides: async (channelId: string): Promise<any[]> => {
        const res = await fetch(ws.buildUrl(`/api/chat/channels/${channelId}/permissions`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      setChannelOverride: async (channelId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/chat/channels/${channelId}/permissions/${roleId}`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ allow, deny }),
        });
        const json = await res.json();
        return json.success;
      },
      removeChannelOverride: async (channelId: string, roleId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/chat/channels/${channelId}/permissions/${roleId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      toggleChannelPrivate: async (channelId: string, isPrivate: boolean): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/chat/channels/${channelId}/visibility`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ isPrivate }),
        });
        const json = await res.json();
        return json.success;
      },
      getCategoryOverrides: async (categoryId: string): Promise<any[]> => {
        const res = await fetch(ws.buildUrl(`/api/categories/${categoryId}/permissions`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      setCategoryOverride: async (categoryId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/categories/${categoryId}/permissions/${roleId}`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ allow, deny }),
        });
        const json = await res.json();
        return json.success;
      },
      removeCategoryOverride: async (categoryId: string, roleId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/categories/${categoryId}/permissions/${roleId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      getAgentOverrides: async (agentId: string): Promise<any[]> => {
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/permissions`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      setAgentOverride: async (agentId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/permissions/${roleId}`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ allow, deny }),
        });
        const json = await res.json();
        return json.success;
      },
      removeAgentOverride: async (agentId: string, roleId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/permissions/${roleId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      getProjectOverrides: async (projectId: string): Promise<any[]> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/permissions`), { headers: ws.getHeaders() });
        const json = await res.json();
        return json.data || [];
      },
      setProjectOverride: async (projectId: string, roleId: string, allow?: Record<string, boolean>, deny?: Record<string, boolean>): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/permissions/${roleId}`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ allow, deny }),
        });
        const json = await res.json();
        return json.success;
      },
      removeProjectOverride: async (projectId: string, roleId: string): Promise<boolean> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/permissions/${roleId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const json = await res.json();
        return json.success;
      },
      leaveServer: async (): Promise<{ success: boolean; error?: string }> => {
        try {
          const res = await fetch(ws.buildUrl('/api/leave'), {
            method: 'POST',
            headers: ws.getHeaders(),
          });
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },
      // WS request
      requestList: () => {
        ws.send('role:list', {});
      },
      // Event listeners
      onRoleCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:role:created', callback),
      onRoleUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:role:updated', callback),
      onRoleDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:role:deleted', callback),
      onUserAssigned: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:role:user_assigned', callback),
      onUserUnassigned: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:role:user_unassigned', callback),
      onRoleList: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:role:list', callback),
      onPendingChanged: (callback: () => void): UnsubscribeFn => ws.on('server:role:pending_changed', callback),
    },

    // =========================================================================
    // Projects
    // =========================================================================
    projects: {
      list: async (serverId?: string) => {
        if (!ws.serverUrl) return [];
        const params = serverId ? `?serverId=${serverId}` : '';
        const res = await fetch(ws.buildUrl(`/api/tanks${params}`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      get: async (projectId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}`), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      create: async (data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/tanks'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to create project: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      update: async (projectId: string, data: any) => {
        // A save MUST NOT silently no-op when disconnected — that surfaced to
        // the user as a false "Changes saved!" with lost edits. Throw so the
        // store rejects and the UI shows the failure.
        if (!ws.serverUrl) throw new Error('Not connected to server — project changes were not saved');
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to update project: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      // The server requires the project's name as confirmation (see
      // DELETE /tanks/:id) — deletion is irreversible and uncascaded, so the
      // id alone is not enough. A rejected confirmation must reach the user,
      // so a non-2xx throws with the server's message rather than resolving
      // `false` into a UI that would happily close the dialog.
      delete: async (projectId: string, confirmName: string) => {
        if (!ws.serverUrl) throw new Error('Not connected to server — the project was not deleted');
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}`), {
          method: 'DELETE',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ name: confirmName }),
        });
        if (!res.ok) {
          const message = await res
            .json()
            .then((body: any) => body?.error)
            .catch(() => null);
          throw new Error(message || `Failed to delete project: ${res.status}`);
        }
        return true;
      },
      reorder: async (projectIds: string[]) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl('/api/tanks/reorder'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ tankIds: projectIds }),
        });
        return res.ok;
      },
      linkRepo: async (projectId: string, repoUrl: string, branch?: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/link-repo`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ repoUrl, branch }),
        });
        if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.error || `Failed: ${res.status}`); }
        const result = await res.json();
        return result.data || null;
      },
      unlinkRepo: async (projectId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/repo`), { method: 'DELETE', headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      pullRepo: async (projectId: string) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/pull`), { method: 'POST', headers: ws.getHeaders() });
        return res.ok;
      },
      getRepoStatus: async (projectId: string) => {
        if (!ws.serverUrl) return { cloned: false, path: null, branch: null };
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/repo-status`), { headers: ws.getHeaders() });
        if (!res.ok) return { cloned: false, path: null, branch: null };
        const result = await res.json();
        return result.data || { cloned: false, path: null, branch: null };
      },
      onCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:tank:created', callback),
      onUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:tank:updated', callback),
      onDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:tank:deleted', callback),
    },

    // =========================================================================
    // Deploy tab — trigger runs, read history, live updates
    // =========================================================================
    deploy: {
      history: async (projectId: string): Promise<DeployRecord[]> => {
        if (!ws.serverUrl) return [];
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/history`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json().catch(() => ({}));
        return (result.data as DeployRecord[]) || [];
      },
      /** An environment's change history (who changed which field), newest first; null when it could not be read. */
      environmentChanges: async (projectId: string, environmentId: string): Promise<DeployEnvironmentChange[] | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(
          ws.buildUrl(`/api/projects/${projectId}/deploy/environments/${encodeURIComponent(environmentId)}/changes`),
          { headers: ws.getHeaders() },
        );
        if (!res.ok) return null;
        const result = await res.json().catch(() => ({}));
        return Array.isArray(result.data) ? (result.data as DeployEnvironmentChange[]) : null;
      },
      pending: async (projectId: string, environmentId: string): Promise<DeployPendingPreview | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(
          ws.buildUrl(`/api/projects/${projectId}/deploy/pending?environmentId=${encodeURIComponent(environmentId)}`),
          { headers: ws.getHeaders() },
        );
        if (!res.ok) return null;
        const result = await res.json().catch(() => ({}));
        return (result.data as DeployPendingPreview) ?? null;
      },
      trigger: async (
        projectId: string,
        environmentId: string,
        opts?: { skipTests?: boolean; auditIds?: string[] | null },
      ): Promise<DeployRecord> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          // `auditIds` absent = the environment's default audits.
          body: JSON.stringify({ environmentId, skipTests: opts?.skipTests === true, ...(opts?.auditIds ? { auditIds: opts.auditIds } : {}) }),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to start deploy: ${res.status}`);
        return result.data as DeployRecord;
      },
      interrupt: async (projectId: string, recordId: string): Promise<DeployRecord> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/${recordId}/interrupt`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to stop deploy: ${res.status}`);
        return result.data as DeployRecord;
      },
      /** Untick (true) or tick back (false) an audit the running deploy has not reached yet. Returns the run. */
      setAuditSkipped: async (projectId: string, recordId: string, auditId: string, skipped: boolean): Promise<DeployRecord> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/${recordId}/audits/${encodeURIComponent(auditId)}/skip`), {
          method: skipped ? 'PUT' : 'DELETE',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to ${skipped ? 'skip' : 'restore'} the audit: ${res.status}`);
        return result.data as DeployRecord;
      },
      linkTicket: async (projectId: string, recordId: string, kind: DeployTicketKind, todoId: string): Promise<DeployRecord> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/${recordId}/tickets/${encodeURIComponent(kind)}`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ todoId }),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to link ticket: ${res.status}`);
        return result.data as DeployRecord;
      },
      /** Deploy after merging: on/off, which environment, how long to wait. Returns the updated project. */
      setAuto: async (
        projectId: string,
        change: { enabled?: boolean; environmentId?: string | null; delayMs?: number },
      ): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/auto`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(change),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to update deploy after merging: ${res.status}`);
        return result.data as Project;
      },
      /**
       * Fix failed deploys: on/off, which environment, how many fix jobs in a
       * row. Fix jobs are then started as the caller. Returns the updated project.
       */
      setAutoFix: async (
        projectId: string,
        change: { enabled?: boolean; environmentId?: string | null; maxAttempts?: number },
      ): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/auto-fix`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(change),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to update fix failed deploys: ${res.status}`);
        return result.data as Project;
      },
      /** Start counting fix jobs again after Fix failed deploys gave up. Returns the updated project. */
      resetAutoFix: async (projectId: string): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/auto-fix/reset`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to start fix failed deploys again: ${res.status}`);
        return result.data as Project;
      },
      /** Deploy until it works: arm it on a filed task. Returns the updated project. */
      armFixLoop: async (projectId: string, environmentId: string, todoId: string): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/fix-loop/${encodeURIComponent(environmentId)}`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ todoId }),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to turn on Deploy until it works: ${res.status}`);
        return result.data as Project;
      },
      /** Stop Deploy until it works, or dismiss the note of one that stopped. Returns the updated project. */
      removeFixLoop: async (projectId: string, environmentId: string): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/fix-loop/${encodeURIComponent(environmentId)}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to stop Deploy until it works: ${res.status}`);
        return result.data as Project;
      },
      /** Pause (true) or resume (false) Deploy until it works. Returns the updated project. */
      pauseFixLoop: async (projectId: string, environmentId: string, paused: boolean): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/fix-loop/${encodeURIComponent(environmentId)}/pause`), {
          method: paused ? 'PUT' : 'DELETE',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to ${paused ? 'pause' : 'resume'} Deploy until it works: ${res.status}`);
        return result.data as Project;
      },
      /**
       * Queue a deploy of an environment behind the run in flight there, running
       * exactly these steps; it starts when that run ends. Returns the updated project.
       */
      queue: async (
        projectId: string,
        environmentId: string,
        steps: { skipTests: boolean; auditIds: string[] },
      ): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/queue/${encodeURIComponent(environmentId)}`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(steps),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to queue the deploy: ${res.status}`);
        return result.data as Project;
      },
      /** Drop an environment's queued deploy. Returns the updated project. */
      cancelQueued: async (projectId: string, environmentId: string): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/queue/${encodeURIComponent(environmentId)}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to cancel the queued deploy: ${res.status}`);
        return result.data as Project;
      },
      /** Cancel the deploy that merges scheduled. Returns the updated project. */
      cancelScheduled: async (projectId: string): Promise<Project> => {
        if (!ws.serverUrl) throw new Error('Not connected to server');
        const res = await fetch(ws.buildUrl(`/api/projects/${projectId}/deploy/scheduled`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) throw new Error(result.error || `Failed to cancel the scheduled deploy: ${res.status}`);
        return result.data as Project;
      },
      onUpdate: (callback: (data: { projectId: string; record: DeployRecord }) => void): UnsubscribeFn =>
        ws.on('server:deploy:update', callback),
    },

    // =========================================================================
    // Per-project Filesystem Sandbox
    // =========================================================================
    sandbox: {
      getState: async (projectId: string): Promise<SandboxStateDTO | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/sandbox`), { headers: ws.getHeaders() });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to load sandbox state: ${res.status}`);
        }
        return result.data;
      },
      setFlags: async (projectId: string, flags: { enabled?: boolean; trusted?: boolean }): Promise<SandboxStateDTO> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/sandbox`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(flags),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to update sandbox flags: ${res.status}`);
        }
        return result.data;
      },
      addAllowlistEntry: async (
        projectId: string,
        entry: { hostPath: string; sandboxPath: string; mode: 'ro' | 'rw'; tier: 2 | 3 },
      ): Promise<SandboxAllowlistEntryDTO> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/sandbox/allowlist`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(entry),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to add allowlist entry: ${res.status}`);
        }
        return result.data;
      },
      removeAllowlistEntry: async (projectId: string, entryId: number): Promise<void> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/sandbox/allowlist/${entryId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to remove allowlist entry: ${res.status}`);
        }
      },
      scan: async (projectId: string): Promise<SandboxScanResultDTO> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/sandbox/scan`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to scan project: ${res.status}`);
        }
        return result.data;
      },
      onChanged: (callback: (data: SandboxStateDTO) => void): UnsubscribeFn =>
        ws.on('server:project:sandbox-changed', callback),
    },

    // =========================================================================
    // Per-project Worktree Access Rules
    // =========================================================================
    worktreeRules: {
      getState: async (projectId: string): Promise<WorktreeRulesStateDTO | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/worktree-rules`), { headers: ws.getHeaders() });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to load worktree rules: ${res.status}`);
        }
        return result.data;
      },
      setEnabled: async (projectId: string, enabled: boolean): Promise<WorktreeRulesStateDTO> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/worktree-rules`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ enabled }),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to update worktree rules: ${res.status}`);
        }
        return result.data;
      },
      setDeniedGlobs: async (projectId: string, deniedGlobs: string[]): Promise<WorktreeRulesStateDTO> => {
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/worktree-rules`), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ deniedGlobs }),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.success) {
          throw new Error(result.error || `Failed to update worktree rules: ${res.status}`);
        }
        return result.data;
      },
      onChanged: (callback: (data: WorktreeRulesStateDTO) => void): UnsubscribeFn =>
        ws.on('server:project:worktree-rules-changed', callback),
    },

    // =========================================================================
    // AI preview-command-setup — the propose→verify→revise loop that discovers
    // a working setup + start command for a project by actually booting it in
    // a throwaway worktree.
    // =========================================================================
    preview: {
      /**
       * Kicks off an AI preview-setup run for `projectId` using `kind`'s
       * CLI ('claude' | 'codex' — never an agent entity: `runHeadlessCoder`
       * only ever looks at `run.kind`), streaming `PreviewSetupProgress` to
       * `onProgress` as the loop advances (reading → testing → retry →
       * done/failed), and resolving with the final `PreviewSetupResult` once
       * the POST responds.
       *
       * The progress subscription is torn down in `finally` — on both the
       * resolve and the reject path — so a failed/rejected run never leaves a
       * dangling WS listener behind.
       */
      aiSetup: async (
        projectId: string,
        kind: PreviewCoderKind,
        onProgress?: (progress: PreviewSetupProgress) => void,
      ): Promise<PreviewSetupResult> => {
        const unsub = onProgress
          ? ws.on('server:preview:ai-setup:progress', (msg: { projectId: string; progress: PreviewSetupProgress }) => {
              if (msg.projectId === projectId) onProgress(msg.progress);
            })
          : undefined;
        try {
          const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/preview/ai-setup`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ kind }),
          });
          const result = await res.json().catch(() => ({}));
          if (!res.ok || !result.success) {
            throw new Error(result.error || `AI preview setup failed: ${res.status}`);
          }
          return result.data as PreviewSetupResult;
        } finally {
          unsub?.();
        }
      },

      /**
       * The two CLI kinds (Claude Code / Codex) the AI preview-setup picker
       * offers, each with its login state — independent of agent entities.
       */
      coderKinds: async (projectId: string): Promise<PreviewCoderKindOption[]> => {
        if (!ws.serverUrl) return [];
        const res = await fetch(ws.buildUrl(`/api/tanks/${projectId}/preview/coder-kinds`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        return (await res.json()).data ?? [];
      },
    },

    // =========================================================================
    // Agent Entities (redesign)
    // =========================================================================
    agentEntities: {
      list: async (serverId?: string) => {
        if (!ws.serverUrl) return [];
        const params = serverId ? `?serverId=${serverId}` : '';
        const res = await fetch(ws.buildUrl(`/api/agent-entities${params}`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      get: async (entityId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agent-entities/${entityId}`), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      create: async (data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/agent-entities'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          // The workspace's own sentence ("Requires manage_agent permission")
          // over a bare status, so the caller can show why.
          const body = await res.json().catch(() => null) as { error?: unknown } | null;
          throw new Error(typeof body?.error === 'string' && body.error
            ? body.error
            : `Failed to create agent entity: ${res.status}`);
        }
        const result = await res.json();
        return result.data || null;
      },
      update: async (entityId: string, data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agent-entities/${entityId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          // The workspace's own sentence ("Requires manage_agent permission")
          // over a bare status, so the caller can show why.
          const body = await res.json().catch(() => null) as { error?: unknown } | null;
          throw new Error(typeof body?.error === 'string' && body.error
            ? body.error
            : `Failed to update agent entity: ${res.status}`);
        }
        const result = await res.json();
        return result.data || null;
      },
      delete: async (entityId: string) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl(`/api/agent-entities/${entityId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        return res.ok;
      },
      clone: async (entityId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agent-entities/${entityId}/clone`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
        });
        if (!res.ok) {
          const errorBody = await res.json().catch(() => ({}));
          throw new Error(errorBody.error || `Failed to clone agent entity: HTTP ${res.status}`);
        }
        const result = await res.json();
        return result.data || null;
      },
      updateMemory: async (entityId: string, memory: Record<string, unknown>) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/agent-entities/${entityId}/memory`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ memory }),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      onCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:agent-entity:created', callback),
      onUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:agent-entity:updated', callback),
      onDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:agent-entity:deleted', callback),
      /** Fired when the template-editor meta-agent saves a new workflow version. */
      onAgentWorkflowUpdated: (
        callback: (data: { agentEntityId: string; version: number; channelId: string }) => void,
      ): UnsubscribeFn => ws.on('server:agentWorkflow:updated', callback),
    },

    // =========================================================================
    // Todos (redesign)
    // =========================================================================
    todos: {
      list: async (filters?: { projectId?: string; channelId?: string; serverId?: string; includeArchived?: boolean; lean?: boolean }) => {
        if (!ws.serverUrl) return [];
        const params = new URLSearchParams();
        if (filters?.channelId) params.set('channelId', filters.channelId);
        if (filters?.projectId) params.set('tankId', filters.projectId);
        if (filters?.serverId) params.set('serverId', filters.serverId);
        if (filters?.includeArchived) params.set('includeArchived', 'true');
        if (filters?.lean) params.set('shape', 'lean');
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(ws.buildUrl(`/api/todos${qs}`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      /**
       * A page of list-shaped rows, newest first: settled history
       * (`settled: true`) or a server-side search (`q`), scoped like `list`.
       */
      listPage: async (params: { projectId?: string; channelId?: string; serverId?: string; includeArchived?: boolean; settled?: boolean; archived?: boolean; q?: string; limit: number; offset: number }): Promise<{ todos: any[]; total: number }> => {
        if (!ws.serverUrl) return { todos: [], total: 0 };
        const qs = new URLSearchParams();
        if (params.channelId) qs.set('channelId', params.channelId);
        if (params.projectId) qs.set('tankId', params.projectId);
        if (params.serverId) qs.set('serverId', params.serverId);
        if (params.includeArchived) qs.set('includeArchived', 'true');
        if (params.settled) qs.set('settled', '1');
        if (params.archived) qs.set('archived', '1');
        if (params.q !== undefined) qs.set('q', params.q);
        qs.set('limit', String(params.limit));
        qs.set('offset', String(params.offset));
        const res = await fetch(ws.buildUrl(`/api/todos?${qs.toString()}`), { headers: ws.getHeaders() });
        if (!res.ok) throw new Error(`Failed to page todos: ${res.status}`);
        const result = await res.json();
        return { todos: result.data ?? [], total: typeof result.total === 'number' ? result.total : (result.data ?? []).length };
      },
      get: async (todoId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}`), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      create: async (data: TaskPlacement & { title?: string; description?: string; attachments?: Array<{ filename: string; mimeType: string }>; visibility?: 'public' | 'private'; origin?: ToolId }) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/todos'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) {
          const errorBody = await res.json().catch(() => ({}));
          const errorMsg = errorBody.error || `HTTP ${res.status}`;
          console.error('[TodoAPI] Create failed:', res.status, errorMsg, 'payload:', data);
          throw new Error(`Failed to create todo: ${errorMsg}`);
        }
        const result = await res.json();
        return result.data || null;
      },
      update: async (todoId: string, data: any) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to update todo: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      delete: async (todoId: string) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        return res.ok;
      },
      toggleUpvote: async (todoId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}/upvote`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      assign: async (todoId: string, agentId: string, jobId?: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}/assign`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ agentId, jobId }),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      suggestAssignment: async (todoId: string) => {
        if (!ws.serverUrl) return null;
        try {
          const res = await fetch(ws.buildUrl(`/api/todos/${todoId}/suggest-assignment`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
          });
          if (!res.ok) return null;
          const result = await res.json();
          return result.data || null;
        } catch {
          return null;
        }
      },
      reorder: async (todoIds: string[]) => {
        if (!ws.serverUrl) return;
        await fetch(ws.buildUrl('/api/todos/reorder'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ todoIds }),
        });
      },
      listComments: async (todoId: string) => {
        if (!ws.serverUrl) return [];
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}/comments`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      listActivityBatch: async (todoIds: string[]): Promise<Record<string, any[]>> => {
        if (!ws.serverUrl || todoIds.length === 0) return {};
        const res = await fetch(ws.buildUrl('/api/todos/batch-activity'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ todoIds }),
        });
        if (!res.ok) return {};
        const result = await res.json();
        return result.data || {};
      },
      // Deprecated: use listActivityBatch — same data, accurately named.
      // Kept for any in-flight callers; remove once nothing references it.
      listCommentsBatch: async (todoIds: string[]): Promise<Record<string, any[]>> => {
        if (!ws.serverUrl || todoIds.length === 0) return {};
        const res = await fetch(ws.buildUrl('/api/todos/batch-activity'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ todoIds }),
        });
        if (!res.ok) return {};
        const result = await res.json();
        return result.data || {};
      },
      addComment: async (todoId: string, content: string, attachments?: { filename: string; mimeType: string; originalName?: string; storageProvider?: 'workspace-local' | 'r2' | 's3'; storageKey?: string; url?: string | null }[]) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}/comments`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ content, ...(attachments?.length ? { attachments } : {}) }),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      /**
       * Write on a task and have its job carry on from it: the comment is kept
       * on the task, and the same words resume the job's coder (see POST
       * /api/todos/:id/continue). `job.dispatched: false` means the comment
       * landed but nothing is working on it — callers must say so. `error` is
       * the server's reason when nothing was recorded.
       */
      continueJob: async (
        todoId: string,
        content: string,
        attachments?: { filename: string; mimeType: string; originalName?: string; storageProvider?: 'workspace-local' | 'r2' | 's3'; storageKey?: string; url?: string | null }[],
      ): Promise<{ comment: ActivityLogEntry; job: { jobId: string; dispatched: boolean; error?: string } } | { error: string }> => {
        if (!ws.serverUrl) return { error: 'Not connected to the server' };
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}/continue`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ content, ...(attachments?.length ? { attachments } : {}) }),
        });
        const result = await res.json().catch(() => null);
        if (!res.ok || !result?.data) return { error: (result?.error as string) ?? `Request failed (${res.status})` };
        return result.data;
      },
      deleteComment: async (todoId: string, commentId: string) => {
        if (!ws.serverUrl) return false;
        const res = await fetch(ws.buildUrl(`/api/todos/${todoId}/comments/${commentId}`), {
          method: 'DELETE',
          headers: ws.getHeaders(),
        });
        return res.ok;
      },
      uploadFile: (file: File, originalName?: string, onProgress?: (pct: number) => void): Promise<{ filename: string; mimeType: string; originalName?: string; storageProvider?: 'workspace-local' | 'r2' | 's3'; storageKey?: string; url?: string | null } | null> => {
        return new Promise((resolve) => {
          try {
            const formData = new FormData();
            formData.append('file', file);
            if (originalName) formData.append('originalName', originalName);
            const authHeaders = ws.getHeaders();
            const url = ws.buildUrl('/api/todos/upload');
            console.log('[Upload] POST', url, file.name, file.size, file.type);

            const xhr = new XMLHttpRequest();
            xhr.open('POST', url);
            for (const [k, v] of Object.entries(authHeaders)) {
              if (k.toLowerCase() !== 'content-type') xhr.setRequestHeader(k, v);
            }
            xhr.upload.onprogress = (e) => {
              if (e.lengthComputable && onProgress) {
                onProgress(Math.round((e.loaded / e.total) * 100));
              }
            };
            xhr.onload = () => {
              console.log('[Upload] Response', xhr.status, xhr.responseText.slice(0, 500));
              try {
                const json = JSON.parse(xhr.responseText);
                if (json.success && json.data) { resolve(json.data); return; }
              } catch { /* parse error */ }
              resolve(null);
            };
            xhr.onerror = () => { console.error('[Upload] Network error'); resolve(null); };
            xhr.ontimeout = () => { console.error('[Upload] Timeout'); resolve(null); };
            xhr.send(formData);
          } catch (e) {
            console.error('[Upload] Exception', e);
            resolve(null);
          }
        });
      },
      // Legacy alias (base64 data URL)
      uploadImage: async (imageData: string): Promise<{ filename: string; mimeType: string; storageProvider?: 'workspace-local' | 'r2' | 's3'; storageKey?: string; url?: string | null } | null> => {
        try {
          const res = await fetch(ws.buildUrl('/api/todos/upload'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ fileData: imageData }),
          });
          const json = await res.json();
          if (json.success && json.data) return json.data;
          return null;
        } catch {
          return null;
        }
      },
      getFileUrl: (attachment: { filename: string; url?: string | null }): string => attachment.url || ws.buildUrl(`/api/todos/uploads/${attachment.filename}`),
      getImageUrl: (attachment: { filename: string; url?: string | null }): string => attachment.url || ws.buildUrl(`/api/todos/uploads/${attachment.filename}`),
      getUploadsPath: async (): Promise<string | null> => {
        try {
          const res = await fetch(ws.buildUrl('/api/todos/uploads-path'), { headers: ws.getHeaders() });
          if (!res.ok) return null;
          const data = await res.json();
          return data?.data?.path ?? null;
        } catch { return null; }
      },
      fetchFileBlob: async (attachment: { filename: string; url?: string | null }): Promise<string | null> => {
        if (!ws.serverUrl) return null;
        if (attachment.url) return attachment.url;
        try {
          const res = await fetch(ws.buildUrl(`/api/todos/uploads/${attachment.filename}`), { headers: ws.getHeaders() });
          if (!res.ok) return null;
          const blob = await res.blob();
          return URL.createObjectURL(blob);
        } catch {
          return null;
        }
      },
      /**
       * The bytes of a task's stored attachment, from the workspace. Its `url`
       * is a presigned storage link the page can display but not read (the
       * bucket sends no CORS headers), so anything that needs the bytes
       * themselves — copying the image — asks here. Throws on any failure.
       */
      fetchAttachmentBlob: async (todoId: string, canonicalAttachmentId: string): Promise<Blob> => {
        if (!ws.serverUrl) throw new Error('Not connected to a workspace');
        const res = await fetch(
          ws.buildUrl(`/api/todos/${encodeURIComponent(todoId)}/attachments/${encodeURIComponent(canonicalAttachmentId)}/content`),
          { headers: ws.getHeaders() },
        );
        if (!res.ok) throw new Error(`Attachment fetch failed: HTTP ${res.status}`);
        return res.blob();
      },
      fetchImageBlob: async (attachment: { filename: string; url?: string | null }): Promise<string | null> => {
        if (attachment.url) return attachment.url;
        if (!ws.serverUrl) {
          console.error('[ImageFetch] No serverUrl, skipping fetch for:', attachment.filename);
          return null;
        }
        try {
          const url = ws.buildUrl(`/api/todos/uploads/${attachment.filename}`);
          console.log('[ImageFetch] Fetching:', url, 'machineId:', ws.getMachineId());
          const res = await fetch(url, { headers: ws.getHeaders() });
          console.log('[ImageFetch] Response:', res.status, res.headers.get('content-type'), attachment.filename);
          if (!res.ok) {
            console.error('[ImageFetch] Not OK:', res.status, attachment.filename);
            return null;
          }
          // Validate the response is actually an image, not HTML/JSON from a misdirected request
          const contentType = res.headers.get('content-type') || '';
          if (!contentType.startsWith('image/')) {
            console.error('[ImageFetch] Not an image:', attachment.filename, contentType);
            return null;
          }
          const blob = await res.blob();
          console.log('[ImageFetch] OK:', attachment.filename, blob.size, blob.type);
          return URL.createObjectURL(blob);
        } catch (err) {
          console.error('[ImageFetch] Error:', attachment.filename, err);
          return null;
        }
      },
      onCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:todo:created', callback),
      onUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:todo:updated', callback),
      onDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:todo:deleted', callback),
    },

    // =========================================================================
    // Activity Log
    // =========================================================================
    activityLog: {
      list: async (filters?: { projectId?: string; userId?: string; type?: string; limit?: number; offset?: number; excludeAgents?: boolean }) => {
        if (!ws.serverUrl) return { entries: [], total: 0 };
        const params = new URLSearchParams();
        if (filters?.projectId) params.set('projectId', filters.projectId);
        if (filters?.userId) params.set('userId', filters.userId);
        if (filters?.type) params.set('type', filters.type);
        if (filters?.limit) params.set('limit', String(filters.limit));
        if (filters?.offset) params.set('offset', String(filters.offset));
        if (filters?.excludeAgents) params.set('excludeAgents', 'true');
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(ws.buildUrl(`/api/activity-log${qs}`), { headers: ws.getHeaders() });
        if (!res.ok) return { entries: [], total: 0 };
        const result = await res.json();
        return result.data || { entries: [], total: 0 };
      },
      memberStats: async (startDate?: number, endDate?: number, projectId?: string) => {
        if (!ws.serverUrl) return [];
        const params = new URLSearchParams();
        if (startDate !== undefined) params.set('startDate', String(startDate));
        if (endDate !== undefined) params.set('endDate', String(endDate));
        if (projectId) params.set('projectId', projectId);
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(ws.buildUrl(`/api/activity-log/member-stats${qs}`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      memberActivity: async (startDate: number, endDate: number, granularity: 'day' | 'week' | 'month', projectId?: string) => {
        if (!ws.serverUrl) return { buckets: [] };
        const params = new URLSearchParams({
          startDate: String(startDate),
          endDate: String(endDate),
          granularity,
        });
        if (projectId) params.set('projectId', projectId);
        const res = await fetch(ws.buildUrl(`/api/activity-log/member-activity?${params.toString()}`), { headers: ws.getHeaders() });
        if (!res.ok) return { buckets: [] };
        const result = await res.json();
        return result.data || { buckets: [] };
      },
      memberCommits: async (startDate: number, endDate: number, granularity: 'day' | 'week' | 'month', projectId?: string): Promise<import('@runhq/server-protocol').MemberCommitActivityResponse> => {
        const empty = { buckets: [], unreadableProjects: [] };
        if (!ws.serverUrl) return empty;
        const params = new URLSearchParams({
          startDate: String(startDate),
          endDate: String(endDate),
          granularity,
        });
        if (projectId) params.set('projectId', projectId);
        const res = await fetch(ws.buildUrl(`/api/activity-log/member-commits?${params.toString()}`), { headers: ws.getHeaders() });
        if (!res.ok) return empty;
        const result = await res.json();
        return result.data || empty;
      },
      onCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:activity:created', callback),
      onDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:activity:deleted', callback),
    },

    // =========================================================================
    // Storage — what is using the disk, and reclaiming it (Server settings › Storage)
    // =========================================================================
    storage: {
      /** The last survey and whether one is running. */
      get: async (): Promise<import('@runhq/server-protocol').StorageState> => {
        const res = await fetch(ws.buildUrl('/api/storage'), { headers: ws.getHeaders() });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || 'Failed to read storage');
        return result.data;
      },
      /** Start (or join) a survey; the result arrives as `storage:changed`. */
      survey: async (): Promise<void> => {
        const res = await fetch(ws.buildUrl('/api/storage/survey'), { method: 'POST', headers: ws.getHeaders() });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || 'Failed to start the survey');
      },
      removeWorktrees: async (
        request: import('@runhq/server-protocol').StorageWorktreeRemoveRequest,
      ): Promise<import('@runhq/server-protocol').StorageWorktreeRemoveResult> => {
        const res = await fetch(ws.buildUrl('/api/storage/worktrees'), {
          method: 'DELETE',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(request),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || 'Failed to remove worktrees');
        return result.data;
      },
      removeOrphans: async (paths: string[]): Promise<import('@runhq/server-protocol').StorageOrphanRemoveResult> => {
        const res = await fetch(ws.buildUrl('/api/storage/orphans'), {
          method: 'DELETE',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ paths }),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || 'Failed to delete folders');
        return result.data;
      },
      cleanCache: async (id: import('@runhq/server-protocol').StorageCacheId): Promise<import('@runhq/server-protocol').StorageReclaimResult> => {
        const res = await fetch(ws.buildUrl(`/api/storage/caches/${id}/clean`), { method: 'POST', headers: ws.getHeaders() });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || 'Failed to clean the cache');
        return result.data;
      },
      pruneDocker: async (): Promise<import('@runhq/server-protocol').StorageReclaimResult> => {
        const res = await fetch(ws.buildUrl('/api/storage/docker/prune'), { method: 'POST', headers: ws.getHeaders() });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || 'Failed to prune Docker');
        return result.data;
      },
      /** Fired when a survey finishes; receivers refetch `get()`. */
      onChanged: (callback: (data: import('@runhq/server-protocol').StorageChangedPayload) => void): UnsubscribeFn =>
        ws.on('server:storage:changed', callback),
    },

    /**
     * The Claude plan accounts the workspace's live sign-in rotates through
     * (Server settings › Claude accounts). Every call answers with the pool's
     * whole snapshot — accounts, usage, settings, a sign-in in progress —
     * and never a credential. Gated on the server-level manage_agent.
     */
    claudeAccounts: (() => {
      type Snapshot = import('@runhq/server-protocol').ClaudeAccountsSnapshot;
      const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<Snapshot> => {
        const res = await fetch(ws.buildUrl(`/api/coders/claude/accounts${path}`), {
          method,
          headers: ws.getHeaders(body === undefined ? undefined : 'application/json'),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !result.data) {
          const err = new Error(result.error || `HTTP ${res.status}`) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        return result.data;
      };
      return {
        get: (): Promise<Snapshot> => call('GET', ''),
        /** Measure every account now. */
        refresh: (): Promise<Snapshot> => call('POST', '/refresh'),
        updateSettings: (input: Partial<import('@runhq/server-protocol').ClaudeAccountsSettings>): Promise<Snapshot> => call('PUT', '/settings', input),
        /** Make an account the live one — every coder in the workspace moves to it. */
        activate: (accountId: string): Promise<Snapshot> => call('POST', `/${encodeURIComponent(accountId)}/activate`),
        /** Revoke an account's sign-in and forget it. */
        remove: (accountId: string): Promise<Snapshot> => call('DELETE', `/${encodeURIComponent(accountId)}`),
        /** Begin signing another account in: answers with the sign-in link in `add`. */
        startAdd: (): Promise<Snapshot> => call('POST', '/add/start'),
        submitAddCode: (code: string): Promise<Snapshot> => call('POST', '/add/code', { code }),
        cancelAdd: (): Promise<Snapshot> => call('POST', '/add/cancel'),
        /** Add the RunHQ pool: every Claude coder moves onto the accounts RunHQ holds. */
        addRunhq: (): Promise<Snapshot> => call('POST', '/runhq'),
        /** Back to the RunHQ pool, already added. */
        activateRunhq: (): Promise<Snapshot> => call('POST', '/runhq/activate'),
        /** Take RunHQ pool off this workspace and revoke its token. */
        removeRunhq: (): Promise<Snapshot> => call('DELETE', '/runhq'),
        /** Fired whenever the pool moves; receivers refetch `get()`. */
        onChanged: (callback: (data: { at: number }) => void): UnsubscribeFn => ws.on('server:claude-accounts:changed', callback),
      };
    })(),

    /**
     * The owner's own model providers, the role mapping, and each project's
     * coder gateway (Server settings › AI models, Project settings › Coder
     * gateway). Owner and administrators only. A key or token is sent on a
     * write and never comes back: a view says only whether one is set.
     */
    serverAi: (() => {
      type Listing = import('@runhq/server-protocol').ModelProvidersResponse;
      type Outcome = import('@runhq/server-protocol').ModelProviderOutcome;
      type Gateway = import('@runhq/server-protocol').CoderGatewayView;
      const call = async <T,>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> => {
        const res = await fetch(ws.buildUrl(`/api${path}`), {
          method,
          headers: ws.getHeaders(body === undefined ? undefined : 'application/json'),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || result.success !== true) {
          const err = new Error(result.error || `HTTP ${res.status}`) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        return result.data as T;
      };
      const provider = (id: string) => `/server-ai/providers/${encodeURIComponent(id)}`;
      const gateway = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/coder-gateway`;
      return {
        list: (): Promise<Listing> => call('GET', '/server-ai/providers'),
        /** Add a provider; it is tested at once unless `test: false`. */
        add: (input: import('@runhq/server-protocol').ModelProviderInput): Promise<Outcome> => call('POST', '/server-ai/providers', input),
        /** Edit: `apiKey` string sets, null clears, absent keeps. */
        update: (id: string, input: import('@runhq/server-protocol').ModelProviderPatch): Promise<Outcome> => call('PATCH', provider(id), input),
        remove: (id: string): Promise<Listing> => call('DELETE', provider(id)),
        test: (id: string, model?: string): Promise<Outcome> => call('POST', `${provider(id)}/test`, model ? { model } : {}),
        /** The whole role mapping. */
        setRoles: (mapping: import('@runhq/server-protocol').ModelRoleMapping): Promise<Listing> => call('PUT', '/server-ai/roles', mapping),
        getCoderGateway: (projectId: string): Promise<Gateway> => call('GET', gateway(projectId)),
        /** Set or remove either side (`null` removes it; absent leaves it). */
        setCoderGateway: (projectId: string, input: import('@runhq/server-protocol').CoderGatewayInput): Promise<Gateway> => call('PUT', gateway(projectId), input),
        clearCoderGateway: (projectId: string): Promise<Gateway> => call('DELETE', gateway(projectId)),
      };
    })(),

    /**
     * Settings › GitHub (Community): which credential the server talks to
     * GitHub with, and the owner's saved personal access token. The token is
     * sent on save and never comes back.
     */
    githubCredentials: (() => {
      type Status = import('@runhq/server-protocol').GitHubCredentialStatus;
      const call = async (method: 'GET' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<Status> => {
        const res = await fetch(ws.buildUrl(`/api/settings/github${path}`), {
          method,
          headers: ws.getHeaders(body === undefined ? undefined : 'application/json'),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || result.success !== true) {
          const err = new Error(result.error || `HTTP ${res.status}`) as Error & { status?: number; code?: string };
          err.status = res.status;
          if (typeof result.code === 'string') err.code = result.code;
          throw err;
        }
        return result.data as Status;
      };
      return {
        get: (): Promise<Status> => call('GET', ''),
        /** Verified against GitHub, then saved; a refused token throws GitHub's verdict. */
        saveToken: (input: { token: string; apiBaseUrl?: string | null }): Promise<Status> => call('PUT', '/token', input),
        /** Forget the saved token (the GitHub CLI login, if any, takes over). */
        clearToken: (): Promise<Status> => call('DELETE', '/token'),
      };
    })(),

    /**
     * Approval gates: agent actions held until
     * a person says yes — a host off the egress allowlist, a deploy, a protected
     * push, a sandbox escape. `list` answers only what the caller may answer;
     * `agent-approvals:changed` carries nothing, so receivers re-read.
     */
    agentApprovals: (() => {
      type Approval = import('@runhq/server-protocol').AgentApproval;
      type Decision = import('@runhq/server-protocol').AgentApprovalDecision;
      const call = async <T,>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
        const res = await fetch(ws.buildUrl(`/api/agent-approvals${path}`), {
          method,
          headers: ws.getHeaders(body === undefined ? undefined : 'application/json'),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok || result.success !== true) {
          const err = new Error(result.error || `HTTP ${res.status}`) as Error & { status?: number };
          err.status = res.status;
          throw err;
        }
        return result.data as T;
      };
      return {
        list: async (filter: { projectId?: string; jobId?: string } = {}): Promise<Approval[]> => {
          const query = new URLSearchParams();
          if (filter.projectId) query.set('projectId', filter.projectId);
          if (filter.jobId) query.set('jobId', filter.jobId);
          const qs = query.toString();
          return (await call<Approval[] | undefined>('GET', qs ? `?${qs}` : '')) ?? [];
        },
        answer: async (id: string, decision: Decision): Promise<void> => {
          await call<unknown>('POST', `/${encodeURIComponent(id)}`, { decision });
        },
        /** Fired whenever the queue moves; receivers re-read `list()`. */
        onChanged: (callback: () => void): UnsubscribeFn => ws.on('server:agent-approvals:changed', callback),
      };
    })(),

    /**
     * The member's own browser on their own computer, through a remote-browser provider: theirs alone to list,
     * connect and disconnect. What a job does in it the team may read; only the member instructs it, and approvals are
     * answered on their computer, never here. Every call is the signed-in member's.
     */
    remoteBrowser: (() => {
      const call = memberCall;
      type List = import('@runhq/server-protocol').RemoteBrowserList;
      type Browser = import('@runhq/server-protocol').RemoteBrowser;
      type JobBrowser = import('@runhq/server-protocol').JobBrowser;
      type ScreenMessage = import('@runhq/server-protocol').RemoteBrowserScreenMessage;
      return {
        list: (): Promise<List> => call('GET', '/remote-browsers'),
        /** Whose a pairing link is (the computer, its provider account server, its key), read before anything is paired. */
        previewPair: (link: string): Promise<import('@runhq/server-protocol').RemoteBrowserPairingPreview> => call('POST', '/remote-browsers/preview', { link }),
        /**
         * Connects the member's browser from the provider's pairing link (its one-click connect, or pasted), once they confirmed
         * which computer it is: `confirm` is the preview's `fingerprint`; the server refuses a pairing without it.
         */
        pair: (link: string, confirm: string): Promise<Browser> => call('POST', '/remote-browsers', { link, confirm }),
        setPreferred: (id: string): Promise<void> => call('POST', `/remote-browsers/${encodeURIComponent(id)}/preferred`),
        remove: (id: string): Promise<void> => call('DELETE', `/remote-browsers/${encodeURIComponent(id)}`),
        /** The job's browser, as the member it is for sees it (anyone else is refused). */
        forJob: (jobId: string): Promise<JobBrowser> => call('GET', `/jobs/${encodeURIComponent(jobId)}/browser`),
        /** What the job did in the browser, step by step (anyone on the team who may read the job). */
        steps: (jobId: string): Promise<import('@runhq/server-protocol').JobBrowserStep[]> => call('GET', `/jobs/${encodeURIComponent(jobId)}/browser/steps`),
        onStep: (callback: (data: { jobId: string; step: import('@runhq/server-protocol').JobBrowserStep }) => void): UnsubscribeFn => ws.on('server:remote-browser:step', callback),
        /** "Done": the member did what the job asked at the page (its member only). */
        resume: (jobId: string): Promise<void> => call('POST', `/jobs/${encodeURIComponent(jobId)}/browser/resume`),
        /** Asks the browser's provider extension again how it is set (after the member changed its approvals there). */
        recheck: (id: string): Promise<Browser> => call('POST', `/remote-browsers/${encodeURIComponent(id)}/recheck`),
        // Fire-and-forget: frames and errors come back as remote-browser:screen / error events. View only.
        startScreen: (jobId: string, width: number, height: number): void => ws.sendRaw({ type: 'remote-browser:screen:start', jobId, width, height }),
        stopScreen: (jobId: string): void => ws.sendRaw({ type: 'remote-browser:screen:stop', jobId }),
        /** The frame was shown: the provider sends the next one (one in flight). */
        ackScreen: (jobId: string, frameId: number): void => ws.sendRaw({ type: 'remote-browser:screen:ack', jobId, frameId }),
        onScreen: (callback: (data: { jobId: string; message: ScreenMessage }) => void): UnsubscribeFn => ws.on('server:remote-browser:screen', callback),
        onChanged: (callback: (data: { jobId?: string; browsers?: true }) => void): UnsubscribeFn => ws.on('server:remote-browser:changed', callback),
        onNeedsYou: (callback: (data: { jobId: string; projectId: string; jobName: string | null; reason: string }) => void): UnsubscribeFn => ws.on('server:remote-browser:needs-you', callback),
      };
    })(),

    /**
     * The team browser: one real Chrome in this workspace, signed in to the TEAM's accounts, which
     * every job of the workspace (never a customer ticket's) and every member can use. Its switch is a server setting
     * (`serverSettings.update({ teamBrowser })`). The live view is on the socket: one per connection, a JPEG frame in
     * flight at a time (acknowledged once drawn); the page's mouse and keyboard go back with `input`, in page pixels.
     */
    teamBrowser: (() => {
      type State = import('@runhq/server-protocol').TeamBrowserState;
      type Target = import('@runhq/server-protocol').TeamBrowserScreenTarget;
      type Input = import('@runhq/server-protocol').TeamBrowserInput;
      type ScreenMessage = import('@runhq/server-protocol').RemoteBrowserScreenMessage;
      return {
        /** On, installed, running, why it could not start, its tabs. */
        get: (): Promise<State> => memberCall('GET', '/team-browser'),
        /** Signs the team out of everything (its profile is deleted). Needs manage_roles. */
        signOut: (): Promise<void> => memberCall('POST', '/team-browser/sign-out'),
        /** Closes one page open in it (any of `get().tabs`). Needs manage_roles. */
        closeTab: (tabId: string): Promise<void> => memberCall('POST', `/team-browser/tabs/${encodeURIComponent(tabId)}/close`),
        /** Closes the browser; it starts again when a job or a member next uses it. Sign-ins stay. Needs manage_roles. */
        close: (): Promise<void> => memberCall('POST', '/team-browser/close'),
        /** Closes the browser and starts it again. Sign-ins stay. Needs manage_roles. */
        restart: (): Promise<void> => memberCall('POST', '/team-browser/restart'),
        /** Closes one of a job's tabs (by the number the job's tabs are listed with). */
        closeJobTab: (jobId: string, tabId: number): Promise<void> =>
          memberCall('POST', `/jobs/${encodeURIComponent(jobId)}/team-browser/tabs/${tabId}/close`),
        /** A member who may act on the job answers the action it holds for a team member's OK. */
        answer: (jobId: string, approvalId: string, allow: boolean): Promise<void> =>
          memberCall('POST', `/jobs/${encodeURIComponent(jobId)}/team-browser/approval`, { approvalId, allow }),
        /** "Done": someone did what the job asked at the page. */
        done: (jobId: string): Promise<void> => memberCall('POST', `/jobs/${encodeURIComponent(jobId)}/team-browser/done`),
        /** "Not now" to the job's request to turn the team browser on: the job is told, and does not ask again. */
        declineTurnOn: (jobId: string): Promise<void> => memberCall('POST', `/jobs/${encodeURIComponent(jobId)}/team-browser/turn-on/decline`),
        // Fire-and-forget: frames come back as team-browser:screen, refusals as TEAM_BROWSER errors (onError).
        /** width/height: the pane in device pixels; density: devicePixelRatio (the page is laid out at the pane, 1:1). */
        startScreen: (target: Target, width: number, height: number, density?: number): void =>
          ws.sendRaw({ type: 'team-browser:screen:start', target, width, height, ...(density ? { density } : {}) }),
        /** The pane changed size: the page is laid out again at it. */
        resizeScreen: (width: number, height: number, density: number): void => ws.sendRaw({ type: 'team-browser:screen:resize', width, height, density }),
        stopScreen: (): void => ws.sendRaw({ type: 'team-browser:screen:stop' }),
        /** The frame was shown: the next one comes (one in flight). */
        ackScreen: (frameId: number): void => ws.sendRaw({ type: 'team-browser:screen:ack', frameId }),
        /** The member's mouse or keyboard on the page they watch (the server lets only who may act on it). */
        input: (input: Input): void => ws.sendRaw({ type: 'team-browser:input', input }),
        /** The live view's address bar: an http(s) address, opened in the watched tab. */
        goTo: (url: string): void => ws.sendRaw({ type: 'team-browser:goto', url }),
        /** Back, forward, reload or stop on the watched tab (its errors come as the live view's errors). */
        navigate: (action: 'back' | 'forward' | 'reload' | 'stop'): void => ws.sendRaw({ type: 'team-browser:nav', action }),
        /** OK / Cancel on the page's alert, confirm or prompt (with a prompt's text). */
        answerDialog: (accept: boolean, text?: string): void => ws.sendRaw({ type: 'team-browser:dialog', accept, ...(text !== undefined ? { text } : {}) }),
        onScreen: (callback: (message: ScreenMessage) => void): UnsubscribeFn =>
          ws.on('server:team-browser:screen', (data: { message: ScreenMessage }) => callback(data.message)),
        /** What the server refused of this connection's live view (start, input, goto), in its words. */
        onError: (callback: (message: string) => void): UnsubscribeFn =>
          ws.on('error', (data: { code?: string; message?: string }) => {
            if (data?.code === 'TEAM_BROWSER') callback(data.message || 'The team browser failed');
          }),
      };
    })(),

    /**
     * The member's own computers enrolled for RunHQ Browser in this workspace: theirs
     * alone. Enrolling registers the public key the desktop made; the link itself is the desktop's.
     */
    desktopBrowser: {
      list: (): Promise<DesktopBrowserList> => memberCall('GET', '/desktop-browsers'),
      enroll: (name: string, publicKey: string): Promise<{ id: string }> => memberCall('POST', '/desktop-browsers', { name, publicKey }),
      remove: (id: string): Promise<void> => memberCall('DELETE', `/desktop-browsers/${encodeURIComponent(id)}`),
      /** The member's computers changed (enrolled, removed, came online or went offline): receivers refetch `list()`. */
      onChanged: (callback: () => void): UnsubscribeFn =>
        ws.on('server:remote-browser:changed', (data: { browsers?: true }) => {
          if (data?.browsers) callback();
        }),
    },

    // =========================================================================
    // Jobs (redesign)
    // =========================================================================
    jobs: {
      list: async (filters?: { projectId?: string; agentId?: string; active?: boolean; serverId?: string; includeArchived?: boolean }) => {
        if (!ws.serverUrl) return [];
        const params = new URLSearchParams();
        if (filters?.projectId) params.set('tankId', filters.projectId);
        if (filters?.agentId) params.set('agentId', filters.agentId);
        if (filters?.active) params.set('active', 'true');
        if (filters?.serverId) params.set('serverId', filters.serverId);
        // Archived rows are filtered out server-side unless asked for; the
        // archived list is the one caller that wants them.
        if (filters?.includeArchived) params.set('includeArchived', 'true');
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(ws.buildUrl(`/api/jobs${qs}`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      /**
       * Same query as `list`, but every failure THROWS.
       *
       * `list` maps a disconnected transport and any non-2xx alike to `[]`,
       * which is fine for populating a view and wrong for anything that treats
       * emptiness as evidence. The build launcher asks "did a job land for this
       * project?" before deleting the project again — there, "the server
       * returned 503" must not read as "no jobs exist".
       */
      listOrThrow: async (filters?: { projectId?: string; agentId?: string; active?: boolean; serverId?: string }) => {
        if (!ws.serverUrl) throw new Error('Not connected');
        const params = new URLSearchParams();
        if (filters?.projectId) params.set('tankId', filters.projectId);
        if (filters?.agentId) params.set('agentId', filters.agentId);
        if (filters?.active) params.set('active', 'true');
        if (filters?.serverId) params.set('serverId', filters.serverId);
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(ws.buildUrl(`/api/jobs${qs}`), { headers: ws.getHeaders() });
        if (!res.ok) throw new Error(`Failed to list jobs: ${res.status}`);
        const result = await res.json();
        return result.data || [];
      },
      get: async (jobId: string) => {
        // Not "this job is absent" — we never asked. Returning null here made a
        // lookup raced against the initial connection indistinguishable from a
        // 404, and `ensureJob` remembers a 404 forever. Throwing matches the
        // other workspace-scoped calls in this file.
        if (!ws.serverUrl) throw new Error('Not connected');
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}`), { headers: ws.getHeaders() });
        // null means "this job does not exist" and NOTHING else. `ensureJob`
        // reads a null as a definitive miss and remembers it for the life of
        // the store, so folding a 503/403/500 in here turns one bad moment into
        // a job that can never be fetched again. Those are transient, and the
        // caller's catch already says so — it just never saw them.
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`Failed to fetch job ${jobId}: ${res.status} ${res.statusText}`);
        const result = await res.json();
        return result.data || null;
      },
      create: async (data: { agentId?: string; projectId: string; todoId?: string; name?: string; createBranch?: boolean; command?: string; origin?: ToolId; coder?: NewJobCoderChoice }) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/jobs'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify(data),
        });
        if (!res.ok) throw new Error(`Failed to create job: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      rename: async (jobId: string, name: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}`), {
          method: 'PATCH',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ name }),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      /**
       * Re-name the job from what it has been doing lately (the server reads
       * its recent conversation and asks the labeling model). Answers the
       * renamed job, or the server's reason it could not name it.
       */
      generateName: async (jobId: string): Promise<{ job: Job } | { error: string }> => {
        if (!ws.serverUrl) return { error: 'Not connected to the server' };
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/name/generate`), {
          method: 'POST',
          headers: ws.getHeaders(),
        });
        const result = await res.json().catch(() => null);
        if (!res.ok || !result?.data) return { error: result?.error || `Failed to generate a name: ${res.status}` };
        return { job: result.data };
      },
      /**
       * End a job's session. `cleanupWorktree` REQUESTS that the worktree be
       * removed too; the server re-derives whether that's safe and may decline,
       * so the answer carries what it actually did (`worktree`), not what was
       * asked for.
       */
      close: async (jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/close`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ cleanupWorktree: opts?.cleanupWorktree === true, discardWork: opts?.discardWork === true }),
        });
        if (!res.ok) return null;
        const result = await res.json();
        if (!result.data) return null;
        return { job: result.data, worktree: result.worktree ?? null };
      },

      /**
       * Would ending this session be able to clean its worktree up? Asks the
       * server's own guard so the dialog and the close path share one predicate.
       * Null when the answer can't be had — never read as permission.
       */
      worktreeCleanupVerdict: async (jobId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/worktree-cleanup`), {
          headers: ws.getHeaders(),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      viewed: async (jobId: string) => {
        if (!ws.serverUrl) return;
        fetch(ws.buildUrl(`/api/jobs/${jobId}/viewed`), {
          method: 'POST',
          headers: ws.getHeaders(),
        }).catch(() => {});
      },
      /**
       * Delete a job for good. `cleanupWorktree` REQUESTS that its worktree go
       * too, exactly as on `close`; the answer's `worktree` is what the server
       * actually did. `'busy'` when another delete of it is already running
       * (409); null when the delete itself failed.
       */
      delete: async (jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}`), {
          method: 'DELETE',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ cleanupWorktree: opts?.cleanupWorktree === true, discardWork: opts?.discardWork === true }),
        });
        if (res.status === 409) return 'busy' as const;
        if (!res.ok) return null;
        const result = await res.json().catch(() => null);
        return { worktree: result?.worktree ?? null };
      },
      reorder: async (jobIds: string[]) => {
        if (!ws.serverUrl) return;
        const res = await fetch(ws.buildUrl('/api/jobs/reorder'), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ jobIds }),
        });
        // A refused order must reach the store, which undoes the drop.
        if (!res.ok) {
          const body = await res.json().catch(() => null) as { error?: string } | null;
          throw new Error(`Failed to reorder jobs: ${res.status}${body?.error ? ` ${body.error}` : ''}`);
        }
      },
      setOwner: async (jobId: string, ownerUserId: string | null) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/owner`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ ownerUserId }),
        });
        // A refused reassignment (403: not this member's job to hand out)
        // must reach the store, which undoes the optimistic regroup.
        if (!res.ok) {
          const body = await res.json().catch(() => null) as { error?: string } | null;
          throw new Error(`Failed to set job owner: ${res.status}${body?.error ? ` ${body.error}` : ''}`);
        }
        const result = await res.json();
        return result.data || null;
      },
      setArchived: async (jobId: string, archived: boolean) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/archive`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ archived }),
        });
        if (!res.ok) throw new Error(`Failed to ${archived ? 'archive' : 'unarchive'} job: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      setPinned: async (jobId: string, pinned: boolean) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/pin`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ pinned }),
        });
        if (!res.ok) throw new Error(`Failed to ${pinned ? 'pin' : 'unpin'} job: ${res.status}`);
        const result = await res.json();
        return result.data || null;
      },
      transcript: async (jobId: string): Promise<JobTranscriptResult> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/transcript`), { headers: ws.getHeaders() });
        const body = await res.json().catch(() => ({}));
        if (res.status === 403) return { success: false, refused: true, error: body.error ?? 'Permission denied' };
        if (!res.ok) return { success: false, error: body.error ?? `Couldn't read the conversation (${res.status})` };
        return { success: true, coder: body.coder ?? null, sessionId: body.sessionId ?? null, events: body.events ?? [] };
      },
      transcriptArchive: async (jobId: string, cursor: { anchor: string } | { through: string } | { before: number }): Promise<JobTranscriptArchiveResult> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        const params = new URLSearchParams(
          'anchor' in cursor ? { anchor: cursor.anchor } : 'through' in cursor ? { through: cursor.through } : { before: String(cursor.before) },
        );
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/transcript/archive?${params}`), { headers: ws.getHeaders() });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { success: false, error: body.error ?? `Couldn't read the earlier conversation (${res.status})` };
        return body as JobTranscriptArchiveResult;
      },
      transcriptOutline: async (jobId: string, cursor: { anchor: string } | { through: string } | { before: number }): Promise<ClaudeReplayOutlineResult> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        const params = new URLSearchParams(
          'anchor' in cursor ? { anchor: cursor.anchor } : 'through' in cursor ? { through: cursor.through } : { before: String(cursor.before) },
        );
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/transcript/outline?${params}`), { headers: ws.getHeaders() });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { success: false, error: body.error ?? `Couldn't read the earlier conversation (${res.status})` };
        return body as ClaudeReplayOutlineResult;
      },
      searchChat: async (projectId: string, q: string): Promise<string[]> => {
        if (!ws.serverUrl) return [];
        const params = new URLSearchParams({ tankId: projectId, q });
        const res = await fetch(ws.buildUrl(`/api/jobs/search-chat?${params}`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      getConversations: async (jobId: string) => {
        if (!ws.serverUrl) return [];
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/conversations`), { headers: ws.getHeaders() });
        if (!res.ok) return [];
        const result = await res.json();
        return result.data || [];
      },
      createWorktree: async (jobId: string, slug?: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/worktree`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ slug }),
        });
        if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.error || `Failed: ${res.status}`); }
        const result = await res.json();
        return result.data || null;
      },
      deleteWorktree: async (jobId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/worktree`), { method: 'DELETE', headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      getDiff: async (jobId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/diff`), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      allocatePreview: async (jobId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/preview`), { method: 'POST', headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      releasePreview: async (jobId: string) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/preview`), { method: 'DELETE', headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return result.data || null;
      },
      /**
       * Ask the workspace to open a PR for a job's branch.
       *
       * Omit `confirm` for the FIRST click: the server only preflights and
       * answers with a `code` telling the UI which dialog to show. Pass `confirm`
       * once the user has accepted that dialog. The two fields are deliberately
       * separate signals of intent:
       *  - passing `confirm` at all = "go ahead and push, then open the PR";
       *  - `confirm.commitMessage`  = "AND commit my working tree first".
       * A push-only confirmation must NOT carry a message, or the server would
       * commit files the user never agreed to commit (the tree can go dirty
       * between the click and the server reading it).
       */
      openPr: async (jobId: string, confirm?: { commitMessage?: string }) => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/open-pr`), {
          method: 'POST',
          headers: { ...ws.getHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify(
            confirm
              ? { confirmed: true, ...(confirm.commitMessage ? { commitMessage: confirm.commitMessage } : {}) }
              : {},
          ),
        });
        if (!res.ok) return null;
        const result = await res.json();
        return result as OpenPrResult;
      },
      /**
       * Say something to a job's coder — the message lands in the job's chat and
       * its coder is driven to act on it, resuming one that is not running (the
       * server's own chat-message trigger; see POST /api/jobs/:id/message).
       *
       * `dispatched: false` means no coder run started (the job's graph launches
       * no coder, or the server is at its run cap): the message is recorded but
       * nothing is working on it, and callers must say so. null on a transport
       * or permission failure, with the server's reason in `error`.
       */
      sendMessage: async (
        jobId: string,
        text: string,
      ): Promise<{ dispatched: boolean; jobId: string; channelId: string } | { error: string } | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/message`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ text }),
        });
        const result = await res.json().catch(() => null);
        if (!res.ok) return { error: (result?.error as string) ?? `Request failed (${res.status})` };
        return (result?.data ?? null) as { dispatched: boolean; jobId: string; channelId: string } | null;
      },
      /**
       * Switch the job's coder — Claude Code ⇄ Codex — in place (same job,
       * worktree, branch and chat). The server stops the running coder,
       * rewrites the job's workflow to the other one and starts it the way
       * Run would; `started: false` means it was switched but nothing is at
       * work yet (a finished or queued job, or a start that could not
       * happen). `error` carries the server's reason (`code`: not_logged_in |
       * active_run | no_coder | already) — a refusal, never a switch.
       */
      /** What New job offers for the job's coder (Claude Code / Codex and their models), and the caller's last pick. null on failure. */
      coderOptions: async (): Promise<NewJobCoderOptions | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl('/api/coders/new-job'), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json().catch(() => null);
        return (result?.data ?? null) as NewJobCoderOptions | null;
      },
      switchCoder: async (
        jobId: string,
        kind: 'claude' | 'codex',
      ): Promise<({ job: Job } & JobCoderSwitchResult) | { error: string; code?: string } | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/coder`), {
          method: 'POST',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ kind }),
        });
        const result = await res.json().catch(() => null);
        if (!res.ok) return { error: (result?.error as string) ?? `Request failed (${res.status})`, code: result?.code as string | undefined };
        return (result?.data ?? null) as ({ job: Job } & JobCoderSwitchResult) | null;
      },
      /**
       * The task branch's readiness to become a PR, read from the workspace's own
       * git. Powers the "commit & push, then open PR" dialog. null when the job
       * has no on-disk worktree (older shared-checkout jobs) or on a fetch error.
       */
      getBranchWorkState: async (jobId: string): Promise<BranchWorkState | null> => {
        if (!ws.serverUrl) return null;
        const res = await fetch(ws.buildUrl(`/api/jobs/${jobId}/branch-work-state`), { headers: ws.getHeaders() });
        if (!res.ok) return null;
        const result = await res.json();
        return (result?.data ?? null) as BranchWorkState | null;
      },
      onCreated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:job:created', callback),
      onUpdated: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:job:updated', callback),
      onClosed: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:job:closed', callback),
      onDeleted: (callback: (data: any) => void): UnsubscribeFn => ws.on('server:job:deleted', callback),
      /** Subscribe to workflow engine run/step events for any job on this server. */
      onWorkflowEvent: (callback: (event: any) => void): UnsubscribeFn => ws.on('server:workflow:event', callback),
      /** Fired when a job-scoped design run saves a new workflow fork. */
      /**
       * `coderTerminal` is the coder the job's graph declares after the
       * change (null when it launches none; absent from an older server), so
       * a pane can follow a coder switch without a round trip.
       */
      onJobWorkflowUpdated: (
        callback: (data: { jobId: string; updatedAt: number; channelId: string; coderTerminal?: { label: string; kind: 'claude' | 'codex' } | null }) => void,
      ): UnsubscribeFn => ws.on('server:jobWorkflow:updated', callback),

      // ----- M2 canvas-state stream (per-channel) ------------------------------
      // The control room's canvas subscribes to a single channelId and receives
      // a strictly-ordered stream of frames `{ channelId, runId, seq, event }`.
      // On reconnect the client passes back the high-water (runId, seq) it has
      // seen so the server can replay missed events; if too much was buffered
      // the server emits `workflow:state:lagged` and the client must re-fetch
      // via REST.

      /** Live state frames for the subscribed channel. */
      onWorkflowStateEvent: (
        callback: (msg: { channelId: string; runId: string; seq: number; event: any }) => void,
      ): UnsubscribeFn => ws.on('server:workflow:state:event', callback),

      /** Server has finished delivering replay/backfill events. */
      onWorkflowStateReplayDone: (
        callback: (msg: { channelId: string }) => void,
      ): UnsubscribeFn => ws.on('server:workflow:state:replay_done', callback),

      /** Server's per-subscriber buffer overflowed; client must REST-replay. */
      onWorkflowStateLagged: (
        callback: (msg: { channelId: string; runId: string }) => void,
      ): UnsubscribeFn => ws.on('server:workflow:state:lagged', callback),

      /**
       * Subscribe to the canvas-state stream for `channelId`. `lastSeenSeq`
       * is the high-water list of `(runId, seq)` pairs the client already
       * holds — the server uses it to decide what to replay.
       */
      subscribeWorkflowState: (
        channelId: string,
        lastSeenSeq: Array<{ runId: string; seq: number }>,
      ): void => {
        ws.sendRaw({ type: 'workflow:state:subscribe', channelId, lastSeenSeq });
      },

      /** Tear down the canvas-state subscription for `channelId`. */
      unsubscribeWorkflowState: (channelId: string): void => {
        ws.sendRaw({ type: 'workflow:state:unsubscribe', channelId });
      },
    },

    // =========================================================================
    // GitHub — PR audit lifecycle pushes. REST lives in the client's githubApi;
    // only the live event surface is exposed here.
    // =========================================================================
    github: {
      /** Fired whenever a PR audit starts, completes, or errors. */
      onPrAuditUpdated: (callback: (data: { audit: any }) => void): UnsubscribeFn =>
        ws.on('server:pr-audit:updated', callback),
      /** Fired when a job's branch is linked to a GitHub PR (drives the live "PR #N" chip). */
      onPrLinked: (callback: (data: import('@runhq/server-protocol').PrLinkedPayload) => void): UnsubscribeFn =>
        ws.on('server:pr:linked', callback),
      /**
       * Fired when the server moved a ref (PR merge/link, base-sync, worktree
       * delete) that may have changed branches' merge signals. An invalidation,
       * not a value — the branch-status store revalidates what it tracks.
       */
      onBranchStatusInvalidated: (callback: (data: import('@runhq/server-protocol').BranchStatusInvalidatedPayload) => void): UnsubscribeFn =>
        ws.on('server:branch-status:invalidated', callback),
      /**
       * Fired after the workspace reconciled a project's LOCAL base branch with
       * origin because the base moved on GitHub outside the UI's Merge button
       * (a push straight to the base, a PR merged on github.com). Carries the
       * same result a UI merge returns to its caller — there is no caller here,
       * so every viewer hears it, and a FAILED sync (the checkout the preview
       * serves from is still stale) is what must not go unseen.
       */
      onBaseBranchSynced: (callback: (data: import('@runhq/server-protocol').BaseBranchSyncedPayload) => void): UnsubscribeFn =>
        ws.on('server:base-branch:synced', callback),
      /**
       * Fired when the server finishes measuring one worktree's disk size or
       * base divergence in the background. The worktree list is served without
       * waiting on those (rows arrive with `sizePending` / `divergencePending`);
       * this carries the worktree's complete current metrics to overwrite them.
       */
      onWorktreeMetricsUpdated: (callback: (data: import('@runhq/server-protocol').WorktreeMetricsUpdatedPayload) => void): UnsubscribeFn =>
        ws.on('server:worktree-metrics:updated', callback),
      /**
       * Fired when a merge starts or ends for a PR, so every viewer's Merge
       * button agrees — and can name who is merging it.
       */
      onPrMergeChange: (callback: (data: import('@runhq/server-protocol').PrMergeChangePayload) => void): UnsubscribeFn =>
        ws.on('server:pr-merge:change', callback),
      /**
       * Fired when auto-merge ("Merge when ready") reaches a different conclusion
       * about a branch: waiting on the audit, refused by GitHub, merged…
       */
      onAutoMergeStatus: (callback: (data: { status: import('@runhq/server-protocol').AutoMergeStatus }) => void): UnsubscribeFn =>
        ws.on('server:auto-merge:status', callback),
      /** Fired on every PR-preview lifecycle transition (preparing/starting/ready/failed/stopped). */
      onPrPreviewStatus: (callback: (data: import('@runhq/server-protocol').PrPreviewStatePayload) => void): UnsubscribeFn =>
        ws.on('server:pr-preview:status', callback),
    },

    // =========================================================================
    // Browser session — persists "last-connected server" across reloads. Uses
    // platform().storage (web: localStorage; native: AsyncStorage) so the same
    // code path works on both. All four methods are already async (matching
    // Electron's IPC contract), so promoting them to async storage is a pure
    // type-preserving change.
    // =========================================================================
    session: {
      load: async (): Promise<{
        lastServerId?: string;
        lastServerName?: string;
        lastServerUrl?: string;
        isLocalServer?: boolean;
        connectedAt?: number;
      } | null> => {
        try {
          const data = await platform().storage.get('server-session');
          return data ? JSON.parse(data) : null;
        } catch {
          return null;
        }
      },

      save: async (session: {
        lastServerId?: string;
        lastServerName?: string;
        lastServerUrl?: string;
        isLocalServer?: boolean;
      }): Promise<{ success: boolean }> => {
        try {
          const existing = await platform().storage.get('server-session');
          const existingData = existing ? JSON.parse(existing) : {};
          const newData = { ...existingData, ...session, connectedAt: Date.now() };
          await platform().storage.set('server-session', JSON.stringify(newData));
          return { success: true };
        } catch {
          return { success: false };
        }
      },

      clear: async (): Promise<{ success: boolean }> => {
        try {
          await platform().storage.remove('server-session');
          return { success: true };
        } catch {
          return { success: false };
        }
      },

      get: async (): Promise<{
        lastServerId?: string;
        lastServerName?: string;
        lastServerUrl?: string;
        isLocalServer?: boolean;
        connectedAt?: number;
      } | null> => {
        try {
          const data = await platform().storage.get('server-session');
          return data ? JSON.parse(data) : null;
        } catch {
          return null;
        }
      },
    },

    // =========================================================================
    // Cloud (web implementation - uses console API)
    // =========================================================================
    cloud: {
      discoverServer: async (_serverId: string, _token: string) => null,

      getTemplates: async () => {
        try {
          const res = await fetch(`${apiUrl()}/api/templates`);
          if (!res.ok) return [];
          const data = await res.json();
          return data.templates || [];
        } catch {
          return [];
        }
      },

      getServers: async () => {
        if (IS_COMMUNITY) {
          // Community: one server, this page's origin (edition/singleServer.ts).
          const [{ loadSingleServer, singleServerListing }, { useLocalAuthStore }] = await Promise.all([
            import('../edition/singleServer'),
            import('../edition/localAuth'),
          ]);
          try {
            const server = await loadSingleServer();
            return { servers: [singleServerListing(server, useLocalAuthStore.getState().state?.user?.role)], limits: null };
          } catch (err) {
            return { servers: [], limits: null, error: String(err) };
          }
        }
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { servers: [], limits: null };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers`, {
          });
          // A list that could not be loaded says so (`error`): an empty list
          // alone reads as "this account has no workspaces", and onboarding
          // provisions a machine on exactly that reading.
          if (!res.ok) {
            console.error('[serverApi] Failed to fetch servers:', res.status);
            return { servers: [], limits: null, error: `HTTP ${res.status}` };
          }
          const data = await res.json();
          return {
            servers: data.data || data.servers || [],
            limits: data.limits || null,
          };
        } catch (err) {
          console.error('[serverApi.cloud.getServers] Error:', err);
          return { servers: [], limits: null, error: String(err) };
        }
      },

      getAuthState: async () => {
        const authState = useAuthStore.getState();
        const user = authState.user
          ? { id: authState.user.id, email: authState.user.email, name: authState.user.username || authState.user.name || authState.user.email, picture: authState.user.avatarUrl }
          : null;
        return {
          isAuthenticated: authState.isAuthenticated,
          isLoggedIn: authState.isAuthenticated,
          user,
          token: authState.token,
        };
      },

      getServerMembers: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/members`, {
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, members: data.data || data.members || [] };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      inviteServerMember: async (serverId: string, input: string, role: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const payload = input.includes('@')
            ? { email: input, role }
            : { username: input, role };
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/invite`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          });
          if (!res.ok) {
            // `{ error, code }` — `code` is what a plan refusal is keyed on (`plan_has_no_team`).
            const body = await res.json().catch(() => null) as { error?: string; code?: string } | null;
            return { success: false, error: body?.error || `HTTP ${res.status}`, code: body?.code };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getSentInvites: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated', invites: [] };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/invites`, {
          });
          if (!res.ok) {
            return { success: false, error: `HTTP ${res.status}`, invites: [] };
          }
          const data = await res.json();
          return { success: true, invites: data.invites || [] };
        } catch (err) {
          return { success: false, error: String(err), invites: [] };
        }
      },

      cancelInvite: async (serverId: string, email: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/invites/${encodeURIComponent(email)}`, {
            method: 'DELETE',
          });
          if (!res.ok) {
            return { success: false, error: `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Invite Links (Discord-style shareable links)
      // Routes through the server which checks local role permissions, then proxies to the cloud API.
      // This ensures users with server-level admin roles (not just cloud-level) can create invite links.
      // `serverId` is part of the IPC signature (Electron contract); the web
      // implementation derives the server from the active WebSocket binding.
      createInviteLink: async (_serverId: string, options: { expiresIn?: number; maxUses?: number }) => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected to server' };
        try {
          const res = await fetch(ws.buildUrl('/api/invite-links'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify(options),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            return { success: false, error: (data as any).error || `HTTP ${res.status}`, code: (data as any).code };
          }
          return { success: true, inviteLink: (data as any).inviteLink || data };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getInviteLinks: async (_serverId: string) => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected to server', inviteLinks: [] };
        try {
          const res = await fetch(ws.buildUrl('/api/invite-links'), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            return { success: false, error: `HTTP ${res.status}`, inviteLinks: [] };
          }
          const data = await res.json();
          return { success: true, inviteLinks: (data as any).inviteLinks || [] };
        } catch (err) {
          return { success: false, error: String(err), inviteLinks: [] };
        }
      },

      revokeInviteLink: async (_serverId: string, linkId: string) => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected to server' };
        try {
          const res = await fetch(ws.buildUrl(`/api/invite-links/${linkId}`), {
            method: 'DELETE',
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            return { success: false, error: (data as any).error || `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getInviteLinkInfo: async (code: string) => {
        try {
          const res = await fetch(`${apiUrl()}/api/invite/${code}/info`);
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, invite: data.invite || data };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      acceptInviteLink: async (code: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/invite/${code}/accept`, {
            method: 'POST',
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, serverId: data.serverId };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      removeServerMember: async (serverId: string, userId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/members/${userId}`, {
            method: 'DELETE',
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      resetServerMemberTwoFactor: async (serverId: string, userId: string) => {
        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/members/${userId}/reset-two-factor`, {
            method: 'POST',
          });
          if (!res.ok) {
            const body = await res.json().catch(() => null) as { error?: string } | null;
            return { success: false, error: body?.error || `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      banServerMember: async (serverId: string, userId: string, reason?: string, deleteMessageHours?: number) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/bans`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ userId, reason, deleteMessageHours }),
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getServerBans: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/bans`, {
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, bans: data.bans };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      unbanServerMember: async (serverId: string, userId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/bans/${userId}`, {
            method: 'DELETE',
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      createServer: async (
        name: string,
        deploymentType?: string,
        region?: string,
        tier?: string,
        templateId?: string,
        provider?: string,
        options?: { computerId?: string },
      ) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const body: any = { name };
          if (deploymentType === 'byod') {
            // The user's own machine: no provider, region or machine size —
            // RunHQ sizes nothing there. With `computerId`, one of the
            // member's computers places it.
            body.deploymentType = 'byod';
            if (options?.computerId) body.computerId = options.computerId;
          } else {
            body.provider = provider || 'hetzner';
            if (deploymentType) body.deploymentType = deploymentType;
            if (region) body.region = region;
            if (tier) body.tier = tier;
          }
          if (templateId) body.templateId = templateId;

          const res = await authedFetch(`${apiUrl()}/api/servers`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            const errData = await res.json().catch(() => null);
            // The refusal's `code` travels with it: callers act on the code
            // (e.g. offer "Choose a plan"), never on the wording of `error`.
            const code = typeof errData?.code === 'string' ? errData.code : undefined;
            // `error: 'Server limit reached'` is the same refusal from an API
            // deployed before it carried its code.
            if (code === 'server_limit' || errData?.error === 'Server limit reached') {
              return { success: false, code: 'server_limit', error: `You've reached the maximum of ${errData.maxServers} server${errData.maxServers === 1 ? '' : 's'} for your plan. Upgrade to create more.` };
            }
            if (
              errData?.error === 'byod_unavailable'
              || errData?.error === 'byod_setup_failed'
              || errData?.error === 'computer_not_connected'
            ) {
              return { success: false, error: errData.error, code: errData.error };
            }
            return { success: false, error: errData?.error || `HTTP ${res.status}`, ...(code ? { code } : {}) };
          }
          const data = await res.json();
          return {
            success: true,
            server: data.server || data.data,
            // BYOD only: the one-time command that enrolls the user's machine.
            ...(data.enrollment ? { enrollment: data.enrollment as EditionWire<'byodEnrollment'> } : {}),
          };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      renameServer: async (serverId: string, name: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ name }),
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      setAutoSuspend: async (serverId: string, autoSuspendEnabled: boolean, autoSuspendIdleMinutes?: number) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const body: Record<string, unknown> = { autoSuspendEnabled };
          if (autoSuspendIdleMinutes !== undefined) {
            body.autoSuspendIdleMinutes = autoSuspendIdleMinutes;
          }
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, server: data.server };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      restartMachine: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/server/restart`, {
            method: 'POST',
          });
          if (!res.ok) {
            // The endpoint returns a JSON `{ error, code }` body. Parse it —
            // returning res.text() is what rendered `{"error":"..."}` in the UI.
            // `code` (e.g. 'host_capacity') is what lets the caller offer the
            // Migrate-Host flow instead of a dead-end error string.
            const body = await res.json().catch(() => ({}));
            return { success: false, error: body.error || `HTTP ${res.status}`, code: body.code, busyOp: body.busyOp };
          }
          const data = await res.json();
          return { success: true, status: data.status, url: data.url };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getMigrateHostPreview: async (serverId: string) => {
        const token = useAuthStore.getState().token;
        if (!token) return { success: false, error: 'Not authenticated' };
        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/migrate-host/preview`);
          const body = await res.json().catch(() => ({}));
          if (!res.ok) return { success: false, error: body.error || `HTTP ${res.status}` };
          return body;
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      migrateHost: async (serverId: string) => {
        const token = useAuthStore.getState().token;
        if (!token) return { success: false, error: 'Not authenticated' };
        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/migrate-host`, { method: 'POST' });
          // The endpoint always returns a JSON `{ error, code }` body. Parse it —
          // returning res.text() is what rendered `{"error":"..."}` in the UI.
          const body = await res.json().catch(() => ({}));
          if (!res.ok) return { success: false, error: body.error || `HTTP ${res.status}`, code: body.code, busyOp: body.busyOp };
          return { success: true, status: body.status };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      reportUnreachable: async (serverId: string): Promise<{
        httpStatus: number;
        /** `unreachable`: no HTTP answer at all (fetch threw) — this client can't reach RunHQ. */
        action: 'no_op' | 'join_existing' | 'wake' | 'restart' | 'flapping' | 'missing' | 'provider_unavailable' | 'forbidden' | 'credit_suspended' | 'plan_required' | 'machine_offline' | 'unauthenticated' | 'error' | 'unreachable';
        attemptId?: string;
        /** `credit_suspended` only: when the owner's grace period ended (ISO 8601). */
        graceEndedAt?: string;
      }> => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { httpStatus: 401, action: 'unauthenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/report-unreachable`, {
            method: 'POST',
          });
          const body = await res.json().catch(() => ({} as Record<string, unknown>)) as { action?: string; attemptId?: string; graceEndedAt?: unknown };
          return {
            httpStatus: res.status,
            action: (body.action ?? 'error') as any,
            attemptId: body.attemptId,
            graceEndedAt: typeof body.graceEndedAt === 'string' ? body.graceEndedAt : undefined,
          };
        } catch {
          // fetch rejects only when no response arrived (network down, DNS,
          // TLS, refresh unreachable) — a fact about THIS client's network, not
          // the workspace, and nothing BE decided.
          return { httpStatus: 0, action: 'unreachable' };
        }
      },

      getHealAttemptStatus: async (serverId: string, attemptId: string): Promise<{
        httpStatus: number;
        status?: 'in_progress' | 'succeeded' | 'failed';
        errorMessage?: string;
      }> => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { httpStatus: 401 };
        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/heal-attempts/${attemptId}`, {
          });
          const body = await res.json().catch(() => ({} as Record<string, unknown>)) as { status?: string; errorMessage?: string };
          return {
            httpStatus: res.status,
            status: body.status as any,
            errorMessage: body.errorMessage,
          };
        } catch {
          return { httpStatus: 0 };
        }
      },

      rebuildMachine: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/server/rebuild`, {
            method: 'POST',
          });
          if (!res.ok) {
            // The endpoint returns a JSON `{ error, code }` body. Parse it —
            // returning res.text() is what rendered `{"error":"..."}` in the UI.
            const body = await res.json().catch(() => ({}));
            return { success: false, error: body.error || `HTTP ${res.status}`, code: body.code, busyOp: body.busyOp };
          }
          const data = await res.json();
          return { success: true, status: data.status };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      updateMachineImage: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/server/update`, {
            method: 'POST',
          });
          if (!res.ok) {
            // The endpoint returns a JSON `{ error, code, busyOp }` body. Surface
            // the message, not the raw JSON string (which rendered as
            // `{"error":"Failed to restart server"}` in the UI) — and keep `code`
            // + `busyOp`: /server/update is a restart under the hood, so it emits
            // the same `409 { code: 'server_busy' }` as the other six bindings.
            const errorBody = await res.json().catch(() => ({}));
            return {
              success: false,
              error: errorBody.error || `HTTP ${res.status}`,
              code: errorBody.code,
              busyOp: errorBody.busyOp,
            };
          }
          const data = await res.json();
          return { success: true, status: data.status, url: data.url };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      resetRootPassword: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/reset-root-password`, {
            method: 'POST',
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, rootPassword: data.rootPassword };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getServerInfo: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}`, {
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, server: data.server };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      changeRegion: async (serverId: string, region: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/change-region`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ region }),
          });
          if (!res.ok) {
            // The endpoint returns a JSON `{ error, code }` body. Parse it —
            // returning res.text() is what rendered `{"error":"..."}` in the UI.
            const body = await res.json().catch(() => ({}));
            return { success: false, error: body.error || `HTTP ${res.status}`, code: body.code, busyOp: body.busyOp };
          }
          const data = await res.json();
          return { success: true, region: data.region, status: data.status };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      validateTierChange: async (serverId: string, tier: string): Promise<{ success: boolean; error?: string; disk?: TierChangeDisk }> => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/validate-tier`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ tier }),
          });
          const data = await res.json();
          return data;
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      changeTier: async (serverId: string, tier: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/change-tier`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ tier }),
          });
          if (!res.ok) {
            // The endpoint returns a JSON `{ error, code }` body. Parse it —
            // returning res.text() is what rendered `{"error":"..."}` in the UI.
            const body = await res.json().catch(() => ({}));
            return { success: false, error: body.error || `HTTP ${res.status}`, code: body.code, busyOp: body.busyOp };
          }
          const data = await res.json();
          return { success: true, tier: data.tier, status: data.status };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      extendVolume: async (serverId: string, sizeGb: number) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/extend-volume`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ sizeGb }),
          });
          const data = await res.json();
          if (!res.ok) {
            // `code` + `busyOp` for the same reason as every other binding: the
            // route now answers `409 { code: 'server_busy' }`, and a caller that
            // only sees the prose cannot tell "retry shortly" from "you did
            // something wrong".
            return { success: false, error: data.error || `HTTP ${res.status}`, code: data.code, busyOp: data.busyOp };
          }
          return { success: true, newSizeGb: data.newSizeGb };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getMachineUsage: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/machine-usage`, {
          });
          if (!res.ok) {
            const err = await res.text();
            return { error: err || `HTTP ${res.status}` };
          }
          return await res.json();
        } catch (err) {
          return { error: String(err) };
        }
      },

      // ---- Ownership transfer (two-party; see be ServerOwnershipTransferService) ----

      transferOwnership: async (serverId: string, email: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/transfer`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ email }),
          });
          const data = await res.json().catch(() => null);
          if (!res.ok) {
            return { success: false, error: data?.error || `HTTP ${res.status}`, code: data?.code };
          }
          return { success: true, transfer: data.transfer as PendingOwnershipTransfer, emailSent: data.emailSent !== false };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getPendingOwnershipTransfer: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/transfer`);
          const data = await res.json().catch(() => null);
          if (!res.ok) {
            return { success: false, error: data?.error || `HTTP ${res.status}`, code: data?.code };
          }
          return { success: true, transfer: (data.transfer ?? null) as PendingOwnershipTransfer | null };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      cancelOwnershipTransfer: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/transfer`, { method: 'DELETE' });
          const data = await res.json().catch(() => null);
          if (!res.ok) {
            return { success: false, error: data?.error || `HTTP ${res.status}`, code: data?.code };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getOwnershipTransferInfo: async (transferToken: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/transfers/${encodeURIComponent(transferToken)}`);
          const data = await res.json().catch(() => null);
          if (!res.ok) {
            return { success: false, error: data?.error || `HTTP ${res.status}`, code: data?.code };
          }
          return { success: true, info: data as OwnershipTransferInfo };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      acceptOwnershipTransfer: async (transferToken: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/transfers/${encodeURIComponent(transferToken)}/accept`, { method: 'POST' });
          const data = await res.json().catch(() => null);
          if (!res.ok) {
            return { success: false, error: data?.error || `HTTP ${res.status}`, code: data?.code, busyOp: data?.busyOp };
          }
          return { success: true, serverId: data.serverId as string };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      declineOwnershipTransfer: async (transferToken: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/transfers/${encodeURIComponent(transferToken)}/decline`, { method: 'POST' });
          const data = await res.json().catch(() => null);
          if (!res.ok) {
            return { success: false, error: data?.error || `HTTP ${res.status}`, code: data?.code };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      deleteServer: async (serverId: string, workspaceName: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        // Server teardown destroys the Fly machine + volume and Cloudflare
        // tunnel/DNS synchronously before the API responds — routinely tens
        // of seconds. Bound the request with an AbortController so the UI can
        // never hang indefinitely on a slow (but almost-always-eventually-
        // successful) teardown; the caller treats `timedOut` as "deletion in
        // progress" rather than a hard failure.
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 60_000);
        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspaceName }),
            signal: controller.signal,
          });
          if (!res.ok) {
            // The endpoint returns a JSON `{ error, code }` body. Parse it —
            // returning res.text() is what rendered `{"error":"..."}` in the UI.
            const body = await res.json().catch(() => ({}));
            return { success: false, error: body.error || `HTTP ${res.status}`, code: body.code, busyOp: body.busyOp };
          }
          return { success: true };
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') {
            return {
              success: false,
              timedOut: true,
              error: 'Deletion is taking longer than expected and is still finishing in the background.',
            };
          }
          return { success: false, error: String(err) };
        } finally {
          clearTimeout(timeout);
        }
      },

      regenerateServerToken: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/regenerate-token`, {
            method: 'POST',
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, serverToken: data.serverToken };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      listPublicPorts: async (serverId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/ports`, {
          });
          if (!res.ok) {
            const err = await res.text();
            return { success: false, error: err || `HTTP ${res.status}` };
          }
          const data = await res.json();
          // `domain`: where the ports are served (`<subdomain>.<domain>`), null while unknown.
          return { success: true, portMappings: data.portMappings, domain: (data.domain as string | null | undefined) ?? null };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      createPublicPort: async (serverId: string, input: { subdomain: string; port: number; label?: string }) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/ports`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(input),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => null);
            return { success: false, error: data?.error || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return { success: true, portMapping: data.portMapping };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      deletePublicPort: async (serverId: string, portId: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { success: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/servers/${serverId}/ports/${portId}`, {
            method: 'DELETE',
          });
          if (!res.ok) {
            const data = await res.json().catch(() => null);
            return { success: false, error: data?.error || `HTTP ${res.status}` };
          }
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      checkSubdomain: async (subdomain: string) => {
        const authState = useAuthStore.getState();
        const token = authState.token;
        if (!token) return { available: false, error: 'Not authenticated' };

        try {
          const res = await authedFetch(`${apiUrl()}/api/public-ports/check-subdomain?subdomain=${encodeURIComponent(subdomain)}`, {
          });
          if (!res.ok) {
            return { available: false, error: `HTTP ${res.status}` };
          }
          return await res.json();
        } catch (err) {
          return { available: false, error: String(err) };
        }
      },

      logout: async () => {
        const authState = useAuthStore.getState();
        await authState.logout();
        return { success: true };
      },
    },

    // =========================================================================
    // App (stub for web - no window controls)
    // =========================================================================
    app: {
      getVersion: async () => '1.0.0-web',
      getPlatform: async () => 'browser' as NodeJS.Platform,
      getConfig: async () => ({
        mode: 'web',
        defaultServerUrl: '',
        // As the host configured it: an EMPTY apiUrl is the deliberate signal
        // for "same origin, go through the dev proxy" (a production fallback
        // here once pointed a locally-served client at PRODUCTION).
        // Community has no cloud API at all.
        cloudApiUrl: IS_COMMUNITY ? '' : platform().env.apiUrl,
      }),
      minimize: () => {},
      maximize: () => {},
      close: () => {},
      isMaximized: async () => false,
      onMaximizedChange: (_callback: (maximized: boolean) => void) => () => {},
      getZoomLevel: async () => 1,
      setZoomLevel: async (_level: number) => {},
    },

    // =========================================================================
    // Files (Agent Server via Server)
    // =========================================================================
    files: {
      // Agent server operations (via server API with Fly.io routing)
      listFiles: async (agentId: string, subdir?: string): Promise<{ success: boolean; files?: any[]; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams();
          if (subdir) params.set('path', subdir);
          const url = ws.buildUrl(`/api/agents/${agentId}/files${params.toString() ? '?' + params : ''}`);
          const res = await fetch(url, { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const data = await res.json();
          // Server returns { success, data } but client expects { success, files }
          return { success: data.success, files: data.data || data.files, error: data.error };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getServerPath: async (agentId: string): Promise<{ success: boolean; path?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/server`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      readAgentFile: async (agentId: string, filePath: string): Promise<{ success: boolean; content?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: filePath });
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files/read?${params}`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Fetch raw binary content of an agent file (image/audio/video) for inline preview.
      // Returns a Blob whose `type` is set by the server's Content-Type header so the
      // resulting object URL renders correctly in <img>/<audio>/<video> tags.
      readAgentFileRaw: async (agentId: string, filePath: string): Promise<{ success: boolean; blob?: Blob; contentType?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: filePath });
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files/raw?${params}`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const blob = await res.blob();
          return { success: true, blob, contentType: res.headers.get('Content-Type') || blob.type };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      writeAgentFile: async (agentId: string, filePath: string, content: string, encoding?: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files/write`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ path: filePath, content, encoding }),
          });
          // A 409 carries the server's structured refusal (`code:
          // 'stale_write'`), which the caller needs to tell "someone else
          // edited this" apart from a plain failure.
          const body = await res.json().catch(() => null);
          if (!res.ok) {
            return {
              success: false,
              error: body?.error || `HTTP ${res.status}`,
              code: typeof body?.code === 'string' ? body.code : undefined,
            };
          }
          return body ?? { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      deleteAgentFile: async (agentId: string, filePath: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: filePath });
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files?${params}`), {
            method: 'DELETE',
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      renameAgentFile: async (agentId: string, oldPath: string, newPath: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files/rename`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ oldPath, newPath }),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      createAgentFolder: async (agentId: string, folderPath: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files/mkdir`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ path: folderPath }),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      downloadAgentFile: async (agentId: string, filePath: string): Promise<{ success: boolean; blob?: Blob; fileName?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: filePath });
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files/download?${params}`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const blob = await res.blob();
          // The name is read back out of the header because it is the one the
          // SERVER decided on, and a non-ASCII name only ever arrives in
          // `filename*` — a raw `filename` could not carry it.
          const fileName =
            filenameFromContentDisposition(res.headers.get('Content-Disposition')) ||
            filePath.split('/').pop() ||
            'download';
          return { success: true, blob, fileName };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      downloadAgentFilesZip: async (agentId: string, paths: string[]): Promise<{ success: boolean; blob?: Blob; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/files/download-zip`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ paths }),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const blob = await res.blob();
          return { success: true, blob };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      openAgentFiles: async (_agentId: string): Promise<{ success: boolean; error?: string }> => {
        // Not supported in web - can't open local file explorer from browser
        return { success: false, error: 'Not supported in web browser' };
      },

      // Server file system operations (for browsing server's filesystem, not local machine)
      listDir: async (dirPath: string): Promise<{ success: boolean; files?: any[]; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: dirPath });
          const res = await fetch(ws.buildUrl(`/api/files/list?${params}`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const data = await res.json();
          // Server returns { success, data } but client expects { success, files }
          return { success: data.success, files: data.data || data.files, error: data.error };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /** What a server path is — a directory to list or a file to open. */
      statPath: async (targetPath: string): Promise<{ success: boolean; isDirectory?: boolean; size?: number; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: targetPath });
          const res = await fetch(ws.buildUrl(`/api/files/stat?${params}`), { headers: ws.getHeaders() });
          const data = await res.json().catch(() => null);
          if (!res.ok || !data?.success) {
            return { success: false, error: data?.error || `HTTP ${res.status}` };
          }
          return { success: true, isDirectory: data.data.isDirectory, size: data.data.size };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Search the project's files — the editor's "search across files".
       *
       * Literal by default; pass `regex` to opt into a real pattern (the server
       * escapes otherwise, so a typed `(a+)+$` can't pin its CPU). `caseSensitive`
       * and `wholeWord` mirror the query box's toggles, and `glob`/`exclude` its
       * include/exclude filters — both accept comma-separated patterns, expanded
       * server-side the way a search box means them (`*.ts` is "anywhere", not
       * "in the root directory").
       *
       * The folder searched is derived server-side from `projectId` — a
       * caller-supplied root was refused outright, because `root=/` would have
       * been a valid request.
       *
       * Each match carries `ranges` (where the match sits inside `content`, for
       * highlighting) and, for a line long enough to be windowed, `contentOffset`
       * (where `content` starts within the real line).
       */
      searchFiles: async (
        projectId: string,
        query: string,
        opts?: {
          glob?: string;
          exclude?: string;
          regex?: boolean;
          caseSensitive?: boolean;
          wholeWord?: boolean;
          limit?: number;
        },
      ): Promise<{
        success: boolean;
        matches?: Array<{
          file: string;
          line: number;
          content: string;
          ranges?: Array<{ start: number; end: number }>;
          contentOffset?: number;
        }>;
        truncated?: boolean;
        error?: string;
      }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ projectId, q: query });
          if (opts?.glob) params.set('glob', opts.glob);
          if (opts?.exclude) params.set('exclude', opts.exclude);
          if (opts?.regex) params.set('regex', '1');
          if (opts?.caseSensitive) params.set('case', '1');
          if (opts?.wholeWord) params.set('word', '1');
          if (opts?.limit) params.set('limit', String(opts.limit));
          const res = await fetch(ws.buildUrl(`/api/files/search?${params}`), { headers: ws.getHeaders() });
          const body = await res.json().catch(() => null);
          if (!res.ok) return { success: false, error: body?.error || `HTTP ${res.status}` };
          return { success: true, matches: body?.data?.matches ?? [], truncated: !!body?.data?.truncated };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Every path in the project (names only, no content read) — quick open.
       * Root derived server-side from `projectId`, as with `searchFiles`.
       */
      findFiles: async (
        projectId: string,
        glob?: string,
      ): Promise<{ success: boolean; paths?: string[]; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ projectId });
          if (glob) params.set('glob', glob);
          const res = await fetch(ws.buildUrl(`/api/files/find?${params}`), { headers: ws.getHeaders() });
          const body = await res.json().catch(() => null);
          if (!res.ok) return { success: false, error: body?.error || `HTTP ${res.status}` };
          return { success: true, paths: body?.data?.paths ?? [] };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      readFile: async (filePath: string): Promise<{ success: boolean; content?: string; isBinary?: boolean; hash?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: filePath });
          const res = await fetch(ws.buildUrl(`/api/files/read?${params}`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Fetch raw binary content of a server-filesystem file (image/audio/video)
      // for inline preview. See readAgentFileRaw for behavior.
      readFileRaw: async (filePath: string): Promise<{ success: boolean; blob?: Blob; contentType?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: filePath });
          const res = await fetch(ws.buildUrl(`/api/files/raw?${params}`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const blob = await res.blob();
          return { success: true, blob, contentType: res.headers.get('Content-Type') || blob.type };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      writeFile: async (
        filePath: string,
        content: string,
        encoding?: string,
        /** Optimistic concurrency: what the caller believes is on disk. */
        expectedHash?: string,
      ): Promise<{ success: boolean; error?: string; code?: string; hash?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/files/write'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ path: filePath, content, encoding, expectedHash }),
          });
          // A 409 carries the server's structured refusal (`code:
          // 'stale_write'`), which the caller needs to tell "someone else
          // edited this" apart from a plain failure.
          const body = await res.json().catch(() => null);
          if (!res.ok) {
            return {
              success: false,
              error: body?.error || `HTTP ${res.status}`,
              code: typeof body?.code === 'string' ? body.code : undefined,
            };
          }
          return body ?? { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      deleteFile: async (filePath: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/files/delete'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ path: filePath }),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      renameFile: async (oldPath: string, newPath: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/files/rename'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ oldPath, newPath }),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      createFolder: async (folderPath: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/files/mkdir'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ path: folderPath }),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      downloadFile: async (filePath: string): Promise<{ success: boolean; blob?: Blob; fileName?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const params = new URLSearchParams({ path: filePath });
          const res = await fetch(ws.buildUrl(`/api/files/download?${params}`), { headers: ws.getHeaders() });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const blob = await res.blob();
          // The name is read back out of the header because it is the one the
          // SERVER decided on, and a non-ASCII name only ever arrives in
          // `filename*` — a raw `filename` could not carry it.
          const fileName =
            filenameFromContentDisposition(res.headers.get('Content-Disposition')) ||
            filePath.split('/').pop() ||
            'download';
          return { success: true, blob, fileName };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      downloadFilesZip: async (paths: string[]): Promise<{ success: boolean; blob?: Blob; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/files/download-zip'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ paths }),
          });
          if (!res.ok) {
            return { success: false, error: await refusalReason(res) };
          }
          const blob = await res.blob();
          return { success: true, blob };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      openInExplorer: async (_filePath: string): Promise<{ success: boolean; error?: string }> => {
        // Not supported in web - can't open local file explorer from browser
        return { success: false, error: 'Not supported in web browser' };
      },
    },

    // =========================================================================
    // Instance Management (Terminal / Claude Code instances with Fly.io routing)
    // =========================================================================
    instance: {
      getAll: async (agentId: string): Promise<Array<{
        instanceId: string;
        modalityType: 'terminal' | 'files' | 'claude-code';
        label: string;
        createdAt: number;
        lastActivityAt: number;
        state: Record<string, unknown>;
      }>> => {
        if (!ws.serverUrl) return [];
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/instances`), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) return [];
          const data = await res.json();
          return data.instances || [];
        } catch (err) {
          console.error('[serverApi] instance.getAll error:', err);
          return [];
        }
      },

      /**
       * The channel's instances plus which terminal is the job's coder
       * terminal — the pane its agent works in, by session label, with the
       * coder it runs. Null for channels that back no job (or no coder).
       */
      getSnapshot: async (agentId: string): Promise<{
        instances: Array<{
          instanceId: string;
          modalityType: 'terminal' | 'files' | 'claude-code';
          label: string;
          createdAt: number;
          lastActivityAt: number;
          state: Record<string, unknown>;
        }>;
        coderTerminal: { label: string; kind: 'claude' | 'codex' } | null;
      }> => {
        if (!ws.serverUrl) return { instances: [], coderTerminal: null };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/instances`), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) return { instances: [], coderTerminal: null };
          const data = await res.json();
          return { instances: data.instances || [], coderTerminal: data.coderTerminal ?? null };
        } catch (err) {
          console.error('[serverApi] instance.getSnapshot error:', err);
          return { instances: [], coderTerminal: null };
        }
      },

      create: async (agentId: string, modalityType: 'terminal' | 'claude-code', params?: Record<string, unknown>): Promise<{
        instanceId?: string;
        modalityType?: string;
        /** Coder chat only: which coder is behind the session. */
        coder?: 'claude' | 'codex';
        /** Claude Code only: the durable conversation id a terminal can `--resume`. */
        claudeSessionId?: string;
        cwd?: string;
        error?: string;
        /** Machine-readable failure, e.g. CLAUDE_SESSION_BUSY (a conversation is already open). */
        code?: string;
        /**
         * On a refusal, the instance that already holds what was asked for.
         * Deliberately NOT `instanceId`: a caller checking `result.instanceId`
         * to mean "it worked" would otherwise attach to someone else's session.
         */
        conflictInstanceId?: string;
        /** On a refusal, the terminal whose `claude` is driving the conversation. */
        heldByTerminalId?: string;
        /** Claude Code only: a live process, or a read-only mirror of a terminal's conversation. */
        kind?: 'process' | 'mirror';
        /** Claude Code only: the terminal pane the session is bound to. */
        terminalId?: string | null;
      }> => {
        if (!ws.serverUrl) return { error: 'Not connected' };

        // Use WebSocket for terminal creation to ensure it goes to the same Fly.io machine
        // that the WebSocket is connected to (avoiding HTTP routing issues)
        if (modalityType === 'terminal') {
          try {
            console.log(`[serverApi.instance.create] Creating terminal via WebSocket for agent ${agentId}`);
            const result = await ws.send<{ sessionId: string; agentId: string }>('terminal:create', {
              agentId,
              cwd: params?.cwd,
              cols: params?.cols,
              rows: params?.rows,
              ensureOne: params?.ensureOne,
              reconcile: params?.reconcile,
            });
            console.log(`[serverApi.instance.create] Terminal created via WebSocket:`, result);
            return {
              instanceId: result.sessionId,
              modalityType: 'terminal',
            };
          } catch (err) {
            console.error(`[serverApi.instance.create] WebSocket terminal create failed:`, err);
            return { error: String(err) };
          }
        }

        // Use HTTP for the other instances (they don't have the same routing issues)
        try {
          const url = ws.buildUrl(`/api/agents/${agentId}/instances`);
          const headers = ws.getHeaders('application/json');
          const routing = ws.debugRouting();
          console.log(`[serverApi.instance.create] Creating ${modalityType} instance for agent ${agentId}`, {
            url,
            machineId: routing.machineId,
            hasRoutingHeader: !!headers['fly-force-instance-id'],
            hasRoutingQueryParam: url.includes('fly_instance_id'),
          });

          const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ modalityType, params }),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            console.error(`[serverApi.instance.create] Failed:`, data);
            // `code`/`conflictInstanceId` carry the actionable part of a
            // refusal — e.g. which tab already holds the conversation we were
            // asked to resume. Never surfaced as `instanceId`: that field means
            // "the instance you just created", and conflating the two would let
            // a caller attach to someone else's session.
            return {
              error: data.error || `HTTP ${res.status}`,
              code: data.code,
              conflictInstanceId: data.conflictInstanceId,
              heldByTerminalId: data.heldByTerminalId,
            };
          }
          const result = await res.json();
          console.log(`[serverApi.instance.create] Success:`, result);
          return result;
        } catch (err) {
          console.error(`[serverApi.instance.create] Exception:`, err);
          return { error: String(err) };
        }
      },

      close: async (agentId: string, instanceId: string): Promise<void> => {
        if (!ws.serverUrl) {
          // Not connected - emit closed event locally so UI updates
          ws.emit('server:instance:closed', { agentId, instanceId });
          return;
        }
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/instances/${instanceId}`), {
            method: 'DELETE',
            headers: ws.getHeaders(),
          });
          // If server returns error (404 = not found, already gone), emit closed event locally
          if (!res.ok) {
            ws.emit('server:instance:closed', { agentId, instanceId });
          }
          // If successful, server broadcasts the event via WebSocket
        } catch (err) {
          console.error('[serverApi] instance.close error:', err);
          // On error, still emit closed event locally so UI updates
          ws.emit('server:instance:closed', { agentId, instanceId });
        }
      },

      /**
       * Name a terminal's tab (`null` clears the name). Resolves with the name
       * the server stored — normalized — or throws. Every client, this one
       * included, also hears it as an `instance:stateChanged`.
       */
      rename: async (agentId: string, instanceId: string, title: string | null): Promise<string | null> => {
        if (!ws.serverUrl) throw new Error('Not connected to the server');
        const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/instances/${instanceId}`), {
          method: 'PATCH',
          headers: { ...ws.getHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ title }),
        });
        const data = await res.json().catch(() => null) as { success?: boolean; title?: string | null; error?: string } | null;
        if (!res.ok || !data?.success) throw new Error(data?.error || `Rename failed (${res.status})`);
        return data.title ?? null;
      },

      onCreated: (callback: (data: { agentId: string; instance: any }) => void) =>
        ws.on('server:instance:created', callback),

      onClosed: (callback: (data: { agentId: string; instanceId: string }) => void) =>
        ws.on('server:instance:closed', callback),

      onStateChanged: (callback: (data: { agentId: string; instanceId: string; state: Record<string, unknown> }) => void) =>
        ws.on('server:instance:stateChanged', callback),
    },

    // =========================================================================
    // Terminal Session Management
    // =========================================================================
    terminal: {
      // WebSocket-based methods for real-time terminal operations
      create: (shell?: string) => ws.send('terminal:create', { shell }),
      write: (sessionId: string, data: string) => ws.send('terminal:write', { sessionId, data }),
      close: (sessionId: string) => ws.send('terminal:close', { sessionId }),
      disconnect: (sessionId: string) => { ws.sendRaw({ type: 'terminal:disconnect', sessionId }); },

      // WebSocket-based methods - ensures routing to correct Fly.io machine
      // since the WebSocket is already connected to the right instance
      sendInput: async (terminalId: string, data: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          // Use WebSocket for reliable routing
          await ws.send('terminal:write', { sessionId: terminalId, data });
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Explicit "user keystroke / paste" signal for a terminal session.
       *
       * `terminal:write` is the unified byte pipe to the PTY and carries BOTH
       * real user input AND xterm's auto-responses to PTY queries (cursor
       * position, focus reports, etc.). The server cannot tell the two apart
       * by inspecting bytes. This signal is sent only from paths where we
       * KNOW the input was user-driven (xterm.onKey, paste handlers), and is
       * the only path that nudges the job activity monitor.
       *
       * Fire-and-forget; failures are ignored — this is a status-attribution
       * hint, not a correctness path. The actual keystroke bytes still reach
       * the PTY via sendInput / terminal:write.
       */
      signalUserInput: (terminalId: string): void => {
        if (!ws.connected) return;
        ws.sendRaw({ type: 'terminal:user_input', sessionId: terminalId });
      },

      resize: async (terminalId: string, cols: number, rows: number): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          // Use WebSocket for reliable routing
          await ws.send('terminal:resize', { sessionId: terminalId, cols, rows });
          return { success: true };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      getState: async (terminalId: string): Promise<{ success: boolean; state?: any; error?: string }> => {
        // For now, get state via connect which returns state
        const result = await serverApi.terminal.connect(terminalId);
        return { success: result.success, state: result.state, error: result.error };
      },

      /**
       * Attach to a terminal session. The result's `outputBuffer` is the
       * session's current SCREEN serialized as an escape stream (not the raw
       * byte history) — write it into an empty xterm of `cols`×`rows` to land
       * in the same state, then splice the live `onOutput` stream after it.
       * Passing this viewer's `dims` sizes the PTY for it before the snapshot
       * is taken, so the screen arrives already reflowed and no separate
       * resize round trip (and TUI redraw) follows.
       */
      connect: async (terminalId: string, dims?: { cols: number; rows: number }): Promise<{
        success: boolean;
        outputBuffer?: string;
        state?: any;
        cols?: number;
        rows?: number;
        /**
         * Every PTY size change from here on reaches this viewer as
         * `onResized`, in the output stream — size the xterm from those and
         * the snapshot alone. Absent from an older server, which announced a
         * change only when several viewers shared the PTY.
         */
        announcesResize?: boolean;
        error?: string;
      }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          console.log(`[serverApi.terminal.connect] Connecting to ${terminalId} via WebSocket`);

          // Use WebSocket instead of HTTP to ensure routing to correct Fly.io machine
          const result = await ws.send<{
            success: boolean;
            outputBuffer?: string;
            state?: any;
            cols?: number;
            rows?: number;
            announcesResize?: boolean;
            error?: string;
          }>('terminal:connect', { sessionId: terminalId, ...(dims ? { cols: dims.cols, rows: dims.rows } : {}) });

          if (!result.success) {
            console.error(`[serverApi.terminal.connect] Failed:`, result.error);
          }
          return result;
        } catch (err) {
          console.error(`[serverApi.terminal.connect] Exception:`, err);
          return { success: false, error: String(err) };
        }
      },

      // Clear terminal (client-side only - server doesn't track this)
      clear: async (_terminalId: string): Promise<void> => {
        // This is handled by the terminal component itself
      },

      // Upload an image (from clipboard paste) to the terminal's agent server
      uploadImage: async (terminalId: string, imageData: string, mimeType: string): Promise<{
        success: boolean;
        path?: string;
        error?: string;
      }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          const result = await ws.send<{
            success: boolean;
            path?: string;
            error?: string;
          }>('terminal:uploadImage', { sessionId: terminalId, imageData, mimeType });
          return result;
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Run a command in a channel's terminal (finds or creates a session)
      // Used by the preview panel to auto-start / restart dev servers
      runCommand: async (channelId: string, command: string, cwd?: string): Promise<{ success: boolean; sessionId?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${channelId}/terminal/run-command`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ command, cwd }),
          });
          return await res.json();
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Event listeners - server sends terminal:output with instanceId field
      onOutput: (callback: (data: { instanceId: string; data: string }) => void) =>
        ws.on('server:terminal:output', callback),

      onData: (callback: (data: { sessionId: string; data: string }) => void) =>
        ws.on('server:terminal:data', callback),

      onExit: (callback: (data: { sessionId: string; code: number }) => void) =>
        ws.on('server:terminal:exit', callback),

      // The session's activity changed: a process started/ended in the shell,
      // a `claude` appeared with its conversation identified. Flat payload —
      // the state fields sit beside `instanceId`.
      onStateChanged: (callback: (data: {
        agentId: string;
        instanceId: string;
        cwd: string;
        /** The person-given tab name, or null (absent from older servers). */
        title?: string | null;
        isRunning: boolean;
        currentCommand: string | null;
        claude: { pid: number; claudeSessionId: string; name: string | null; activity: 'idle' | 'working' | 'unknown'; cwd: string | null } | null;
        claudeUnidentified: boolean;
        codex: { pid: number; threadId: string; cwd: string | null } | null;
        codexUnidentified: boolean;
      }) => void) =>
        ws.on('server:terminal:stateChanged', callback),

      onResized: (callback: (data: { instanceId: string; cols: number; rows: number }) => void) =>
        ws.on('server:terminal:resized', callback),
    },

    // =========================================================================
    // Claude Code (stream-json) sessions — backs the GUI "Claude Code" tab.
    // Mirrors `terminal`, but the payload is structured JSON events, not bytes.
    // =========================================================================
    /**
     * The workspace's coder accounts at SERVER scope — what the server's coder
     * agents (the chat dock's agent picker) run on. Same flows as a coder
     * chat's panel; gated on the server-level manage_agent instead of a channel.
     */
    coderAccounts: {
      claude: claudeLoginCalls(ws, '/api/coders/claude'),
      codex: codexLoginCalls(ws, '/api/coders/codex'),
    },

    /**
     * Dictation on the coders' own speech engines. Claude's audio streams
     * over its own socket (`claudeSocketUrl`); Codex's is a WebRTC session
     * whose offer the server answers on the workspace's ChatGPT sign-in.
     * The engines on RunHQ's keys stream over `cloudSocketUrl`.
     */
    dictation: {
      /** Which engines this person can dictate with here, and which they chose. */
      engines: async (): Promise<DictationEngines> => {
        const none: DictationEngines = { claude: false, codex: false };
        if (!ws.serverUrl) return none;
        try {
          const res = await fetch(ws.buildUrl('/api/dictation/engines'), { headers: ws.getHeaders() });
          const data = await res.json().catch(() => ({}));
          return {
            claude: data.engines?.claude === true,
            codex: data.engines?.codex === true,
            elevenlabs: data.engines?.elevenlabs === true,
            deepgram: data.engines?.deepgram === true,
            openai: data.engines?.openai === true,
            chosen: isDictationChoice(data.chosen) ? data.chosen : 'auto',
            prices: data.prices ?? {},
          };
        } catch {
          return none;
        }
      },
      /** The engine this person dictates with, on every device. */
      choose: async (engine: DictationChoice): Promise<{ success: boolean; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        const res = await fetch(ws.buildUrl('/api/dictation/engine'), {
          method: 'PUT',
          headers: ws.getHeaders('application/json'),
          body: JSON.stringify({ engine }),
        });
        const data = await res.json().catch(() => ({}));
        return res.ok ? { success: true } : { success: false, error: data.error || `HTTP ${res.status}` };
      },
      /** The socket an engine on RunHQ's keys streams audio over; speaks what Claude's does. */
      cloudSocketUrl: (engine: DictationCloudEngine, language: string): string | null => {
        if (!ws.serverUrl) return null;
        // A cookie session signs the upgrade itself; only a bearer token rides in the URL.
        const query = new URLSearchParams({ engine, language, ...(ws.getToken() ? { token: ws.getToken() } : {}) });
        return ws.buildUrl(`${DICTATION_CLOUD_SOCKET_PATH}?${query.toString()}`).replace(/^http/, 'ws');
      },
      /** Answer a WebRTC offer with a Codex transcription session. */
      codexCall: async (sdp: string, language: string): Promise<{ success: boolean; sdp?: string; error?: string }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl('/api/dictation/codex/call'), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ sdp, language }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || typeof data.sdp !== 'string') return { success: false, error: data.error || `HTTP ${res.status}` };
          return { success: true, sdp: data.sdp };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },
      /** The socket Claude dictation streams audio over, authenticated like `/ws`. */
      claudeSocketUrl: (language: string): string | null => {
        if (!ws.serverUrl) return null;
        const query = new URLSearchParams({ language, ...(ws.getToken() ? { token: ws.getToken() } : {}) });
        return ws.buildUrl(`/dictation/claude?${query.toString()}`).replace(/^http/, 'ws');
      },
    },

    claudeCode: {
      // Replay buffered events + the conversation identity and auth/exit flags.
      // `paged`: send only the newest page of the replay; `earlier` then says
      // where `history` reads on from (null: nothing before it). A server that
      // predates paging sends the whole replay and no `earlier`.
      connect: async (instanceId: string, options: { paged?: boolean } = {}): Promise<{
        success: boolean;
        events?: any[];
        earlier?: number | null;
        authRequired?: boolean;
        exited?: boolean;
        /** The durable `claude` conversation this process is attached to. */
        claudeSessionId?: string;
        cwd?: string;
        resumed?: boolean;
        /** A live process (can send) or a read-only mirror of a terminal's conversation. */
        kind?: 'process' | 'mirror';
        terminalId?: string | null;
        settings?: ClaudeSessionSettings | null;
        /** Which coder is behind the session. Absent from an older server: Claude. */
        coder?: 'claude' | 'codex';
        error?: string;
      }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:connect', options.paged ? { sessionId: instanceId, paged: true } : { sessionId: instanceId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // The page of the replay before sequence `before` (a paged connect's
      // `earlier`, then each page's own), with where the next one starts.
      history: async (instanceId: string, before: number): Promise<{
        success: boolean;
        events?: any[];
        earlier?: number | null;
        error?: string;
      }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:history', { sessionId: instanceId, before });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // The conversation from before the replay, read from the coder's own
      // transcript: the page just before the oldest message the reader holds
      // (`anchor`, its uuid), then before where the previous page started.
      // `unavailable`: there is no transcript to read it from.
      archive: async (instanceId: string, cursor: { anchor: string } | { through: string } | { before: number }): Promise<{
        success: boolean;
        events?: any[];
        earlier?: number | null;
        unavailable?: boolean;
        error?: string;
      }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:archive', { sessionId: instanceId, ...cursor });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // The person's messages from before what the reader holds (same cursor
      // as `archive`): what the jump rail lists for the part of a long
      // conversation not loaded yet.
      outline: async (instanceId: string, cursor: { anchor: string } | { through: string } | { before: number }): Promise<ClaudeReplayOutlineResult> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:outline', { sessionId: instanceId, ...cursor });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Send a user turn into the conversation: plain text, or the blocks the
      // composer builds (text plus base64 images).
      //
      // Where it lands depends on who is driving the conversation, and the
      // answer comes back rather than being assumed: a session this server owns
      // is written to directly (`delivered: 'process'`), while one a terminal's
      // `claude` owns is typed into that coder (`'terminal'`) — or, when
      // nothing holds it there any more, taken over by a fresh chat process
      // (`'chat'`, with the instance that now owns it).
      // `messageId` makes a lost answer safe to ask about again: see `sendClaudeMessage`.
      send: (
        instanceId: string,
        content: ClaudeSendContent,
        options: { messageId?: string } = {},
      ): Promise<ClaudeSendResult> => sendClaudeMessage(ws, instanceId, content, options),

      /**
       * The person is typing into this conversation's composer. The chat
       * counterpart of `terminal.signalUserInput`: the server attributes it to
       * the job the chat belongs to and shows the job as working on the chat
       * from the first keystroke, not only once the message is sent.
       *
       * Fire-and-forget; a status-attribution hint, not a correctness path.
       */
      signalUserInput: (instanceId: string): void => {
        if (!ws.connected) return;
        ws.sendRaw({ type: 'claude:user_input', sessionId: instanceId });
      },

      /**
       * Answer the CLI's interactive question (`AskUserQuestion`). Not a
       * message: the turn is blocked on a permission control request and only
       * this unblocks it. `answers` is keyed by question text; `response` is
       * what the person typed instead of picking; `dismiss` closes it unanswered.
       */
      answerQuestion: async (
        instanceId: string,
        answer: { toolUseId?: string | null; answers?: Record<string, string | string[]>; response?: string; dismiss?: boolean },
      ): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:answer', { sessionId: instanceId, ...answer });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Live settings — the CLI answers, and its answer is what the UI shows.
      setPermissionMode: async (instanceId: string, mode: string): Promise<{ success: boolean; settings?: ClaudeSessionSettings; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:set_permission_mode', { sessionId: instanceId, mode });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },
      setModel: async (instanceId: string, model: string): Promise<{ success: boolean; settings?: ClaudeSessionSettings; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:set_model', { sessionId: instanceId, model });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Best-effort interrupt of the in-flight turn.
      /** Codex only: the reasoning effort, applied from the next message. (Claude's is set at spawn — see `onRestartWith`.) */
      setEffort: async (instanceId: string, effort: string): Promise<{ success: boolean; settings?: ClaudeSessionSettings; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:set_effort', { sessionId: instanceId, effort });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      interrupt: async (instanceId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:interrupt', { sessionId: instanceId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * The slash commands the coder can run, with descriptions, for the
       * composer's `/` menu (the CLI's own list; empty for Codex).
       */
      commands: async (instanceId: string): Promise<{ success: boolean; commands?: ComposerCommand[]; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:commands', { sessionId: instanceId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Paths for the composer's `@` menu, from the coder's own file index:
       * relative to its folder, best first, folders ending in `/`.
       */
      fileSuggestions: async (instanceId: string, query: string): Promise<{ success: boolean; paths?: string[]; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:file_suggestions', { sessionId: instanceId, query });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Take back a message sent mid-turn that the coder has not taken up yet
       * (the composer's ↑). `withdrawn` is false when it was already taken
       * up: it is then part of the conversation and stays there.
       */
      withdraw: async (instanceId: string, uuid: string): Promise<{ success: boolean; withdrawn?: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:withdraw', { sessionId: instanceId, uuid });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Answer a tool call the coder holds for approval: allow it, allow it
       * always (the CLI's own suggested rule), or deny it — with `feedback`,
       * what to do instead (the turn then carries on with it).
       */
      approve: async (instanceId: string, toolUseId: string, decision: ClaudeApprovalDecision, feedback?: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:approve', { sessionId: instanceId, toolUseId, decision, ...(feedback ? { feedback } : {}) });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Go back to before the person's message `userMessageId`: its code
       * (file checkpoints), the conversation, or both. `dryRun` only says
       * what the code half would change. The conversation half ends the
       * process; the pane opens the conversation again, which continues
       * from the point.
       */
      rewind: async (
        instanceId: string,
        options: { userMessageId: string; restore: ClaudeRewindRestore; dryRun?: boolean },
      ): Promise<ClaudeRewindResult> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:rewind', { sessionId: instanceId, ...options });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * A new conversation from this one: the whole of it, or up to just
       * before the person's message `userMessageId`. Answers the new
       * conversation's id (open it with `resumeSessionId`), or `empty` when
       * nothing comes before that message (a new conversation, then).
       */
      fork: async (instanceId: string, userMessageId?: string): Promise<{ success: boolean; claudeSessionId?: string; empty?: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:fork', { sessionId: instanceId, ...(userMessageId ? { userMessageId } : {}) });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /** A side question beside this conversation: a throwaway fork, never added to it. Answers its instance id. */
      sideOpen: async (instanceId: string): Promise<{ success: boolean; instanceId?: string; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:side_open', { sessionId: instanceId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      sideClose: async (sideInstanceId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:side_close', { sessionId: sideInstanceId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * Send again what the session holds because its turn was refused for a
       * usage limit — the usage card's "Retry now". (The server also sends it
       * by itself once the workspace's Claude account has room.)
       */
      retryHeld: async (instanceId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:retry_held', { sessionId: instanceId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * The end of a background shell's or Monitor's output (the last 8 KiB,
       * escape sequences included) — polled by the chat while the task runs.
       */
      taskOutput: async (instanceId: string, taskId: string): Promise<{ success: boolean; output?: string; totalBytes?: number; truncated?: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:task_output', { sessionId: instanceId, taskId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /**
       * A subagent's own conversation, read from its transcript: the newest
       * page, or (`after`, the previous read's `next`) what it has done since.
       */
      agentTranscript: async (instanceId: string, agentId: string, after?: number): Promise<ClaudeAgentTranscriptResult> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:agent_transcript', { sessionId: instanceId, agentId, ...(after !== undefined ? { after } : {}) });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /** Stop one background task — a shell, a Monitor or a subagent. */
      stopTask: async (instanceId: string, taskId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:stop_task', { sessionId: instanceId, taskId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      /** Codex: re-check the workspace's login and, if it is there, run what the session held behind its sign-in gate. */
      recheckSignIn: async (instanceId: string): Promise<{ success: boolean; error?: string }> => {
        if (!ws.connected) return { success: false, error: 'Not connected' };
        try {
          return await ws.send('claude:recheck_sign_in', { sessionId: instanceId });
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // Fire-and-forget: client stopped viewing this session.
      disconnect: (instanceId: string): void => {
        if (!ws.connected) return;
        ws.sendRaw({ type: 'claude:disconnect', sessionId: instanceId });
      },

      // Streamed events. Server sends claude:event with instanceId + event.
      onEvent: (callback: (data: { instanceId: string; agentId: string; event: any }) => void) =>
        ws.on('server:claude:event', callback),

      // ---------------------------------------------------------------------
      // Conversation discovery — what makes terminal <-> chat handoff possible.
      // These read the `claude` CLI's own transcript store, so a conversation
      // started by typing `claude` in a terminal shows up here too.
      // ---------------------------------------------------------------------

      /** Every Claude Code conversation in this channel's working directory, newest first. */
      listSessions: async (agentId: string): Promise<{
        success: boolean;
        cwd?: string;
        sessions: ClaudeSessionSummary[];
        /** True when this channel can never have a chat (a confined job). */
        unavailable?: boolean;
        /** The CLI name of the job's own conversation (`task:<id>`), when the channel backs a job. */
        jobSessionName?: string | null;
        error?: string;
      }> => {
        if (!ws.serverUrl) return { success: false, sessions: [], error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/claude/sessions`), {
            headers: ws.getHeaders(),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            return { success: false, sessions: [], error: data.error || `HTTP ${res.status}` };
          }
          const data = await res.json();
          return {
            success: true,
            cwd: data.cwd,
            sessions: data.sessions ?? [],
            unavailable: data.unavailable === true,
            jobSessionName: data.jobSessionName ?? null,
          };
        } catch (err) {
          return { success: false, sessions: [], error: String(err) };
        }
      },

      // ---------------------------------------------------------------------
      // Handoff — moving the one live process between a terminal and the chat.
      // Both are awaited server-side: the response means the new writer holds
      // the conversation and the old one is gone.
      // ---------------------------------------------------------------------

      /**
       * terminal → chat. Stops the `claude` in `terminalId` if one is running
       * and attaches a chat process to its conversation, bound to that pane.
       * `claudeSessionId` names the conversation when the terminal is at a
       * prompt (what a mirror was watching, or the job's own).
       */
      takeOver: async (
        agentId: string,
        body: { terminalId: string; claudeSessionId?: string; coder?: 'claude' | 'codex' },
      ): Promise<{
        success: boolean;
        instanceId?: string;
        claudeSessionId?: string;
        cwd?: string;
        resumed?: boolean;
        stoppedTerminalClaude?: boolean;
        code?: string;
        conflictInstanceId?: string;
        error?: string;
      }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/claude/takeover`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify(body),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) return { success: false, error: data.error || `HTTP ${res.status}`, code: data.code, conflictInstanceId: data.conflictInstanceId };
          return { success: true, ...data };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },

      // ---------------------------------------------------------------------
      // Signing in to Claude from the chat. `claude auth login` runs in a pty
      // server-side; the client shows its link and pastes the code back.
      // ---------------------------------------------------------------------
      loginStatus: async (agentId: string): Promise<ClaudeLoginResult> => claudeAuthRequest(ws, agentId, 'GET', 'login'),
      loginStart: async (agentId: string, method: ClaudeLoginMethod = 'claudeai'): Promise<ClaudeLoginResult> => claudeAuthRequest(ws, agentId, 'POST', 'login/start', { method }),
      loginCode: async (agentId: string, code: string): Promise<ClaudeLoginResult> => claudeAuthRequest(ws, agentId, 'POST', 'login/code', { code }),
      loginCancel: async (agentId: string): Promise<ClaudeLoginResult> => claudeAuthRequest(ws, agentId, 'POST', 'login/cancel'),
      /**
       * Sign the workspace out (`claude auth logout`). One credential per
       * workspace, so this ends Claude for every session in it — the caller is
       * expected to have said so and been told yes. `status` in the reply is
       * the CLI's own answer afterwards, not an assumption.
       */
      logout: async (agentId: string): Promise<ClaudeLoginResult> => claudeAuthRequest(ws, agentId, 'POST', 'logout'),

      // ---------------------------------------------------------------------
      // Signing in to Codex from the chat. `codex login --device-auth` runs
      // server-side; the client shows its link and one-time code and waits for
      // the CLI to report the approval — nothing is pasted back. An OpenAI API
      // key is the other account type.
      // ---------------------------------------------------------------------
      codexLogin: {
        status: async (agentId: string): Promise<CodexLoginResult> => codexAuthRequest(ws, agentId, 'GET', 'login'),
        start: async (agentId: string, method: CodexLoginMethod = 'chatgpt', apiKey?: string): Promise<CodexLoginResult> =>
          codexAuthRequest(ws, agentId, 'POST', 'login/start', method === 'api-key' ? { method, apiKey } : { method }),
        cancel: async (agentId: string): Promise<CodexLoginResult> => codexAuthRequest(ws, agentId, 'POST', 'login/cancel'),
        /** Sign the workspace out of Codex (`codex logout`) — every Codex chat and terminal in it. */
        logout: async (agentId: string): Promise<CodexLoginResult> => codexAuthRequest(ws, agentId, 'POST', 'logout'),
      },

      /**
       * chat → terminal. Closes the chat process and resumes its conversation
       * in the terminal it came from. `terminalId: null` means that terminal is
       * gone; `resumeCommand` is what to run in a new one.
       */
      release: async (
        agentId: string,
        instanceId: string,
      ): Promise<{
        success: boolean;
        claudeSessionId?: string;
        terminalId?: string | null;
        resumeCommand?: string;
        code?: string;
        error?: string;
      }> => {
        if (!ws.serverUrl) return { success: false, error: 'Not connected' };
        try {
          const res = await fetch(ws.buildUrl(`/api/agents/${agentId}/claude/release`), {
            method: 'POST',
            headers: ws.getHeaders('application/json'),
            body: JSON.stringify({ instanceId }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) return { success: false, error: data.error || `HTTP ${res.status}`, code: data.code };
          return { success: true, ...data };
        } catch (err) {
          return { success: false, error: String(err) };
        }
      },
    },
  };

  // Expose token, machine ID, and URL helpers for preview proxy
  (serverApi as any).getToken = () => ws.getToken();
  (serverApi as any).getMachineId = () => ws.getMachineId();
  (serverApi as any).getPreviewDomain = () => (serverApi as any)._previewDomain || null;
  (serverApi as any).getPreviewHostExtraSuffix = () =>
    (serverApi as any)._previewHostExtraSuffix || '';

  /** How this browser reaches the workspace's previews, as the server announced it. */
  const previewAddressing = (): PreviewAddressing => ({
    loopbackOrigin: ((serverApi as any)._loopbackPreviewOrigin as LoopbackPreviewOrigin | null | undefined) ?? null,
    previewDomain: (serverApi as any)._previewDomain || null,
    machineId: ws.getMachineId() || null,
    hostExtraSuffix: (serverApi as any)._previewHostExtraSuffix || '',
    serverUrl: ws.serverUrl || null,
  });

  (serverApi as any).toProxyUrl = (url: string, opts?: { withToken?: boolean }): string => {
    const withToken = opts?.withToken !== false;    // default true (back-compat)
    return buildPreviewUrl(url, previewAddressing(), withToken ? ws.getToken() || null : null);
  };

  /**
   * Whether opening `toProxyUrl`'s address in this browser first needs a
   * preview sign-in ticket: the previews are origins of the server's own, and
   * the session is a cookie this page cannot read, so no token rides in the
   * URL (RunHQ Community, auth backend `previewTicket`). The cloud never does.
   */
  (serverApi as any).previewSignInRequired = (): boolean =>
    !!previewAddressing().loopbackOrigin && !ws.getToken() && !!authBackend()?.previewTicket;

  /**
   * `toProxyUrl`'s address for `url`, signed in for this browser: with a
   * single-use preview sign-in ticket when `previewSignInRequired()`, which the
   * preview trades for its own cookie on arrival. Without a ticket (none
   * needed, or the server refused one) it is `toProxyUrl`'s address: the
   * preview then says it needs signing in.
   */
  (serverApi as any).toSignedInProxyUrl = async (url: string): Promise<string> => {
    const address = (serverApi as any).toProxyUrl(url) as string;
    const parsed = parsePreviewPort(normalizePreviewUrlInput(url) || url);
    const previewTicket = authBackend()?.previewTicket;
    if (!parsed || !previewTicket || !(serverApi as any).previewSignInRequired()) return address;
    try {
      const { ticket } = await previewTicket(parsed.port);
      return withQueryParam(address, PREVIEW_TICKET_QUERY_PARAM, ticket);
    } catch (err) {
      console.error('[serverApi.toSignedInProxyUrl] No preview sign-in ticket:', err);
      return address;
    }
  };

  (serverApi as any).toLocalUrl = (proxyUrl: string): string => {
    try {
      const parsed = new URL(proxyUrl);

      // Path-based: /preview-proxy/{port}/path
      if (parsed.pathname.match(/^\/preview-proxy\/\d+/)) {
        const rest = parsed.pathname.slice('/preview-proxy/'.length);
        const slashIdx = rest.indexOf('/');
        const portStr = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
        const path = slashIdx >= 0 ? rest.slice(slashIdx) : '/';
        const port = parseInt(portStr, 10);
        if (port >= 1 && port <= 65535) {
          const cleanParams = new URLSearchParams(parsed.searchParams);
          cleanParams.delete('token');
          const qs = cleanParams.toString();
          return `http://localhost:${port}${path}${qs ? `?${qs}` : ''}${parsed.hash}`;
        }
      }

      // Subdomain: {port}-{machineId}.{previewDomain}/path
      const previewDomain = (serverApi as any)._previewDomain;
      if (previewDomain) {
        const suffix = `.${previewDomain}`;
        if (parsed.hostname.endsWith(suffix)) {
          const label = parsed.hostname.slice(0, -suffix.length);
          const dashIdx = label.indexOf('-');
          if (dashIdx > 0) {
            const portStr = label.slice(0, dashIdx);
            const port = parseInt(portStr, 10);
            if (port >= 1 && port <= 65535) {
              const cleanParams = new URLSearchParams(parsed.searchParams);
              cleanParams.delete('token');
              const qs = cleanParams.toString();
              return `http://localhost:${port}${parsed.pathname}${qs ? `?${qs}` : ''}${parsed.hash}`;
            }
          }
        }
      }

      return proxyUrl;
    } catch { return proxyUrl; }
  };

  /**
   * Probe whether the dev server is accepting connections on `port`.
   *
   * Hits the workspace server's `/__preview/health?port=N` endpoint, which
   * performs a real TCP probe. This endpoint is mounted ahead of the preview
   * proxy on the workspace server, so — unlike loading the preview URL itself
   * — it is NOT subject to the gateway-redirect chain and answers directly.
   * Returns `false` on any non-OK response or network error.
   */
  (serverApi as any).previewHealth = async (port: number): Promise<boolean> => {
    const serverUrl = ws.serverUrl;
    if (!serverUrl) return false;
    const httpUrl = serverUrl.replace(/^ws/, 'http');
    try {
      const res = await fetch(`${httpUrl}/__preview/health?port=${port}`, {
        headers: ws.hasSession() ? ws.getHeaders() : {},
      });
      if (!res.ok) return false;
      const body = await res.json();
      return body?.ready === true;
    } catch {
      return false;
    }
  };

  // Attach to `window.server` for back-compat with consumers that read the
  // global bridge (matches the Electron preload-script contract). On native
  // there is no `window`, so the attachment is skipped — callers on native
  // must use the value returned by `initServerApi()` directly.
  if (typeof window !== 'undefined') {
    (window as any).server = serverApi;
  }
  ws.setInitFetcher(fetchInit);
  return serverApi;
}

export type ServerApi = ReturnType<typeof initServerApi>;
