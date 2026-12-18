/**
 * The RunHQ app host protocol: how the web client, running inside the RunHQ
 * mobile app's WebView, talks to the native app around it.
 *
 * The native app owns the session. It signs in, holds the refresh token and is
 * the ONLY party that ever refreshes or revokes. The embedded web client gets
 * an access token and, when it needs a fresh one, asks the host. Two parties
 * rotating one refresh token is what the server's reuse detection is there to
 * catch, and the refresh token is bound to the app's OAuth client anyway.
 *
 * Trust: react-native-webview gives every frame (including a cross-origin
 * preview iframe) the `ReactNativeWebView.postMessage` bridge, and any frame can
 * `parent.postMessage` into the page. So every message, both ways, carries a
 * per-page `nonce` that the host injects into the MAIN frame only. A frame
 * that doesn't know it can neither ask for tokens nor feed fake ones.
 */
import { isThemeId, type ThemeId } from '../tokens/themes';

export const HOST_PROTOCOL_VERSION = 1 as const;
export const HOST_MESSAGE_KIND = 'runhq-host' as const;
/** Where the host's injected script puts the handshake, on `window`. */
export const HOST_GLOBAL = '__RUNHQ_APP_HOST__' as const;
/**
 * Appended to the WebView's user agent by the host (applicationNameForUserAgent),
 * which — unlike the injected handshake — is in place before the page's first
 * script on every platform. Android runs the handshake injection only from
 * onPageStarted, which can lose the race with the page's scripts, so a page
 * whose user agent carries this waits briefly for the handshake before it
 * starts its session. Not a credential: trust comes from the nonce alone.
 */
export const HOST_USER_AGENT_TOKEN = 'RunHQApp/1' as const;

/** Whether `userAgent` says the page is (meant to be) inside the RunHQ app. */
export function userAgentClaimsAppHost(userAgent: string | null | undefined): boolean {
  return typeof userAgent === 'string' && userAgent.split(/\s+/).includes(HOST_USER_AGENT_TOKEN);
}

export interface HostHandshake {
  protocol: typeof HOST_PROTOCOL_VERSION;
  nonce: string;
  platform: 'ios' | 'android';
}

/** Web → host. */
export type EmbedToHost =
  /** Give me a fresh access token (mine expired or was refused). */
  | { type: 'auth.refresh'; id: string }
  /** The person asked to sign out: end the app's session (the web revokes nothing itself). */
  | { type: 'auth.signOut' }
  /**
   * This page has no session — it booted without the injected token (a lost
   * race, cleared storage). NOT a sign-out: the app's session may be fine, and
   * the host starts the page over with a fresh handshake instead.
   */
  | { type: 'auth.missing' }
  /** Leave the embedded surface for an app route — a path in the web's URL space. */
  | { type: 'navigate'; path: string }
  /** Go back out of the embedded surface (the web view's own "back" at its root). */
  | { type: 'back' }
  /** Open the app's navigation drawer (servers, projects): the embedded page's menu button. */
  | { type: 'drawer.open' };

/** Host → web. */
export type HostToEmbed =
  /** A fresh access token: the answer to `auth.refresh` (id), or a rotation the host made on its own (no id). */
  | { type: 'auth.tokens'; id?: string; accessToken: string; expiresAt: number }
  /** The refresh asked for with `id` failed: `signed_out` = the session is over; `transient` = try again later. */
  | { type: 'auth.refreshFailed'; id: string; reason: 'signed_out' | 'transient' }
  /**
   * The person switched the app's theme. The app owns it, as it owns the
   * session: the page draws the app's theme (the injection also stores it
   * before every load, so a fresh page starts in it).
   */
  | { type: 'theme'; theme: ThemeId };

type Envelope<T> = T & { kind: typeof HOST_MESSAGE_KIND; v: typeof HOST_PROTOCOL_VERSION; nonce: string };

export function encodeHostMessage<T extends EmbedToHost | HostToEmbed>(message: T, nonce: string): string {
  const envelope: Envelope<T> = { ...message, kind: HOST_MESSAGE_KIND, v: HOST_PROTOCOL_VERSION, nonce };
  return JSON.stringify(envelope);
}

/** Paths a message may name: same-origin app paths only (no `//host`, no `/\host`, no control chars). */
export function isAppPath(path: unknown): path is string {
  return typeof path === 'string'
    && path.length > 0
    && path.length <= 2048
    && path[0] === '/'
    && path[1] !== '/'
    && path[1] !== '\\'
    // eslint-disable-next-line no-control-regex
    && !/[\x00-\x1f\x7f\s]/.test(path);
}

function envelope(raw: unknown, nonce: string): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length > 64 * 1024 || !nonce) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const m = value as Record<string, unknown>;
  if (m.kind !== HOST_MESSAGE_KIND || m.v !== HOST_PROTOCOL_VERSION || m.nonce !== nonce) return null;
  return m;
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64;

/** A web → host message, checked — or null for anything else (wrong nonce, unknown type, bad fields). */
export function parseEmbedToHost(raw: unknown, nonce: string): EmbedToHost | null {
  const m = envelope(raw, nonce);
  if (!m) return null;
  switch (m.type) {
    case 'auth.refresh': return isId(m.id) ? { type: 'auth.refresh', id: m.id } : null;
    case 'auth.signOut': return { type: 'auth.signOut' };
    case 'auth.missing': return { type: 'auth.missing' };
    case 'navigate': return isAppPath(m.path) ? { type: 'navigate', path: m.path } : null;
    case 'back': return { type: 'back' };
    case 'drawer.open': return { type: 'drawer.open' };
    default: return null;
  }
}

/** A host → web message, checked — or null. */
export function parseHostToEmbed(raw: unknown, nonce: string): HostToEmbed | null {
  const m = envelope(raw, nonce);
  if (!m) return null;
  switch (m.type) {
    case 'auth.tokens':
      if (typeof m.accessToken !== 'string' || m.accessToken === '' || typeof m.expiresAt !== 'number' || !Number.isFinite(m.expiresAt)) return null;
      if (m.id !== undefined && !isId(m.id)) return null;
      return { type: 'auth.tokens', accessToken: m.accessToken, expiresAt: m.expiresAt, ...(m.id !== undefined ? { id: m.id as string } : {}) };
    case 'auth.refreshFailed':
      if (!isId(m.id) || (m.reason !== 'signed_out' && m.reason !== 'transient')) return null;
      return { type: 'auth.refreshFailed', id: m.id, reason: m.reason };
    case 'theme':
      return isThemeId(m.theme) ? { type: 'theme', theme: m.theme } : null;
    default:
      return null;
  }
}

/** The handshake on `globalObject` (the page's window) when it runs inside the RunHQ app — else null. */
export function readHostHandshake(globalObject: unknown): HostHandshake | null {
  const h = (globalObject as Record<string, unknown> | undefined)?.[HOST_GLOBAL] as Partial<HostHandshake> | undefined;
  if (!h || h.protocol !== HOST_PROTOCOL_VERSION || typeof h.nonce !== 'string' || h.nonce.length < 16) return null;
  if (h.platform !== 'ios' && h.platform !== 'android') return null;
  return { protocol: h.protocol, nonce: h.nonce, platform: h.platform };
}
