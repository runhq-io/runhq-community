/**
 * Internal endpoints for the cloud preview-gateway.
 *
 * GET  /__preview/health?port=N
 * POST /__preview/start-channel
 *
 * All require a valid server-scoped Bearer token and are not publicly
 * reachable.
 *
 * GET /__preview/health response shape:
 *   { ready: boolean, listening: boolean, bootId: string }
 *
 * POST /__preview/start-channel request body:
 *   { channelId: string; force?: boolean }
 *
 * POST /__preview/start-channel response shape:
 *   {
 *     bootId: string,
 *     sessions: Array<{
 *       commandId: string,
 *       terminalSessionId: string,
 *       name?: string,        // present iff command has a non-empty name
 *       command: string,
 *       started: boolean,     // true iff spawned this call
 *       alreadyStarted: boolean
 *     }>
 *   }
 */

import * as http from 'node:http';
import * as net from 'node:net';
import type { AuthService } from '../../auth/index.js';
import type { ChannelStartTracker } from '../../services/ChannelStartTracker.js';
import { resolvePreviewCommands, legacyCommandId } from '../../services/resolvePreviewCommands.js';
import { clearWidgetConfigCache, parseCookies, getPreviewTokenCookie, parsePreviewSubdomain } from '../preview-proxy.js';
import { signPayload } from '../../workflow/security/hmac.js';
import { previewCredential, type PreviewSessionClaims } from '../../services/preview/previewSessionToken.js';
import { resolveProjectIdForPortWithService } from '../../services/PreviewProjectResolver.js';
import { getPreviewCookieScope } from '../preview-host.js';
import { handleCorsPreflight, setCorsHeaders } from '../cors.js';
import { networkContextOf } from '../../auth/clientIp.js';
import type { IpNotAllowedBody } from '@runhq/server-protocol';
import type { PrivateLaunch } from '../../services/privacy/JobPrivacy.js';

/** A network-policy refusal: 403 + the body every RunHQ surface returns (never 401). */
function refuseNetwork(res: http.ServerResponse, refusal: IpNotAllowedBody): true {
  res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(refusal));
  return true;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Narrow structural interface — only what this module needs from ChannelService. */
export interface ChannelServiceForPreview {
  get(
    channelId: string,
  ): {
    id: string;
    agentConfig?: {
      startingCommand?: string | null;
      previewStartCommand?: string | null;
      previewStartCommands?: Array<{ id: string; name?: string; command: string }> | null;
      startingFolder?: string | null;
    } | null;
  } | null;
}

/** Narrow structural interface — only what this module needs from TerminalManager. */
export interface TerminalManagerForPreview {
  getSessionsForAgent(channelId: string): Array<{
    id: string;
    label?: string;
    commandId?: string;
  }>;
  createSession(channelId: string, opts?: {
    cwd?: string;
    source?: string;
    label?: string;
    commandId?: string;
    /** The job the session is (it then runs as that job's principal with Isolate jobs on). */
    jobId?: string;
  }): string;
  write(sessionId: string, data: string): void;
  /** Close (kill) a session. Called by reconciler when force=true. */
  close(sessionId: string): void;
}

export interface PreviewInternalDeps {
  auth: AuthService;
  /**
   * True when the channel's project runs in single-slot preview mode, where
   * the slot owns the processes and this endpoint must not spawn them again.
   * Absent ⇒ never slot mode (preserves existing behavior).
   */
  isSlotModeChannel?: (channelId: string) => boolean;
  tracker: ChannelStartTracker;
  channelService: ChannelServiceForPreview;
  terminalManager: TerminalManagerForPreview;
  /** Used by /__preview/widget-bootstrap to relay to the cloud API. */
  cloudApiUrl?: string | null;
  /**
   * `deriveSharedKey(SERVER_TOKEN)` — the HMAC key this workspace shares with
   * the cloud API (which stores it as `servers.token_hash`). Used to sign the
   * widget-bootstrap assertion. Absent when the workspace has no SERVER_TOKEN
   * (local dev / self-hosted), in which case the bootstrap relay reports
   * itself unavailable rather than calling an API it cannot authenticate to.
   */
  sharedKey?: string | null;
  /**
   * Verify a preview-scoped session token (services/preview/previewSessionToken).
   * Supplies the acting user for the widget-bootstrap assertion when the
   * browser's cookie holds a preview token rather than a session token.
   * Absent ⇒ no SERVER_TOKEN, same as `sharedKey`.
   */
  verifyPreviewSessionToken?: (token: string) => PreviewSessionClaims | null;
  /** Used by /__preview/config-invalidate to key the widget config cache. */
  serverId?: string | null;
  /** Used to resolve port → projectId for per-project widget injection. */
  jobService: import('../../services/JobService.js').JobService;
  /**
   * Used to resolve port → projectId when NO job claims the port — a preview
   * of the project's own main dev server. Without it such a preview resolves
   * to null and never gets a widget.
   */
  projectService: import('../../services/TankService.js').ProjectService;
  /** Preview subdomain base (e.g. "preview.example.com"). Used to parse port from Host header. */
  previewDomain: string;
  /**
   * Private browser jobs (services/privacy/JobPrivacy.ts): a private job's channel is its member's alone (`accessOf`
   * 'all' or nothing), and what its terminals run is the launch it was created with (`launchOf`), never the channel's
   * editable settings. Absent: nothing is private.
   */
  privacy?: {
    accessOf(id: string | null | undefined, userId: string | null | undefined): 'all' | 'read' | 'none';
    launchOf(id: string | null | undefined, jobProjectId?: string | null): PrivateLaunch | null;
  };
  /**
   * May `userId` (null: no member) reach this preview port (services/preview/PreviewPortPrivacy.ts)? A private job's
   * ports are its member's alone; their health is theirs too. Absent: every port.
   */
  mayReachPort?: (port: number, userId: string | null) => boolean;
}

/** A private job's door, refused to anyone else (403 `job_private`, as every privacy refusal). */
function refusePrivate(res: http.ServerResponse, message: string): true {
  res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ success: false, error: message, code: 'job_private' }));
  return true;
}

// ---------------------------------------------------------------------------
// TCP probe
// ---------------------------------------------------------------------------

/**
 * Attempt a TCP connect to 127.0.0.1:{port}.
 *
 * Resolves `true`  if a connection is established within `timeoutMs`.
 * Resolves `false` for ECONNREFUSED, timeout, or any other socket error.
 */
export function probePort(port: number, timeoutMs: number = 150): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;

    const done = (result: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    const socket = net.createConnection({ host: '127.0.0.1', port });

    const timer = setTimeout(() => done(false), timeoutMs);

    socket.once('connect', () => {
      clearTimeout(timer);
      done(true);
    });

    socket.once('error', () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------

/**
 * Create the `/__preview/*` request handler.
 *
 * Follows the same `(req, res) => Promise<boolean>` contract as other
 * pre-Hono handlers in server.ts:
 *   - return `true`  → request was handled (response already sent)
 *   - return `false` → not our request, fall through to next handler
 *
 * Handles:
 *   GET  /__preview/health?port=N
 *   POST /__preview/start-channel
 */
export function createPreviewInternalRouter(
  deps: PreviewInternalDeps,
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean> {
  return async (req, res): Promise<boolean> => {
    const urlPath = (req.url ?? '/').split('?')[0];

    // Only handle paths under /__preview/
    if (!urlPath.startsWith('/__preview/')) return false;

    // -----------------------------------------------------------------------
    // GET /__preview/widget-bootstrap
    //
    // Called by the browser (same-origin to the preview), authenticated via
    // the `preview_token` cookie — NOT the Bearer auth the other endpoints
    // use. Relays to the cloud API's widget-bootstrap endpoint.
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && urlPath === '/__preview/widget-bootstrap') {
      return handleWidgetBootstrap(req, res, deps);
    }

    // --- Shared Bearer auth for all remaining /__preview/* endpoints ---
    // These carry the server-session JWT in the Authorization header. Most
    // are called server-to-server (cloud API → Fly machine), but the web
    // client calls GET /__preview/health cross-origin as its readiness probe.
    // This router answers ahead of Hono's cors() middleware, so it applies
    // the same policy itself: preflights (which carry no credentials) are
    // answered before auth, and every response is readable cross-origin.
    if (handleCorsPreflight(req, res)) return true;
    setCorsHeaders(res);

    const bearerToken = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : undefined;

    const authResult = await deps.auth.authenticate(bearerToken, networkContextOf(req));
    if (authResult.reason === 'network' && authResult.network) return refuseNetwork(res, authResult.network);
    if (!authResult.success) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return true;
    }

    // -----------------------------------------------------------------------
    // POST /__preview/config-invalidate
    //
    // Called by the cloud API when widget auto-inject is toggled on/off so
    // the proxy drops its cached widget config and refetches on next HTML
    // response. Body: { kind: 'widget', projectId? } — `kind` reserved for
    // future config categories but currently only 'widget' is supported.
    // If `projectId` is present, only that project's entry is dropped; if
    // absent (older BE), the whole server's cache is cleared.
    // -----------------------------------------------------------------------
    if (req.method === 'POST' && urlPath === '/__preview/config-invalidate') {
      let body: { kind?: unknown; projectId?: unknown } = {};
      try {
        const raw = await readBody(req);
        if (raw.length > 0) body = JSON.parse(raw) as typeof body;
      } catch {
        // Malformed body is non-fatal — fall through to a full server clear.
      }
      const projectId = typeof body.projectId === 'string' ? body.projectId : undefined;
      if (projectId !== undefined) {
        clearWidgetConfigCache({ serverId: deps.serverId ?? undefined, workspaceProjectId: projectId });
      } else {
        clearWidgetConfigCache({ serverId: deps.serverId ?? undefined });
      }
      // 200 + JSON body (not 204) so callers using `fetchFromServer`, which
      // always calls `res.json()`, don't report spurious "push failed" log
      // lines on what was actually a successful invalidation.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return true;
    }

    // -----------------------------------------------------------------------
    // GET /__preview/health?port=N
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && urlPath === '/__preview/health') {
      // --- Port validation ---
      const params = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
      const portStr = params.get('port') ?? '';
      const port = Number(portStr);
      if (
        !portStr ||
        !Number.isInteger(port) ||
        port < 1 ||
        port > 65535 ||
        String(port) !== portStr
      ) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid port' }));
        return true;
      }

      // A private job's port is its member's: whether it listens is theirs to know.
      if (deps.mayReachPort && !deps.mayReachPort(port, authResult.userId ?? null)) {
        return refusePrivate(res, 'This preview belongs to a teammate’s private job.');
      }

      // --- TCP probe ---
      const listening = await probePort(port);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ready: listening,
          listening,
          bootId: deps.tracker.bootId,
        }),
      );
      return true;
    }

    // -----------------------------------------------------------------------
    // POST /__preview/start-channel
    //
    // Reconciles terminal sessions with configured preview-start commands.
    // Response: { bootId, sessions: Array<{ commandId, terminalSessionId, name?,
    //            command, started, alreadyStarted }> }
    // -----------------------------------------------------------------------
    if (req.method === 'POST' && urlPath === '/__preview/start-channel') {
      // --- Parse JSON body ---
      let body: { channelId?: unknown; force?: unknown };
      try {
        const raw = await readBody(req);
        body = raw.length === 0 ? {} : (JSON.parse(raw) as typeof body);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        return true;
      }

      if (!body.channelId || typeof body.channelId !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'channelId required' }));
        return true;
      }

      const channelId = body.channelId;
      const force = body.force === true;

      // A private job's channel is its member's alone: nobody else starts, restarts (force closes its terminals) or
      // reads what it runs. Decided before anything of it is looked up, so a refusal says nothing of it.
      if (deps.privacy && deps.privacy.accessOf(channelId, authResult.userId ?? null) !== 'all') {
        return refusePrivate(res, 'Only the member this job belongs to can act on it.');
      }

      // --- Channel lookup ---
      const channel = deps.channelService.get(channelId);
      if (!channel) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Channel not found' }));
        return true;
      }

      // --- Resolve configured commands ---
      // Precedence:
      //   1. `previewStartCommands` array (new multi-command field)
      //   2. legacy `previewStartCommand` string (old data, treated as single entry)
      //   3. legacy agent `startingCommand` (preserves pre-refactor behavior for agent channels)
      // The same deterministic legacy command id is used for both (2) and (3) —
      // intentional: a channel toggling between the two legacy fields shouldn't
      // trigger a respawn.
      // Slot mode: the preview slot already runs these commands on the pinned
      // port. Spawning them here too would start a second dev stack outside the
      // slot — the gateway must defer to it rather than reconcile its own.
      if (deps.isSlotModeChannel?.(channelId)) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: 'Project uses single-slot preview mode; the preview slot owns these processes',
          code: 'slot_mode',
        }));
        return true;
      }

      // The job this channel is (its sessions are the job's: they run as its principal with Isolate jobs on).
      const backingJob = deps.jobService.listByChannel(channelId, { includeArchived: true })[0] ?? null;
      // A private job runs only what it was created with (JobPrivacy.launchOf, as services/agentLaunch.ts): never the
      // channel's preview commands or starting command, which a teammate may have edited since.
      const privateLaunch = deps.privacy?.launchOf(channelId, backingJob?.projectId ?? null) ?? null;
      let commands: Array<{ id: string; name?: string; command: string }>;
      let cwd: string | undefined;
      if (privateLaunch) {
        const start = (privateLaunch.startingCommand ?? '').trim();
        commands = start ? [{ id: legacyCommandId(channelId), command: start }] : [];
        cwd = privateLaunch.startingFolder ?? undefined;
      } else {
        const resolved = resolvePreviewCommands(channelId, channel.agentConfig ?? undefined);
        const legacyAgentStart = (channel.agentConfig?.startingCommand ?? '').trim();
        commands = resolved.length > 0
          ? resolved
          : (legacyAgentStart !== ''
              ? [{ id: legacyCommandId(channelId), command: legacyAgentStart }]
              : []);
        cwd = channel.agentConfig?.startingFolder ?? undefined;
      }

      if (commands.length === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Channel has no startingCommand' }));
        return true;
      }

      // --- Force: close existing preview-gateway sessions first ---
      const existingAll = deps.terminalManager.getSessionsForAgent(channelId);
      if (force) {
        for (const s of existingAll) {
          if (s.commandId !== undefined) {
            deps.terminalManager.close(s.id);
            deps.tracker.reset(channelId, s.commandId);
          }
        }
      }
      const existingAfterForce = force
        ? deps.terminalManager.getSessionsForAgent(channelId)
        : existingAll;

      // Index existing sessions by commandId for fast lookup.
      const byCommandId = new Map<string, string>();
      for (const s of existingAfterForce) {
        if (s.commandId) byCommandId.set(s.commandId, s.id);
      }

      // --- Reconcile: for each configured command, ensure a session exists ---
      const sessionResults: Array<{
        commandId: string;
        terminalSessionId: string;
        name?: string;
        command: string;
        started: boolean;
        alreadyStarted: boolean;
      }> = [];

      for (const cmd of commands) {
        const existingId = byCommandId.get(cmd.id);
        if (existingId) {
          sessionResults.push({
            commandId: cmd.id,
            terminalSessionId: existingId,
            name: cmd.name,
            command: cmd.command,
            started: false,
            alreadyStarted: true,
          });
          continue;
        }

        const sessionId = deps.terminalManager.createSession(channelId, {
          cwd,
          source: 'preview-gateway',
          label: cmd.name,
          commandId: cmd.id,
          ...(backingJob ? { jobId: backingJob.id } : {}),
        });
        deps.terminalManager.write(sessionId, cmd.command.replace(/\r?\n/g, '\r') + '\r');
        deps.tracker.markStarted(channelId, cmd.id);

        sessionResults.push({
          commandId: cmd.id,
          terminalSessionId: sessionId,
          name: cmd.name,
          command: cmd.command,
          started: true,
          alreadyStarted: false,
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          bootId: deps.tracker.bootId,
          sessions: sessionResults,
        }),
      );
      return true;
    }

    // Unknown /__preview/* path — fall through
    return false;
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Read the full request body as a UTF-8 string. */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Relay a widget-bootstrap request from the browser to the cloud API.
 *
 * Browser → Fly proxy: GET /__preview/widget-bootstrap (preview_token cookie)
 * Fly proxy → cloud API: POST /api/servers/:serverId/preview/widget-bootstrap
 *                        (HMAC-signed { serverId, projectId, userId })
 * Cloud API → Fly proxy: { widgetToken, config } | 404
 * Fly proxy → browser: same JSON, same status
 *
 * The acting user is established HERE, locally, from the cookie — either a
 * preview-scoped token (whose claims this workspace signed itself) or a
 * workspace session token. The cookie value is never forwarded: the cloud API
 * cannot verify a preview token, and forwarding a session token would hand a
 * user credential to a service that only needs to know *who* the request is
 * for. What goes upstream is a signed assertion of that identity, which the BE
 * accepts only after confirming the user is a member of this workspace.
 */
async function handleWidgetBootstrap(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: PreviewInternalDeps,
): Promise<boolean> {
  // Fly-Replay for wrong-machine requests is handled at the top of the HTTP
  // server in server.ts (via `maybeReplayHttp`), so by the time we get here
  // we're guaranteed to be on the target machine.

  // No shared key ⇒ no SERVER_TOKEN on this workspace (local dev / self-hosted)
  // ⇒ we cannot authenticate to the cloud API, and there is no cloud widget to
  // bootstrap. Same "unavailable" shape as an unconfigured cloud API.
  if (!deps.cloudApiUrl || !deps.serverId || !deps.sharedKey) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Preview widget bootstrap unavailable' }));
    return true;
  }

  const cookies = parseCookies(req.headers.cookie);
  // Read the app-scoped `preview_token-<scope>` cookie first, falling back
  // to the machineId-suffixed and legacy unsuffixed names during the
  // cookie-name transition window.
  const cookieScope = getPreviewCookieScope(process.env.FLY_MACHINE_ID || '');
  const previewToken = getPreviewTokenCookie(cookies, process.env.FLY_MACHINE_ID || '', cookieScope);
  if (!previewToken) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Missing preview_token' }));
    return true;
  }

  // Establish the acting user locally. A preview-scoped token carries its own
  // claims (this workspace minted and signed them); anything else is offered
  // to the auth service as a workspace session token, exactly as before.
  // A caller presenting neither still gets 401 — nothing is relayed.
  const network = networkContextOf(req);
  const previewClaims = deps.verifyPreviewSessionToken?.(previewToken) ?? null;
  let actingUserId: string | null = null;
  if (previewClaims) {
    // A derived credential, held to its session's network clause + the live policy.
    const refusal = deps.auth.networkRefusal(previewCredential(previewClaims), network);
    if (refusal) return refuseNetwork(res, refusal);
    actingUserId = previewClaims.userId;
  } else {
    const authResult = await deps.auth.authenticate(previewToken, network);
    if (authResult.reason === 'network' && authResult.network) return refuseNetwork(res, authResult.network);
    actingUserId = authResult.success ? authResult.userId ?? null : null;
  }
  if (!actingUserId) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid preview_token' }));
    return true;
  }

  // Resolve port → projectId from the live job table. Fail closed if we
  // can't pin it down — never mint a widget token for an unknown project.
  const parsedPreview = parsePreviewSubdomain(req.headers.host, deps.previewDomain);
  const port = parsedPreview && 'port' in parsedPreview ? parsedPreview.port : null;
  const workspaceProjectId = resolveProjectIdForPortWithService(
    deps.jobService,
    deps.projectService,
    deps.serverId,
    port,
  );

  if (!workspaceProjectId) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No widget for this preview' }));
    return true;
  }
  // A private job's preview is its member's: nobody else is handed a widget into it.
  if (port !== null && deps.mayReachPort && !deps.mayReachPort(port, actingUserId)) {
    return refusePrivate(res, 'This preview belongs to a teammate’s private job.');
  }

  try {
    const url = `${deps.cloudApiUrl.replace(/\/$/, '')}/api/servers/${deps.serverId}/preview/widget-bootstrap`;
    // The signature covers these exact bytes — sign the same string we send.
    const body = JSON.stringify({
      serverId: deps.serverId,
      projectId: workspaceProjectId,
      userId: actingUserId,
    });
    const timestamp = new Date().toISOString();
    const upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-runhq-timestamp': timestamp,
        'x-runhq-signature': signPayload(deps.sharedKey, timestamp, body),
      },
      body,
      signal: AbortSignal.timeout(5000),
    });
    const text = await upstream.text();
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
    });
    res.end(text);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream widget-bootstrap failed' }));
  }
  return true;
}
