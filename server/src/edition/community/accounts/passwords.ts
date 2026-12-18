/**
 * Local account passwords: argon2id (RFC 9106), stored as a PHC string.
 *
 * Parameters follow OWASP's argon2id baseline (19 MiB, 2 passes, 1 lane).
 * Stored strings carry their own parameters, so raising them later only
 * changes new hashes; `needsRehash` tells the login path when to upgrade one.
 *
 * `@noble/hashes` (audited, pure JS, already a server dependency) because
 * Node 22 has no built-in argon2; its async variant yields to the event loop
 * while it works, so one sign-in does not stall every open socket.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { argon2idAsync } from '@noble/hashes/argon2.js';

export interface Argon2Params {
  /** Memory, KiB. */
  m: number;
  /** Passes. */
  t: number;
  /** Lanes. */
  p: number;
}

export const PASSWORD_PARAMS: Argon2Params = { m: 19_456, t: 2, p: 1 };

/** Shortest password a local account may have. */
export const MIN_PASSWORD_LENGTH = 10;
/** Longest: hashing is the expensive part of a sign-in; nobody types more. */
export const MAX_PASSWORD_LENGTH = 1024;

const SALT_BYTES = 16;
const HASH_BYTES = 32;

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64').replace(/=+$/, '');
const unb64 = (text: string): Buffer => Buffer.from(text, 'base64');

/** Why `password` may not be a local account's password, or null when it may. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== 'string') return 'A password is required.';
  if ([...password].length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  return null;
}

async function derive(password: string, salt: Uint8Array, params: Argon2Params): Promise<Uint8Array> {
  return argon2idAsync(password.normalize('NFKC'), salt, { m: params.m, t: params.t, p: params.p, dkLen: HASH_BYTES });
}

/** `$argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>` for `password`. */
export async function hashPassword(password: string, params: Argon2Params = PASSWORD_PARAMS): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, params);
  return `$argon2id$v=19$m=${params.m},t=${params.t},p=${params.p}$${b64(salt)}$${b64(hash)}`;
}

interface ParsedHash {
  params: Argon2Params;
  salt: Buffer;
  hash: Buffer;
}

function parse(stored: string): ParsedHash | null {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(stored);
  if (!match) return null;
  const params = { m: Number(match[1]), t: Number(match[2]), p: Number(match[3]) };
  // Refuse absurd parameters a tampered row could carry (a DoS, not a bypass).
  if (params.m < 8 * params.p || params.m > 1_048_576 || params.t < 1 || params.t > 16 || params.p < 1 || params.p > 16) return null;
  const salt = unb64(match[4]);
  const hash = unb64(match[5]);
  if (salt.length < 8 || hash.length < 16) return null;
  return { params, salt, hash };
}

/** Whether `password` is the one `stored` was made from. A malformed `stored` matches nothing. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (!parsed) return false;
  const candidate = Buffer.from(await derive(password, parsed.salt, parsed.params));
  return candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash);
}

/** Whether `stored` was made with weaker parameters than today's. */
export function needsRehash(stored: string, params: Argon2Params = PASSWORD_PARAMS): boolean {
  const parsed = parse(stored);
  return !parsed || parsed.params.m < params.m || parsed.params.t < params.t;
}

/**
 * A hash of nothing anyone knows. A sign-in for an email with no account is
 * verified against it, so it costs what a real one does: the response time
 * does not say whether the account exists.
 */
let decoy: Promise<string> | null = null;
export function decoyPasswordHash(): Promise<string> {
  decoy ??= hashPassword(randomBytes(32).toString('base64'));
  return decoy;
}
