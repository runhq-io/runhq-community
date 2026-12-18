/**
 * Signing the workspace in to (and out of) its coder CLIs — the handlers,
 * written once and mounted at two scopes.
 *
 * The credential each CLI keeps is ONE file for the whole workspace
 * (`~/.claude/.credentials.json`, `$CODEX_HOME/auth.json`), read alike by the
 * coder chats, the coder terminals and the assistant's coder agents. Two
 * surfaces ask for a sign-in, so there are two scopes over the same handlers:
 *
 *   /agents/:id/{claude,codex}/…   a channel's coder chat (claudeSessions.ts):
 *                                  gated on the channel — manage_agent there,
 *                                  and refused for a confined job's channel
 *   /coders/{claude,codex}/…       the server's coder AGENTS (the chat dock's
 *                                  agent picker): gated on the server-level
 *                                  manage_agent, the permission that creates
 *                                  and edits those agents
 *
 * Every route answers with the CLI's own status (never the fact that a
 * command ran) and where a sign-in in progress stands; a refused sign-in or
 * sign-out is still a 200 with `success: false` — the request was served.
 */
import { Hono, type Context } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { CLAUDE_LOGIN_METHODS, isClaudeLoginMethod, type ClaudeLoginService } from '../../services/claudeSessions/ClaudeLoginService.js';
import { CODEX_LOGIN_METHODS, isCodexLoginMethod, type CodexLoginService } from '../../services/codexSessions/CodexLoginService.js';

type Ctx = Context<{ Variables: Variables }>;
/** A refusal to answer with, or null to proceed. */
export type LoginGate = (c: Ctx) => Response | null;

/** The wire code of {@link ownerSignInGate}'s refusal. */
export const OWNER_SIGN_IN_ONLY_CODE = 'owner_sign_in_only' as const;

/**
 * Whose account a coder may be signed in to.
 *
 * On a workspace whose plan has no RunHQ AI (RunHQ Free) everything the server
 * and its jobs ask a model runs on the coder sign-in, on a computer that
 * belongs to the workspace's owner — who can read everything on it, a
 * credential file included. So the sign-in there is the OWNER's alone: a
 * member is never asked for, and can never put, their own Claude or Codex
 * account on someone else's computer, nor sign the owner's out, cancel the owner's sign-in in
 * progress, or change which of the owner's accounts is the live one
 * (claudeAccounts.ts). The same holds on an owner's own computer while its
 * plan is not known yet (ModelRouter.status). `ServerAiStatus
 * .coderSignInOwnerOnly` tells the client the same, so it offers nobody else
 * the panel. Applies on top of each mount's own permission gate, to EVERY
 * route that changes the sign-in; reading its status stays with that gate.
 */
export function ownerSignInGate(deps: Pick<RouteDeps, 'config' | 'serverModel'>): LoginGate {
  return (c) => {
    if (deps.config.authMode === 'none') return null;
    if (!deps.serverModel?.status().coderSignInOwnerOnly || c.get('isOwner')) return null;
    return c.json({
      success: false,
      error: 'Only the owner of this workspace can sign its coders in or out: AI here runs on the owner\'s own account.',
      code: OWNER_SIGN_IN_ONLY_CODE,
    }, 403);
  };
}

/**
 * `claude auth login` behind a link-plus-code panel, and `claude auth logout`.
 * `prefix` is the route prefix without the trailing `/login`.
 */
export function registerClaudeLoginRoutes(api: Hono<{ Variables: Variables }>, prefix: string, gate: LoginGate, service: ClaudeLoginService | undefined, changeGate: LoginGate): void {
  const guarded = (c: Ctx) => {
    const refused = gate(c);
    if (refused) return refused;
    if (!service) return c.json({ success: false, error: 'Claude Code not available' }, 503);
    return null;
  };
  /** For the routes that change whose account the workspace is signed in to. */
  const guardedChange = (c: Ctx) => gate(c) ?? changeGate(c) ?? guarded(c);

  /** Whether the workspace is signed in (per the CLI) and where a sign-in in progress stands. */
  api.get(`${prefix}/login`, async (c) => {
    const refused = guarded(c);
    if (refused) return refused;
    const status = await service!.status();
    return c.json({ success: true, status, login: service!.current() });
  });

  /** Start a sign-in. Body `{ method }`: `claudeai` (a Claude plan, the default) or `console` (Anthropic Console, API usage billing). */
  api.post(`${prefix}/login/start`, async (c) => {
    const refused = guardedChange(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const method = body.method ?? 'claudeai';
    if (!isClaudeLoginMethod(method)) return c.json({ success: false, error: `Unknown account type; expected one of ${CLAUDE_LOGIN_METHODS.join(', ')}` }, 400);
    const login = await service!.start(method);
    return c.json({ success: login.phase !== 'failed', login });
  });

  api.post(`${prefix}/login/code`, async (c) => {
    const refused = guardedChange(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code : '';
    if (!code.trim() || code.length > 2048) return c.json({ success: false, error: 'Paste the code from the sign-in page' }, 400);
    return c.json({ success: true, login: service!.submitCode(code) });
  });

  // Ends the sign-in in progress — the owner's, where the sign-in is theirs.
  api.post(`${prefix}/login/cancel`, async (c) => {
    const refused = guardedChange(c);
    if (refused) return refused;
    return c.json({ success: true, login: service!.cancel() });
  });

  /**
   * Sign the workspace out — `claude auth logout`. One credential per
   * workspace, so this ends Claude for every session and agent in it.
   */
  api.post(`${prefix}/logout`, async (c) => {
    const refused = guardedChange(c);
    if (refused) return refused;
    const result = await service!.signOut();
    return c.json({ success: result.signedOut, status: result.status, login: service!.current(), error: result.error });
  });
}

/**
 * `codex login --device-auth` (a link and a one-time code; nothing is pasted
 * back), an OpenAI API key via `codex login --with-api-key`, and `codex logout`.
 */
export function registerCodexLoginRoutes(api: Hono<{ Variables: Variables }>, prefix: string, gate: LoginGate, service: CodexLoginService | undefined, changeGate: LoginGate): void {
  const guarded = (c: Ctx) => {
    const refused = gate(c);
    if (refused) return refused;
    if (!service) return c.json({ success: false, error: 'Codex not available' }, 503);
    return null;
  };
  /** For the routes that change whose account the workspace is signed in to. */
  const guardedChange = (c: Ctx) => gate(c) ?? changeGate(c) ?? guarded(c);

  /** Whether the workspace is signed in to Codex (per `codex login status`) and where a sign-in in progress stands. */
  api.get(`${prefix}/login`, async (c) => {
    const refused = guarded(c);
    if (refused) return refused;
    const status = await service!.status();
    return c.json({ success: true, status, login: service!.current() });
  });

  /**
   * Start a sign-in. Body `{ method }`: `chatgpt` (the default — a device
   * code to approve in the browser) or `api-key` (with `apiKey`, which is
   * never echoed back or logged).
   */
  api.post(`${prefix}/login/start`, async (c) => {
    const refused = guardedChange(c);
    if (refused) return refused;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const method = body.method ?? 'chatgpt';
    if (!isCodexLoginMethod(method)) return c.json({ success: false, error: `Unknown account type; expected one of ${CODEX_LOGIN_METHODS.join(', ')}` }, 400);
    if (method === 'api-key') {
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      if (!apiKey.trim()) return c.json({ success: false, error: 'Paste an OpenAI API key' }, 400);
      const login = await service!.signInWithApiKey(apiKey);
      return c.json({ success: login.phase !== 'failed', login });
    }
    const login = await service!.start();
    return c.json({ success: login.phase !== 'failed', login });
  });

  // Ends the sign-in in progress — the owner's, where the sign-in is theirs.
  api.post(`${prefix}/login/cancel`, async (c) => {
    const refused = guardedChange(c);
    if (refused) return refused;
    return c.json({ success: true, login: service!.cancel() });
  });

  /** Sign the workspace out of Codex — `codex logout`; the result is `login status` re-asked. */
  api.post(`${prefix}/logout`, async (c) => {
    const refused = guardedChange(c);
    if (refused) return refused;
    const result = await service!.signOut();
    return c.json({ success: result.signedOut, status: result.status, login: service!.current(), error: result.error });
  });
}

/**
 * The server-scoped mount: `/coders/{claude,codex}/…`, for the accounts the
 * server's coder agents run on. No channel is involved (a chat dock chat may
 * not exist yet), so the gate is the server-level `manage_agent`.
 */
export function createCoderAccountRoutes(deps: Pick<RouteDeps, 'config' | 'roleService' | 'claudeLoginService' | 'codexLoginService' | 'serverModel'>): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(deps.config, deps.roleService);
  const gate: LoginGate = (c) => {
    const denied = requireServerPermission(c, 'manage_agent');
    return denied ? c.json({ success: false, error: denied }, 403) : null;
  };
  const changeGate = ownerSignInGate(deps);
  registerClaudeLoginRoutes(api, '/coders/claude', gate, deps.claudeLoginService, changeGate);
  registerCodexLoginRoutes(api, '/coders/codex', gate, deps.codexLoginService, changeGate);
  return api;
}
