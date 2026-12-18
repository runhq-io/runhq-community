import fs from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const FILE = '.runhq-cred-token';

/**
 * Absolute path to the per-container credential-helper secret file.
 * Exposed so in-container helpers (e.g. the browser opener script) can read
 * the secret at runtime instead of embedding its value in a world-readable file.
 */
export function credentialSecretPath(dataDir: string): string {
  return join(dataDir, FILE);
}

/**
 * Ensure a per-container credential-helper secret exists at `<dataDir>/.runhq-cred-token`
 * and return it. Idempotent: reuses an existing secret. The file is 0600 — only the
 * server (and root processes inside the same isolated container) can read it.
 */
export function ensureCredentialSecret(dataDir: string): string {
  const p = join(dataDir, FILE);
  try {
    const existing = fs.readFileSync(p, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // not present yet
  }
  const secret = randomBytes(32).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(p, secret, { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch { /* best effort */ }
  return secret;
}
