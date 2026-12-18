// server/src/services/secrets/vault/vaultCrypto.ts
/**
 * Cryptographic primitives of the vault (node:crypto only).
 *
 *   master key (32 bytes, from a KeySource)
 *     ├─ HKDF-SHA256(info="runhq-vault v1 aes-256-gcm") → data key for AES-256-GCM
 *     └─ HMAC-SHA256(master, "runhq-vault-key-check")    → key-check value in vault.json
 *
 * The master key is never used directly as a cipher key, so the published
 * key-check value and the ciphertexts are under separate, independent keys.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { VaultIntegrityError, VaultKeyError } from './errors.js';

export const MASTER_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_CHECK_LABEL = 'runhq-vault-key-check';
const DATA_KEY_INFO = 'runhq-vault v1 aes-256-gcm';

export function assertMasterKey(key: Buffer, origin: string): void {
  if (key.length !== MASTER_KEY_BYTES) {
    throw new VaultKeyError(`The vault key from ${origin} is ${key.length} bytes; expected ${MASTER_KEY_BYTES}. It is corrupt or not a RunHQ vault key.`);
  }
}

/** Hex HMAC-SHA256(key, "runhq-vault-key-check"). */
export function computeKeyCheck(masterKey: Buffer): string {
  return createHmac('sha256', masterKey).update(KEY_CHECK_LABEL).digest('hex');
}

/** Constant-time comparison of a key against the stored key-check value. */
export function keyMatchesCheck(masterKey: Buffer, storedCheck: string): boolean {
  const expected = Buffer.from(storedCheck, 'hex');
  const actual = Buffer.from(computeKeyCheck(masterKey), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function deriveDataKey(masterKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), DATA_KEY_INFO, 32));
}

export interface SealedBox {
  iv: string;   // base64, 12 bytes, fresh per seal
  tag: string;  // base64, 16-byte GCM tag
  ct: string;   // base64 ciphertext
}

/** AES-256-GCM with a random 96-bit IV; `aad` is authenticated, not encrypted. */
export function seal(dataKey: Buffer, plaintext: Buffer, aad: Buffer): SealedBox {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', dataKey, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

/** Inverse of {@link seal}. Throws VaultIntegrityError when authentication fails. */
export function open(dataKey: Buffer, box: SealedBox, aad: Buffer, what: string): Buffer {
  const iv = Buffer.from(box.iv, 'base64');
  const tag = Buffer.from(box.tag, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new VaultIntegrityError(`${what} is malformed (bad IV or tag length).`);
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', dataKey, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]);
  } catch {
    // GCM reports every authentication failure the same way ("Unsupported state
    // or unable to authenticate data"); the cause is one of exactly these three.
    throw new VaultIntegrityError(
      `${what} failed authentication: it was modified, copied from another scope, or encrypted under a different vault key.`,
    );
  }
}

/** scrypt parameters, persisted in vault.json for passphrase-derived keys. */
export interface ScryptParams {
  /** base64, ≥ 16 random bytes */
  salt: string;
  N: number;
  r: number;
  p: number;
}

/** OWASP's recommended scrypt setting: N=2^17, r=8, p=1 (~128 MiB, a few hundred ms). */
export const DEFAULT_SCRYPT_COST = { N: 2 ** 17, r: 8, p: 1 } as const;
const MIN_SALT_BYTES = 16;
/**
 * Accepted range for N, both when choosing and when LOADING params from
 * vault.json: the floor (2^15) is the weakest setting a vault may be created
 * with; the ceiling bounds a tampered file's memory/CPU demand.
 */
const MIN_LOG2_N = 15;
const MAX_LOG2_N = 20;

export function newScryptParams(cost: { N: number; r: number; p: number } = DEFAULT_SCRYPT_COST): ScryptParams {
  const params = { salt: randomBytes(MIN_SALT_BYTES).toString('base64'), N: cost.N, r: cost.r, p: cost.p };
  validateScryptParams(params);
  return params;
}

export function validateScryptParams(params: ScryptParams): void {
  const log2N = Math.log2(params.N);
  const ok =
    Number.isInteger(log2N) && log2N >= MIN_LOG2_N && log2N <= MAX_LOG2_N &&
    Number.isInteger(params.r) && params.r >= 1 && params.r <= 32 &&
    Number.isInteger(params.p) && params.p >= 1 && params.p <= 16 &&
    Buffer.from(params.salt, 'base64').length >= MIN_SALT_BYTES;
  if (!ok) throw new VaultKeyError('vault.json has invalid passphrase (scrypt) parameters; the file is corrupt.');
}

export function deriveKeyFromPassphrase(passphrase: string, params: ScryptParams): Promise<Buffer> {
  validateScryptParams(params);
  // scrypt needs 128·N·r bytes; give it twice that so Node's default 32 MiB cap never trips.
  const maxmem = 2 * 128 * params.N * params.r;
  return new Promise((resolve, reject) => {
    scrypt(passphrase.normalize('NFC'), Buffer.from(params.salt, 'base64'), MASTER_KEY_BYTES,
      { N: params.N, r: params.r, p: params.p, maxmem },
      (err, key) => (err ? reject(err) : resolve(key)));
  });
}
