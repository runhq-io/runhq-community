import { describe, it, expect } from 'vitest';
import { baselineIds, reconcileRefresh } from './refreshSnapshot';

const row = (id: string, name = id) => ({ id, name });

describe('reconcileRefresh — a snapshot that raced a live store', () => {
  it('drops a row deleted while the socket was down', () => {
    const baseline = baselineIds([row('a'), row('b')]);
    // The workspace still shows both; the server no longer has b.
    const out = reconcileRefresh([row('a')], [row('a'), row('b')], baseline);
    expect(out.map((r) => r.id)).toEqual(['a']);
  });

  it('keeps a row created after the snapshot was requested', () => {
    const baseline = baselineIds([row('a')]);
    // `c` was created while init() was in flight — the server assembled the
    // snapshot before it existed, so its absence proves nothing.
    const out = reconcileRefresh([row('a')], [row('a'), row('c')], baseline);
    expect(out.map((r) => r.id).sort()).toEqual(['a', 'c']);
  });

  it('prefers the snapshot copy of a row present in both', () => {
    const baseline = baselineIds([row('a', 'stale')]);
    const out = reconcileRefresh([row('a', 'fresh')], [row('a', 'stale')], baseline);
    // First occurrence wins when the caller builds a Map in order.
    expect(new Map(out.map((r) => [r.id, r.name])).get('a')).toBe('fresh');
  });

  it('is a plain replace when the store did not move', () => {
    const baseline = baselineIds([row('a'), row('b')]);
    const out = reconcileRefresh([row('a'), row('b')], [row('a'), row('b')], baseline);
    expect(out.map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('drops a row that was deleted AND re-created is not a case it invents', () => {
    // A row known at request time, absent from the snapshot, still present
    // locally: deleted remotely. Dropped — ids are not reused.
    const baseline = baselineIds([row('a')]);
    expect(reconcileRefresh([], [row('a')], baseline)).toEqual([]);
  });

  it('accepts an empty baseline (a cold store) without inventing rows', () => {
    const out = reconcileRefresh([row('a')], [], baselineIds([]));
    expect(out.map((r) => r.id)).toEqual(['a']);
  });
});
