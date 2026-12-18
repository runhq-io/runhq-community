/**
 * `/auth/*`: RunHQ Community's sign-in, setup, sessions and accounts — the
 * API `packages/ui/src/edition/localAuth.ts` speaks.
 *
 * Every write needs its CSRF token (`X-RunHQ-CSRF`), bound to the session or,
 * before sign-in, to the visit (`GET /auth/state` hands it out). Refusals are
 * `{ error: <code>, message }`.
 */
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { RoleService } from '../../../services/RoleService.js';
import type { IncomingMessage } from 'node:http';
import { networkContextOf } from '../../../auth/clientIp.js';
import { AccountError, type LocalAccounts, type SessionOrigin } from './LocalAccounts.js';
import type { LocalAccountRow, LocalSessionRow } from './accountStore.js';
import type { LocalAuthService } from './LocalAuthService.js';
import { newVisitId, serializeCookie, type CookieNames, type CsrfTokens } from './sessionCookies.js';
import { USER_SESSION_TTL_MS, SETUP_SESSION_TTL_MS } from './LocalAccounts.js';
import { accountRole, setAccountAdmin, type LocalRole } from './accountRoles.js';
import type { PreviewTicketResponse } from '@runhq/server-protocol';
import type { LocalPreviewSignIn } from './previewSignIn.js';

const MAX_BODY_BYTES = 16 * 1024;
const VISIT_COOKIE_MAX_AGE_S = 24 * 60 * 60;

export interface LocalAuthRouteDeps {
  accounts: LocalAccounts;
  auth: LocalAuthService;
  cookies: CookieNames;
  csrf: CsrfTokens;
  roleService: RoleService;
  serverId: () => string;
  previewSignIn: LocalPreviewSignIn;
}

interface SignedInContext {
  account: LocalAccountRow;
  session: LocalSessionRow;
}

const headerReader = (c: Context) => ({ method: c.req.method, header: (name: string) => c.req.header(name) });

function refuse(c: Context, err: unknown) {
  if (err instanceof AccountError) {
    if (err.retryAfterS) c.header('Retry-After', String(err.retryAfterS));
    return c.json({ error: err.code, message: err.message }, err.status as 400);
  }
  console.error('[LocalAuth] request failed:', err);
  return c.json({ error: 'internal', message: 'Something went wrong on the server.' }, 500);
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function originOf(c: Context): SessionOrigin {
  const ua = c.req.header('user-agent') ?? null;
  return { userAgent: ua ? ua.slice(0, 256) : null, ip: networkContextOf((c.env as { incoming?: IncomingMessage } | undefined)?.incoming).clientIp };
}

export function registerLocalAuthRoutes(app: Hono<any>, deps: LocalAuthRouteDeps): void {
  const { accounts, auth, cookies, csrf, roleService } = deps;

  const setSessionCookie = (c: Context, token: string, ttlMs: number) =>
    c.header('Set-Cookie', serializeCookie(cookies, cookies.session, token, { maxAgeS: ttlMs / 1000 }), { append: true });
  const clearSessionCookie = (c: Context) =>
    c.header('Set-Cookie', serializeCookie(cookies, cookies.session, '', { maxAgeS: 0 }), { append: true });

  const signedIn = (c: Context): SignedInContext | null => {
    const token = auth.sessionCookie(headerReader(c));
    return token ? accounts.signedIn(token) : null;
  };

  const roleOf = (account: LocalAccountRow): LocalRole => accountRole(roleService, deps.serverId(), account);
  const userView = (account: LocalAccountRow) => ({ id: account.id, email: account.email, name: account.name, role: roleOf(account) });
  const mayManage = (account: LocalAccountRow) => roleOf(account) !== 'member';

  app.use('/auth/*', bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: 'too_large', message: 'Request too large.' }, 413) }));
  // Never cached: every answer here is about this browser's session.
  app.use('/auth/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  // Every write carries the CSRF token of its session (or, before sign-in, its visit).
  app.use('/auth/*', async (c, next) => {
    if (!auth.csrfOk(headerReader(c))) {
      return c.json({ error: 'csrf', message: 'This request is missing its CSRF token. Reload the page and try again.' }, 403);
    }
    await next();
  });

  app.get('/auth/state', (c) => {
    const req = headerReader(c);
    const token = auth.sessionCookie(req);
    const session = token ? accounts.anySession(token) : null;
    if (token && !session) clearSessionCookie(c);
    const user = token ? accounts.signedIn(token) : null;
    let csrfToken: string;
    if (session) {
      csrfToken = csrf.tokenFor({ sessionId: session.id });
    } else {
      let visit = auth.visitCookie(req);
      if (!visit) {
        visit = newVisitId();
        c.header('Set-Cookie', serializeCookie(cookies, cookies.visit, visit, { maxAgeS: VISIT_COOKIE_MAX_AGE_S }), { append: true });
      }
      csrfToken = csrf.tokenFor({ visitId: visit });
    }
    return c.json({
      mode: 'local',
      setupRequired: accounts.setupRequired,
      user: user ? userView(user.account) : null,
      csrfToken,
    });
  });

  // ── First run ────────────────────────────────────────────────────────────

  app.post('/auth/token', async (c) => {
    try {
      const body = await jsonBody(c);
      const opened = accounts.exchangeOwnerToken(body.token, originOf(c));
      setSessionCookie(c, opened.token, SETUP_SESSION_TTL_MS);
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });

  app.post('/auth/setup', async (c) => {
    try {
      const token = auth.sessionCookie(headerReader(c));
      const setup = token ? accounts.setupSession(token) : null;
      if (!setup) throw new AccountError('setup_required', 403, 'Open the sign-in link the server printed first.');
      const body = await jsonBody(c);
      const opened = await accounts.createOwner(setup.id, { name: body.name, email: body.email, password: body.password }, originOf(c));
      setSessionCookie(c, opened.token, USER_SESSION_TTL_MS);
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });

  // ── Sign-in ──────────────────────────────────────────────────────────────

  app.post('/auth/login', async (c) => {
    try {
      const body = await jsonBody(c);
      const opened = await accounts.login({ email: body.email, password: body.password }, originOf(c));
      setSessionCookie(c, opened.token, USER_SESSION_TTL_MS);
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });

  app.post('/auth/logout', (c) => {
    const token = auth.sessionCookie(headerReader(c));
    const session = token ? accounts.anySession(token) : null;
    if (session) accounts.logout(session.id);
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  app.post('/auth/invite/accept', async (c) => {
    try {
      const body = await jsonBody(c);
      const accepted = await accounts.acceptInvite({ token: body.token, name: body.name, password: body.password }, originOf(c));
      if (accepted.account.inviteAdmin) setAccountAdmin(roleService, deps.serverId(), accepted.account.id, true);
      setSessionCookie(c, accepted.token, USER_SESSION_TTL_MS);
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });

  // ── Your account ─────────────────────────────────────────────────────────

  app.post('/auth/password', async (c) => {
    try {
      const me = signedIn(c);
      if (!me) return c.json({ error: 'unauthorized', message: 'Sign in first.' }, 401);
      const body = await jsonBody(c);
      await accounts.changePassword(me.account.id, me.session.id, { currentPassword: body.currentPassword, newPassword: body.newPassword });
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });

  app.get('/auth/sessions', (c) => {
    const me = signedIn(c);
    if (!me) return c.json({ error: 'unauthorized', message: 'Sign in first.' }, 401);
    const sessions = accounts.store.sessionsOf(me.account.id).map((s) => ({
      id: s.id,
      createdAt: new Date(s.createdAt).toISOString(),
      lastSeenAt: new Date(s.lastSeenAt).toISOString(),
      userAgent: s.userAgent,
      ip: s.ip,
      current: s.id === me.session.id,
    }));
    return c.json({ sessions });
  });

  app.delete('/auth/sessions/:id', (c) => {
    try {
      const me = signedIn(c);
      if (!me) return c.json({ error: 'unauthorized', message: 'Sign in first.' }, 401);
      const id = c.req.param('id');
      accounts.revokeSession(me.account.id, id);
      if (id === me.session.id) clearSessionCookie(c);
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });

  // ── Previews ─────────────────────────────────────────────────────────────

  // A single-use ticket that signs this browser in to one preview (previewSignIn.ts). A write, so the CSRF check
  // above holds it to this app's own pages: no other site can have one minted for its visitor.
  app.post('/auth/preview-ticket', async (c) => {
    try {
      const me = signedIn(c);
      if (!me) return c.json({ error: 'unauthorized', message: 'Sign in first.' }, 401);
      const body = await jsonBody(c);
      const issued = deps.previewSignIn.issue(me, body.port);
      const answer: PreviewTicketResponse = { ticket: issued.ticket, expiresAt: new Date(issued.expiresAt).toISOString() };
      return c.json(answer);
    } catch (err) {
      return refuse(c, err);
    }
  });

  // ── The server's accounts (owner and admins) ─────────────────────────────

  const manager = (c: Context): SignedInContext | Response => {
    const me = signedIn(c);
    if (!me) return c.json({ error: 'unauthorized', message: 'Sign in first.' }, 401);
    if (!mayManage(me.account)) return c.json({ error: 'forbidden', message: 'Only the owner and admins manage accounts.' }, 403);
    return me;
  };

  app.get('/auth/users', (c) => {
    const me = manager(c);
    if (me instanceof Response) return me;
    const users = accounts.store.list().map((a) => ({
      ...userView(a),
      ...(a.pending ? { role: (a.inviteAdmin ? 'admin' : 'member') as LocalRole } : {}),
      createdAt: new Date(a.createdAt).toISOString(),
      pending: a.pending,
      totpEnabled: false,
    }));
    return c.json({ users });
  });

  app.post('/auth/users', async (c) => {
    try {
      const me = manager(c);
      if (me instanceof Response) return me;
      const body = await jsonBody(c);
      if (body.role !== 'admin' && body.role !== 'member') throw new AccountError('forbidden', 400, 'Choose admin or member.');
      const invited = accounts.invite({ email: body.email, name: body.name, admin: body.role === 'admin' }, me.account.id);
      return c.json({ invite: { token: invited.token, expiresAt: new Date(invited.account.inviteExpiresAt!).toISOString() } }, 201);
    } catch (err) {
      return refuse(c, err);
    }
  });

  app.patch('/auth/users/:id', async (c) => {
    try {
      const me = manager(c);
      if (me instanceof Response) return me;
      const target = accounts.store.get(c.req.param('id'));
      if (!target) throw new AccountError('not_found', 404, 'No such account.');
      const body = await jsonBody(c);
      if (body.role !== undefined) {
        if (target.isOwner) throw new AccountError('forbidden', 403, 'The owner’s role can’t change.');
        if (body.role !== 'admin' && body.role !== 'member') throw new AccountError('forbidden', 400, 'Choose admin or member.');
        if (target.pending) {
          accounts.setInvitedRole(target.id, body.role === 'admin');
        } else {
          setAccountAdmin(roleService, deps.serverId(), target.id, body.role === 'admin');
        }
      }
      if (body.name !== undefined) accounts.rename(target.id, body.name);
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });

  app.delete('/auth/users/:id', (c) => {
    try {
      const me = manager(c);
      if (me instanceof Response) return me;
      const id = c.req.param('id');
      accounts.remove(id);
      roleService.removeAllUserRoles(deps.serverId(), id);
      return c.json({ ok: true });
    } catch (err) {
      return refuse(c, err);
    }
  });
}
