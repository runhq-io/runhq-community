/**
 * The cookies a Community browser session lives in, and its CSRF token.
 *
 *   session  HttpOnly, SameSite=Strict, Path=/; `Secure` and the `__Host-`
 *            prefix when the browser reaches the server over TLS (direct, or
 *            through a trusted proxy). On plain-http loopback Secure is left
 *            off: Safari refuses to store Secure cookies from http://localhost.
 *   visit    The same flags; a random value minted before anyone signs in,
 *            so the sign-in forms have a CSRF token to send too.
 *
 * The CSRF token is HMAC(key, what it binds): the session's public id, or the
 * visit cookie. A page on another origin can neither read it (the response
 * is same-origin only) nor compute it (the key never leaves this server), so
 * a forged write carries the cookie but not the header, and is refused.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeSecretFile } from './ownerToken.js';

export const CSRF_HEADER = 'x-runhq-csrf';
const KEY_FILE = 'local-auth.key';

export interface CookieNames {
  session: string;
  visit: string;
  secure: boolean;
}

export function cookieNames(secure: boolean): CookieNames {
  return secure
    ? { session: '__Host-runhq_session', visit: '__Host-runhq_visit', secure }
    : { session: 'runhq_session', visit: 'runhq_visit', secure };
}

/** The cookies of a `Cookie` header. A name sent twice is ambiguous and read as absent. */
export function parseCookies(header: string | undefined | null): Map<string, string> {
  const out = new Map<string, string>();
  const repeated = new Set<string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    if (out.has(name)) repeated.add(name);
    out.set(name, value);
  }
  for (const name of repeated) out.delete(name);
  return out;
}

export interface SetCookieOptions {
  /** Seconds; 0 deletes the cookie. Absent: a browser-session cookie. */
  maxAgeS?: number;
}

/** A `Set-Cookie` value with this server's flags. */
export function serializeCookie(names: CookieNames, name: string, value: string, options: SetCookieOptions = {}): string {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (names.secure) parts.push('Secure');
  if (options.maxAgeS !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeS))}`);
  return parts.join('; ');
}

/** Values a cookie of ours can hold (base64url tokens): anything else is not ours and is ignored. */
export function isTokenShaped(value: string | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

export function newVisitId(): string {
  return randomBytes(24).toString('base64url');
}

/** The CSRF key: made once per data dir (0600), so a restart does not invalidate open pages' tokens. */
export function loadCsrfKey(dataDir: string): Buffer {
  return loadSecretKey(dataDir, KEY_FILE);
}

/**
 * A 256-bit key of this server's, `<dataDir>/<fileName>`: read when it is
 * there, else made once and written 0600 (writeSecretFile), so it outlives
 * restarts. One file per purpose: no key signs two kinds of thing.
 */
export function loadSecretKey(dataDir: string, fileName: string): Buffer {
  const file = path.join(dataDir, fileName);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{43,}$/.test(existing)) return Buffer.from(existing, 'base64url');
  } catch {
    // none yet
  }
  const key = randomBytes(32);
  writeSecretFile(file, `${key.toString('base64url')}\n`);
  return key;
}

export class CsrfTokens {
  constructor(private readonly key: Buffer) {}

  /** The token for a session (by public id) or a visit. */
  tokenFor(binding: { sessionId: string } | { visitId: string }): string {
    const subject = 'sessionId' in binding ? `s:${binding.sessionId}` : `v:${binding.visitId}`;
    return createHmac('sha256', this.key).update(subject).digest('base64url');
  }

  matches(presented: string | undefined, binding: { sessionId: string } | { visitId: string }): boolean {
    if (!presented || presented.length > 128) return false;
    const expected = Buffer.from(this.tokenFor(binding));
    const given = Buffer.from(presented);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
}
