/**
 * Reading an IP-allowlist refusal off the wire.
 *
 * Every RunHQ surface refuses a request from an address the account's
 * workspaces do not allow the same way: HTTP 403 with an `IpNotAllowedBody`
 * (`{ error: 'IP_NOT_ALLOWED', ip, workspaces, bypass? }`), or on a WebSocket
 * an `auth:result`/`auth_result` frame carrying it in `network` followed by a
 * close with `IP_NOT_ALLOWED_CLOSE_CODE`.
 *
 * A refusal is a verdict on the ADDRESS, never on the credential: the same
 * tokens work again from an allowed network. Everything here exists so callers
 * can tell it apart from the 401/403s that DO end a session.
 */
import {
  IP_NOT_ALLOWED,
  IP_NOT_ALLOWED_CLOSE_CODE,
  type IpBlockedWorkspace,
  type IpBypassMethod,
  type IpBypassOffer,
  type IpNotAllowedBody,
} from '@runhq/server-protocol';

export { IP_NOT_ALLOWED, IP_NOT_ALLOWED_CLOSE_CODE };
export type { IpNotAllowedBody, IpBlockedWorkspace, IpBypassOffer, IpBypassMethod };

/**
 * The refusal in `value`, normalised, or null when `value` is not one.
 *
 * Lenient about the optional parts (a missing `ip` reads as "could not be
 * determined", malformed workspace entries are dropped) and strict about the
 * one thing that makes it a refusal: `error === 'IP_NOT_ALLOWED'`.
 */
export function parseIpNotAllowed(value: unknown): IpNotAllowedBody | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.error !== IP_NOT_ALLOWED) return null;
  const workspaces: IpBlockedWorkspace[] = Array.isArray(v.workspaces)
    ? v.workspaces.flatMap((w) => {
        if (!w || typeof w !== 'object') return [];
        const { id, name } = w as Record<string, unknown>;
        return typeof id === 'string' && typeof name === 'string' ? [{ id, name }] : [];
      })
    : [];
  const body: IpNotAllowedBody = {
    error: IP_NOT_ALLOWED,
    ip: typeof v.ip === 'string' && v.ip.length > 0 ? v.ip : null,
    workspaces,
  };
  const bypass = v.bypass as Record<string, unknown> | undefined;
  if (
    bypass && typeof bypass === 'object' &&
    typeof bypass.challengeToken === 'string' &&
    Array.isArray(bypass.methods)
  ) {
    body.bypass = {
      challengeToken: bypass.challengeToken,
      expiresAt: typeof bypass.expiresAt === 'string' ? bypass.expiresAt : '',
      methods: bypass.methods.filter(
        (m): m is IpBypassMethod =>
          m === 'totp' || m === 'recovery_code' || m === 'passkey' || m === 'email_enroll',
      ),
      grantTtlSeconds: typeof bypass.grantTtlSeconds === 'number' ? bypass.grantTtlSeconds : 0,
    };
  }
  return body;
}

/**
 * The refusal a response carries, or null. Reads a CLONE, so the caller can
 * still consume the body itself.
 */
export async function readIpNotAllowed(res: Response): Promise<IpNotAllowedBody | null> {
  if (res.status !== 403) return null;
  try {
    return parseIpNotAllowed(await res.clone().json());
  } catch {
    return null;
  }
}

/** A synthetic 403 carrying `body` — what a refused request looks like to its caller. */
export function ipNotAllowedResponse(body: IpNotAllowedBody): Response {
  return new Response(JSON.stringify(body), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Thrown where a flow cannot continue because the address is refused
 * (the workspace connect, a session mint). Callers stop retrying on it: the
 * blocked screen owns the retry.
 */
export class NetworkBlockedError extends Error {
  constructor(readonly body: IpNotAllowedBody) {
    super(IP_NOT_ALLOWED);
    this.name = 'NetworkBlockedError';
  }
}

export function isNetworkBlockedError(err: unknown): err is NetworkBlockedError {
  return err instanceof Error && err.name === 'NetworkBlockedError' && 'body' in err;
}
