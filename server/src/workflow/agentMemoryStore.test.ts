import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { AgentMemoryStore } from './agentMemoryStore.js';
import { CAPS } from './resourceCaps.js';

let store: AgentMemoryStore;
const A = 'agent_1';

beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); store = new AgentMemoryStore(getDb()); });
afterEach(() => { closeDb(); });

describe('AgentMemoryStore', () => {
  it('set then get returns the parsed value', () => {
    store.set(A, 'posted', 'hash1', { url: 'u', topic: 't' }, 'run1');
    expect(store.get(A, 'posted', 'hash1')).toEqual({ url: 'u', topic: 't' });
  });

  it('get returns null for a missing key', () => {
    expect(store.get(A, 'posted', 'nope')).toBeNull();
  });

  it('set upserts (last write wins) and bumps updatedAt', () => {
    store.set(A, 'prefs', 'tone', 'dry', 'run1');
    store.set(A, 'prefs', 'tone', 'wry', 'run2');
    expect(store.get(A, 'prefs', 'tone')).toBe('wry');
    expect(store.list(A, 'prefs')).toHaveLength(1);
  });

  it('list returns entries newest-first, capped by limit', () => {
    store.set(A, 'posted', 'a', 1, 'r');
    store.set(A, 'posted', 'b', 2, 'r');
    store.set(A, 'posted', 'c', 3, 'r');
    const out = store.list(A, 'posted', { limit: 2 });
    expect(out.map(e => e.key)).toEqual(['c', 'b']);
  });

  it('isolates by agentId', () => {
    store.set(A, 'posted', 'a', 1, 'r');
    expect(store.get('agent_2', 'posted', 'a')).toBeNull();
  });

  it('delete removes a key', () => {
    store.set(A, 'posted', 'a', 1, 'r');
    store.delete(A, 'posted', 'a');
    expect(store.get(A, 'posted', 'a')).toBeNull();
  });

  it('namespaceSummary returns namespace names + counts', () => {
    store.set(A, 'posted', 'a', 1, 'r');
    store.set(A, 'posted', 'b', 2, 'r');
    store.set(A, 'prefs', 'tone', 'dry', 'r');
    expect(store.namespaceSummary(A)).toEqual(
      expect.arrayContaining([
        { namespace: 'posted', count: 2 },
        { namespace: 'prefs', count: 1 },
      ]),
    );
  });

  it('rejects a value larger than MAX_MEMORY_VALUE_BYTES', () => {
    const big = 'x'.repeat(CAPS.MAX_MEMORY_VALUE_BYTES + 1);
    expect(() => store.set(A, 'ns', 'k', big, 'r')).toThrow(/exceeds/i);
  });

  it('evicts the oldest key when a namespace exceeds MAX_MEMORY_KEYS_PER_NAMESPACE', () => {
    for (let i = 0; i < CAPS.MAX_MEMORY_KEYS_PER_NAMESPACE + 5; i++) {
      store.set(A, 'posted', `k${i}`, i, 'r');
    }
    expect(store.list(A, 'posted', { limit: 10_000 }).length).toBe(CAPS.MAX_MEMORY_KEYS_PER_NAMESPACE);
    // earliest keys evicted
    expect(store.get(A, 'posted', 'k0')).toBeNull();
    expect(store.get(A, 'posted', `k${CAPS.MAX_MEMORY_KEYS_PER_NAMESPACE + 4}`)).toBe(CAPS.MAX_MEMORY_KEYS_PER_NAMESPACE + 4);
  });

  it('rejects a new namespace beyond MAX_MEMORY_NAMESPACES_PER_AGENT', () => {
    for (let i = 0; i < CAPS.MAX_MEMORY_NAMESPACES_PER_AGENT; i++) store.set(A, `ns${i}`, 'k', 1, 'r');
    expect(() => store.set(A, 'one_too_many', 'k', 1, 'r')).toThrow(/namespace/i);
  });
});
