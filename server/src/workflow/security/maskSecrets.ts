/**
 * Mask values whose object key looks secret-shaped, returning a deep copy.
 *
 * Used by the workflow engine before publishing `workflow.step.input` and any
 * other observability event that mirrors executor input. The contract: keys
 * matching the secret pattern have their value replaced with `'[REDACTED]'`
 * regardless of the original value's type. Non-secret keys are deep-cloned
 * recursively so the caller can hand the result to a JSON serializer without
 * worrying about structural sharing with the original (which may still be in
 * use by an executing step).
 *
 * Keys are matched case-insensitively against /token|secret|password|api[_-
 * ]?key/ so common shapes (`token`, `accessToken`, `apiKey`, `api_key`,
 * `API_KEY`, `password`, `client_secret`, …) are caught. We deliberately do
 * NOT scan string *values* for secret patterns — value-based scanning has high
 * false-positive rates (UUIDs, hex hashes, base64 blobs) and the executor
 * input shape is structured enough that key-based redaction is sufficient for
 * the debug-context use case. Per-executor input shapes that embed secrets
 * inside opaque strings (e.g. a templated URL with an inline token) are out
 * of scope for this layer and should be sanitized at the executor boundary.
 *
 * Cycle handling: returns the literal `'[CYCLE]'` for any object/array
 * encountered a second time on the active descent path. This keeps the
 * function safe against accidentally introduced cycles without throwing —
 * critical because this runs inline on the publish path and a throw would
 * abort the run.
 */

const SECRET_KEY = /token|secret|password|api[_-]?key/i;
const REDACTED = '[REDACTED]';
const CYCLE = '[CYCLE]';

export function maskSecrets(value: unknown): unknown {
  return clone(value, new WeakSet());
}

function clone(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value as object)) return CYCLE;
  seen.add(value as object);

  if (Array.isArray(value)) {
    const out = value.map(v => clone(v, seen));
    seen.delete(value as object);
    return out;
  }

  // Preserve common non-plain objects by reference-typed value: Date, Buffer,
  // Map, Set, Error, etc. Cloning these structurally is rarely what callers
  // want and risks mangling them. We still recurse into plain objects.
  const proto = Object.getPrototypeOf(value);
  const isPlain = proto === Object.prototype || proto === null;
  if (!isPlain) {
    seen.delete(value as object);
    return value;
  }

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src)) {
    out[k] = SECRET_KEY.test(k) ? REDACTED : clone(src[k], seen);
  }
  seen.delete(value as object);
  return out;
}
