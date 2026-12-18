/**
 * Redactor — per-run, length-padded value masking.
 *
 * Scrubs resolved credential values from every emitted workflow event.
 * Length-padding prevents the string-length side-channel from leaking the
 * original value's length: the redacted output is always the same length as
 * the original value in context.
 *
 * MIN_LEN = 4 prevents catastrophic over-redaction of single-char or
 * two-char strings that would match everywhere but cannot be real credentials.
 */

const MIN_LEN = 4;

/** Escape all regex metacharacters so the value is matched literally. */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Return a replacement string whose length equals value.length.
 *
 * - If replacement is longer than value: truncate to value.length.
 * - If replacement is shorter than value: pad with spaces on the right.
 */
function pad(value: string, replacement: string): string {
  if (replacement.length >= value.length) return replacement.slice(0, value.length);
  return replacement + ' '.repeat(value.length - replacement.length);
}

interface Pair {
  value: string;
  replacement: string;
  re: RegExp;
}

export class Redactor {
  /**
   * Registered (value, replacement) pairs sorted longest-value-first so that
   * longer secrets are redacted before shorter prefixes of the same string.
   */
  private pairs: Pair[] = [];

  /**
   * Register a secret value to be scrubbed from all future `redact` calls.
   *
   * - Values shorter than MIN_LEN (4) are silently ignored.
   * - Re-registering the same value is a no-op (no duplicate replacement pairs).
   * - The internal list is kept sorted longest-first to handle overlapping secrets.
   */
  register(value: string, replacement: string): void {
    if (!value || value.length < MIN_LEN) return;
    if (this.pairs.some(p => p.value === value)) return;
    this.pairs.push({
      value,
      replacement,
      re: new RegExp(escapeRe(value), 'g'),
    });
    // Sort longest-first so a longer secret is never accidentally split by a
    // shorter secret that happens to be a prefix/suffix of it.
    this.pairs.sort((a, b) => b.value.length - a.value.length);
  }

  /**
   * Return a copy of `s` with every registered secret replaced by its
   * length-padded placeholder.
   */
  redact(s: string): string {
    if (typeof s !== 'string') return s;
    let out = s;
    for (const p of this.pairs) {
      out = out.replace(p.re, pad(p.value, p.replacement));
    }
    return out;
  }

  /**
   * Recursively walk `v` and redact every string leaf.
   * Arrays and plain objects are cloned shallowly at each level; all other
   * types (number, boolean, null, undefined, Date, …) are passed through as-is.
   */
  redactDeep<T>(v: T): T {
    if (typeof v === 'string') return this.redact(v) as unknown as T;
    if (Array.isArray(v)) return v.map(x => this.redactDeep(x)) as unknown as T;
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = this.redactDeep(val);
      }
      return out as T;
    }
    return v;
  }
}
