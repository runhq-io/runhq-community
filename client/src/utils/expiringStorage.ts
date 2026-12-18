/**
 * Read/write wrappers around Storage (sessionStorage/localStorage) that
 * attach a timestamp to each value and treat any entry not touched within
 * the TTL as missing. Reads renew the timestamp, so actively-used keys
 * stay alive indefinitely while keys for deleted/abandoned resources
 * (jobs, channels) age out on their own.
 *
 * Designed for ephemeral UI preferences (per-job active tab, tab order,
 * per-job tab and graph-panel choices). Not suitable for durable user data.
 */

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

type Envelope = { v: string; t: number };

const isEnvelope = (x: unknown): x is Envelope =>
  typeof x === 'object' && x !== null &&
  typeof (x as { v?: unknown }).v === 'string' &&
  typeof (x as { t?: unknown }).t === 'number';

export function getExpiring(
  storage: Storage,
  key: string,
  ttlMs: number = DEFAULT_TTL_MS,
): string | null {
  const raw = storage.getItem(key);
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Legacy bare string written before this helper existed. Treat as
    // fresh and upgrade in place so future reads use the new format.
    setExpiring(storage, key, raw, ttlMs);
    return raw;
  }

  if (isEnvelope(parsed)) {
    if (Date.now() - parsed.t > ttlMs) {
      storage.removeItem(key);
      return null;
    }
    // Renew on read.
    setExpiring(storage, key, parsed.v, ttlMs);
    return parsed.v;
  }

  // Valid JSON that isn't an envelope — e.g. a legacy JSON-encoded array
  // like `["a","b"]`. The caller expects the raw string back (they will
  // JSON.parse it themselves); upgrade the storage entry to the new shape.
  setExpiring(storage, key, raw, ttlMs);
  return raw;
}

export function setExpiring(
  storage: Storage,
  key: string,
  value: string,
  _ttlMs: number = DEFAULT_TTL_MS,
): boolean {
  try {
    storage.setItem(key, JSON.stringify({ v: value, t: Date.now() }));
    return true;
  } catch {
    // Quota exceeded or storage disabled — drop silently. These are UI
    // preferences; losing them is harmless. Callers that keep something the
    // person would miss read the result and hold it elsewhere.
    return false;
  }
}
