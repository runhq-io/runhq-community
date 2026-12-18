// server/src/services/prPreview/previewToken.ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function sig(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/**
 * Sign a port+job-scoped preview token. `exp` is an absolute epoch-ms expiry.
 *
 * The token is bound to BOTH the port AND the `jobId` that minted it. Preview
 * ports are recycled from a small range, so a port-only token would alias onto
 * whatever job later reuses the port — letting a still-valid token reach a
 * different ticket's preview. Binding the jobId closes that aliasing: the proxy
 * resolves the port's CURRENT job at validation time and rejects on mismatch.
 *
 * `jobId` is embedded as a token segment, so it must not contain a `.` (job ids
 * are `job_<base62>` — dot-free by construction).
 */
export function signPreviewToken(secret: string, port: number, exp: number, jobId: string): string {
  const payload = `${port}.${exp}.${jobId}`;
  return `${payload}.${sig(secret, payload)}`;
}

/**
 * True iff `token` is well-formed, signature matches `secret`, not expired at
 * `nowMs`, the port matches, AND the token's bound jobId equals `expectedJobId`
 * (the job currently occupying the port). A null/empty `expectedJobId` — no live
 * preview on this port — always fails closed.
 */
export function verifyPreviewToken(
  secret: string,
  token: string,
  port: number,
  nowMs: number,
  expectedJobId: string | null,
): boolean {
  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [p, e, j, s] = parts;
  const expected = sig(secret, `${p}.${e}.${j}`);
  const a = Buffer.from(s);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  if (Number(p) !== port) return false;
  const exp = Number(e);
  if (!Number.isFinite(exp) || exp < nowMs) return false;
  // Bind to the job that minted the token: reject if the port has since been
  // reallocated to a different job, if no job currently holds it, or if the
  // port's occupant is the MAIN checkout — main has no job, so there is nothing
  // to bind to, and main previews never had staff tokens in the first place.
  // Accepting an unbound token here would authorize whoever inherits the port.
  if (!expectedJobId || j !== expectedJobId) return false;
  return true;
}
