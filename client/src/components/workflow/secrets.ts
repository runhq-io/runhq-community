/**
 * Generates a cryptographically random 64-hex-character webhook secret
 * using the Web Crypto API (always available in browsers and Node.js ≥15).
 */
export function generateWebhookSecret(): string {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
}
