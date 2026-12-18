import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { getExpiring, setExpiring } from './expiringStorage';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

const makeStorage = (): Storage => {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear: () => store.clear(),
    getItem: (k) => store.has(k) ? store.get(k)! : null,
    setItem: (k, v) => { store.set(k, v); },
    removeItem: (k) => { store.delete(k); },
    key: (i) => Array.from(store.keys())[i] ?? null,
  };
};

describe('expiringStorage', () => {
  let storage: Storage;

  beforeEach(() => {
    storage = makeStorage();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-11T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('round-trips a string value', () => {
    setExpiring(storage, 'k', 'hello');
    expect(getExpiring(storage, 'k')).toBe('hello');
  });

  it('returns null for missing keys', () => {
    expect(getExpiring(storage, 'missing')).toBe(null);
  });

  it('expires entries older than the TTL', () => {
    setExpiring(storage, 'k', 'hello');
    vi.advanceTimersByTime(TTL_MS + 1);
    expect(getExpiring(storage, 'k')).toBe(null);
    // Stale entry is purged from storage.
    expect(storage.getItem('k')).toBe(null);
  });

  it('keeps entries just under the TTL', () => {
    setExpiring(storage, 'k', 'hello');
    vi.advanceTimersByTime(TTL_MS - 1);
    expect(getExpiring(storage, 'k')).toBe('hello');
  });

  it('renews the timestamp on read so active keys never expire', () => {
    setExpiring(storage, 'k', 'hello');
    // Advance most of the TTL, read (renews), advance again. If renewal
    // works, the second read should still succeed even though the total
    // elapsed time exceeds the TTL.
    vi.advanceTimersByTime(TTL_MS - 1000);
    expect(getExpiring(storage, 'k')).toBe('hello');
    vi.advanceTimersByTime(TTL_MS - 1000);
    expect(getExpiring(storage, 'k')).toBe('hello');
  });

  it('treats a legacy bare-string entry as fresh and upgrades it', () => {
    storage.setItem('legacy', 'raw-value');
    expect(getExpiring(storage, 'legacy')).toBe('raw-value');
    // Subsequent reads should see the new envelope shape.
    const stored = storage.getItem('legacy')!;
    expect(JSON.parse(stored)).toMatchObject({ v: 'raw-value' });
  });

  it('treats a legacy JSON-encoded value as fresh and returns the raw string', () => {
    // Code that previously did sessionStorage.setItem(k, JSON.stringify([...]))
    // and read it back with JSON.parse must keep working: get() must return
    // the same raw string the caller wrote.
    const legacyJson = JSON.stringify(['a', 'b', 'c']);
    storage.setItem('order', legacyJson);
    expect(getExpiring(storage, 'order')).toBe(legacyJson);
    // And the upgrade preserves the original string verbatim.
    vi.advanceTimersByTime(1000);
    expect(getExpiring(storage, 'order')).toBe(legacyJson);
  });

  it('honors a custom TTL', () => {
    const customTtl = 60_000;
    setExpiring(storage, 'k', 'hello', customTtl);
    vi.advanceTimersByTime(customTtl + 1);
    expect(getExpiring(storage, 'k', customTtl)).toBe(null);
  });
});
