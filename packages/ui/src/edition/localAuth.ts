/**
 * The Community edition's accounts: the workspace server's own local sign-in,
 * on the origin that served this app.
 *
 * The session is an HttpOnly, SameSite=Strict cookie the server sets; this
 * app never holds a token. Every request that changes something carries the
 * session's CSRF token in `X-RunHQ-CSRF`, read from `GET /auth/state`.
 *
 * `localAuthBackend` is the `AuthBackend` the Community build configures: it
 * keeps `useAuthStore`'s public state current, so every screen that asks
 * "who is signed in" works unchanged, while `useLocalAuthStore` holds what
 * only local accounts have (first-run setup, the role, the CSRF token).
 */
import { create } from 'zustand';
import type { PreviewTicketRequest, PreviewTicketResponse } from '@runhq/server-protocol';
import { useAuthStore, type AuthBackend } from '../stores/authStore';

export type LocalRole = 'owner' | 'admin' | 'member';

export interface LocalUser {
  id: string;
  email: string;
  name: string;
  role: LocalRole;
}

/** `GET /auth/state`. */
export interface LocalAuthState {
  mode: 'local';
  /** No owner exists yet: the one-time owner token, then setup, come first. */
  setupRequired: boolean;
  user: LocalUser | null;
  csrfToken: string;
}

export interface LocalSession {
  id: string;
  createdAt: string;
  lastSeenAt?: string | null;
  userAgent?: string | null;
  ip?: string | null;
  current?: boolean;
}

/** A local account as an owner/admin sees it (`GET /auth/users`). */
export interface LocalAccount extends LocalUser {
  createdAt?: string;
  /** Invited and not yet accepted. */
  pending?: boolean;
  totpEnabled?: boolean;
}

/** What `POST /auth/users` answers for an invitation. */
export interface LocalInvite {
  /** The link to send the person; built from `token` when the server gives only that. */
  url: string;
  expiresAt?: string | null;
}

/** A refusal from the local auth API, with the server's code when it has one. */
export class LocalAuthError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'LocalAuthError';
  }
}

const CSRF_HEADER = 'X-RunHQ-CSRF';

let csrfToken = '';

/** The session's CSRF token, for any same-origin request that changes something. */
export function localCsrfToken(): string {
  return csrfToken;
}

/** Headers every state-changing request to this server carries in the Community build. */
export function localCsrfHeaders(): Record<string, string> {
  return csrfToken ? { [CSRF_HEADER]: csrfToken } : {};
}

function isLocalRole(v: unknown): v is LocalRole {
  return v === 'owner' || v === 'admin' || v === 'member';
}

function parseUser(v: unknown): LocalUser | null {
  if (!v || typeof v !== 'object') return null;
  const u = v as Record<string, unknown>;
  if (typeof u.id !== 'string' || typeof u.email !== 'string') return null;
  return {
    id: u.id,
    email: u.email,
    name: typeof u.name === 'string' && u.name ? u.name : u.email,
    role: isLocalRole(u.role) ? u.role : 'member',
  };
}

export function parseLocalAuthState(body: unknown): LocalAuthState {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  return {
    mode: 'local',
    setupRequired: b.setupRequired === true,
    user: parseUser(b.user),
    csrfToken: typeof b.csrfToken === 'string' ? b.csrfToken : '',
  };
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function refusal(res: Response, body: unknown): LocalAuthError {
  const b = (body && typeof body === 'object' ? body : {}) as { error?: unknown; message?: unknown; code?: unknown };
  const code = typeof b.code === 'string' ? b.code : typeof b.error === 'string' && /^[a-z_]+$/.test(b.error) ? b.error : undefined;
  const message =
    typeof b.message === 'string' && b.message ? b.message
    : typeof b.error === 'string' && b.error ? b.error
    : typeof body === 'string' && body ? body
    : `HTTP ${res.status}`;
  return new LocalAuthError(message, res.status, code);
}

/** One request to the local auth API: same origin, the session cookie, the CSRF header on writes. */
export async function localAuthRequest<T = unknown>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') Object.assign(headers, localCsrfHeaders());
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const parsed = await readBody(res);
  if (!res.ok) throw refusal(res, parsed);
  return parsed as T;
}

/** `{ data: X }` or `X`, as the server's routes answer either. */
function unwrap<T>(body: unknown): T {
  if (body && typeof body === 'object' && 'data' in (body as Record<string, unknown>)) {
    return (body as { data: T }).data;
  }
  return body as T;
}

function listOf<T>(body: unknown, key: string): T[] {
  const v = unwrap<unknown>(body);
  if (Array.isArray(v)) return v as T[];
  const inner = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return Array.isArray(inner) ? (inner as T[]) : [];
}

// ---------------------------------------------------------------------------
// The one-time owner token
// ---------------------------------------------------------------------------

/**
 * Takes the one-time owner token the server printed (`/?token=…`) off the
 * address bar, so it never stays in history, a bookmark or a screenshot.
 * Runs before the router reads the URL. Null when there is none.
 */
export function takeOwnerTokenFromUrl(loc: Pick<Location, 'href'> = window.location, history: Pick<History, 'replaceState' | 'state'> = window.history): string | null {
  const url = new URL(loc.href);
  const token = url.searchParams.get('token');
  if (!token) return null;
  // Only the owner-token landing is `/?token=`; other pages (invite links) keep theirs.
  if (url.pathname !== '/') return null;
  url.searchParams.delete('token');
  history.replaceState(history.state, '', url.pathname + (url.search === '?' ? '' : url.search) + url.hash);
  return token;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

interface LocalAuthStore {
  /** Null until the first `/auth/state` answer. */
  state: LocalAuthState | null;
  /** The owner token was exchanged this visit: setup may proceed. */
  ownerTokenAccepted: boolean;
  /** Why the owner token was refused, when it was. */
  ownerTokenError: string | null;
}

export const useLocalAuthStore = create<LocalAuthStore>(() => ({
  state: null,
  ownerTokenAccepted: false,
  ownerTokenError: null,
}));

/** Publish a `/auth/state` answer: the CSRF token, the local store, and the shared auth store. */
function publish(state: LocalAuthState): LocalAuthState {
  csrfToken = state.csrfToken;
  useLocalAuthStore.setState({ state });
  const user = state.user;
  useAuthStore.setState({
    user: user ? { id: user.id, email: user.email, name: user.name, hasPassword: true } : null,
    // No bearer token in this edition: the session is the cookie.
    token: null,
    refreshToken: null,
    accessTokenExpiresAt: null,
    isAuthenticated: !!user,
    isLoading: false,
    connectionError: false,
  });
  return state;
}

/** Re-read `/auth/state` (after any sign-in change: the session, and so its CSRF token, changed). */
export async function refreshLocalAuthState(): Promise<LocalAuthState> {
  return publish(parseLocalAuthState(await localAuthRequest('GET', '/auth/state')));
}

/** Exchange the one-time owner token for the right to create the owner account. */
export async function exchangeOwnerToken(token: string): Promise<void> {
  try {
    // The CSRF token belongs to the visit, so read it before the first write.
    if (!csrfToken) await refreshLocalAuthState();
    await localAuthRequest('POST', '/auth/token', { token });
    useLocalAuthStore.setState({ ownerTokenAccepted: true, ownerTokenError: null });
  } catch (err) {
    useLocalAuthStore.setState({ ownerTokenAccepted: false, ownerTokenError: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally {
    await refreshLocalAuthState().catch(() => {});
  }
}

export async function setupOwner(input: { name: string; email: string; password: string }): Promise<void> {
  await localAuthRequest('POST', '/auth/setup', input);
  await refreshLocalAuthState();
}

export type LocalLoginResult = { ok: true } | { ok: false; totpRequired: true };

/** Sign in. A second factor, when the account has one, is asked for by `totpRequired`. */
export async function localLogin(input: { email: string; password: string; totp?: string }): Promise<LocalLoginResult> {
  if (!csrfToken) await refreshLocalAuthState();
  try {
    const body = await localAuthRequest<{ error?: string }>('POST', '/auth/login', input);
    if (body && typeof body === 'object' && body.error === 'totp_required') return { ok: false, totpRequired: true };
  } catch (err) {
    if (err instanceof LocalAuthError && err.code === 'totp_required') return { ok: false, totpRequired: true };
    throw err;
  }
  await refreshLocalAuthState();
  return { ok: true };
}

export async function localLogout(): Promise<void> {
  try {
    await localAuthRequest('POST', '/auth/logout');
  } finally {
    await refreshLocalAuthState().catch(() => {
      csrfToken = '';
      publish({ mode: 'local', setupRequired: false, user: null, csrfToken: '' });
    });
  }
}

export async function changeLocalPassword(input: { currentPassword: string; newPassword: string }): Promise<void> {
  await localAuthRequest('POST', '/auth/password', input);
  await refreshLocalAuthState();
}

export async function listLocalSessions(): Promise<LocalSession[]> {
  return listOf<LocalSession>(await localAuthRequest('GET', '/auth/sessions'), 'sessions');
}

export async function revokeLocalSession(id: string): Promise<void> {
  await localAuthRequest('DELETE', `/auth/sessions/${encodeURIComponent(id)}`);
}

export async function listLocalAccounts(): Promise<LocalAccount[]> {
  const raw = listOf<unknown>(await localAuthRequest('GET', '/auth/users'), 'users');
  return raw.flatMap((r) => {
    const user = parseUser(r);
    if (!user) return [];
    const extra = r as Record<string, unknown>;
    return [{
      ...user,
      createdAt: typeof extra.createdAt === 'string' ? extra.createdAt : undefined,
      pending: extra.pending === true,
      totpEnabled: extra.totpEnabled === true,
    }];
  });
}

/** The link an invited person opens: `/invite/accept?token=…` on this server. */
export function localInviteUrl(token: string, origin: string = window.location.origin): string {
  return `${origin}/invite/accept?token=${encodeURIComponent(token)}`;
}

/** Invite someone. The answer is the link to give them (the server sends no email). */
export async function inviteLocalAccount(input: { email: string; name?: string; role: Exclude<LocalRole, 'owner'> }): Promise<LocalInvite> {
  const body = unwrap<Record<string, unknown> | null>(await localAuthRequest('POST', '/auth/users', input)) ?? {};
  const invite = (body.invite && typeof body.invite === 'object' ? body.invite : body) as Record<string, unknown>;
  const url = typeof invite.url === 'string' && invite.url
    ? invite.url
    : typeof invite.token === 'string' && invite.token ? localInviteUrl(invite.token) : '';
  if (!url) throw new LocalAuthError('The server did not return an invitation link', 500);
  return { url, expiresAt: typeof invite.expiresAt === 'string' ? invite.expiresAt : null };
}

export async function updateLocalAccount(id: string, patch: { role?: Exclude<LocalRole, 'owner'>; name?: string }): Promise<void> {
  await localAuthRequest('PATCH', `/auth/users/${encodeURIComponent(id)}`, patch);
}

export async function deleteLocalAccount(id: string): Promise<void> {
  await localAuthRequest('DELETE', `/auth/users/${encodeURIComponent(id)}`);
}

export async function acceptLocalInvite(input: { token: string; name: string; password: string }): Promise<void> {
  if (!csrfToken) await refreshLocalAuthState();
  await localAuthRequest('POST', '/auth/invite/accept', input);
  await refreshLocalAuthState();
}

/**
 * A single-use ticket that signs this browser in to port `port`'s preview: the
 * preview is another origin, which this session's cookie never reaches.
 */
export async function requestPreviewTicket(port: number): Promise<PreviewTicketResponse> {
  if (!csrfToken) await refreshLocalAuthState();
  const request: PreviewTicketRequest = { port };
  const body = unwrap<Partial<PreviewTicketResponse> | null>(await localAuthRequest('POST', '/auth/preview-ticket', request));
  if (!body || typeof body.ticket !== 'string' || !body.ticket) throw new LocalAuthError('The server did not return a preview ticket', 500);
  return { ticket: body.ticket, expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : '' };
}

export function resetLocalAuthForTests(): void {
  csrfToken = '';
  useLocalAuthStore.setState({ state: null, ownerTokenAccepted: false, ownerTokenError: null });
}

/** May this person manage the server's accounts? */
export function mayManageLocalAccounts(user: LocalUser | null | undefined): boolean {
  return user?.role === 'owner' || user?.role === 'admin';
}

// ---------------------------------------------------------------------------
// The backend
// ---------------------------------------------------------------------------

export const localAuthBackend: AuthBackend = {
  kind: 'local',
  async checkAuth() {
    try {
      await refreshLocalAuthState();
    } catch (err) {
      // The server did not answer: a connection problem, not a sign-out.
      // eslint-disable-next-line no-console
      console.error('[localAuth] /auth/state failed:', err);
      useAuthStore.setState({ isLoading: false, connectionError: true });
    }
  },
  async logout() {
    await localLogout();
  },
  previewTicket: requestPreviewTicket,
};
