import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { AgentMemoryStore } from './agentMemoryStore.js';
import { buildMemoryTools, buildMemoryReadProxy, describeAvailableMemory } from './memoryTools.js';
import { resolveValue } from './templating.js';

let store: AgentMemoryStore;
const A = 'agent_1';
beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); store = new AgentMemoryStore(getDb()); });
afterEach(() => { closeDb(); });

function tool(name: string) {
  const t = buildMemoryTools(store, A, 'run1').find(x => x.definition.name === name);
  if (!t) throw new Error(`tool ${name} not built`);
  return t;
}

describe('memory tools', () => {
  it('memory_set then memory_get round-trips a JSON value', async () => {
    await tool('memory_set').handle({ namespace: 'posted', key: 'h1', value: { url: 'u' } });
    const r = await tool('memory_get').handle({ namespace: 'posted', key: 'h1' });
    expect(r.success).toBe(true);
    expect(JSON.parse(r.output!)).toEqual({ value: { url: 'u' } });
  });

  it('memory_get reports a miss without throwing', async () => {
    const r = await tool('memory_get').handle({ namespace: 'posted', key: 'nope' });
    expect(r.success).toBe(true);
    expect(JSON.parse(r.output!)).toEqual({ value: null });
  });

  it('memory_list returns newest-first', async () => {
    await tool('memory_set').handle({ namespace: 'posted', key: 'a', value: 1 });
    await tool('memory_set').handle({ namespace: 'posted', key: 'b', value: 2 });
    const r = await tool('memory_list').handle({ namespace: 'posted' });
    const entries = JSON.parse(r.output!).entries as Array<{ key: string }>;
    expect(entries.map(e => e.key)).toEqual(['b', 'a']);
  });

  it('memory_set surfaces a cap error as a tool failure (not a throw)', async () => {
    const big = 'x'.repeat(20 * 1024);
    const r = await tool('memory_set').handle({ namespace: 'ns', key: 'k', value: big });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/exceeds/i);
  });
});

describe('memory templating proxy', () => {
  it('resolves {{memory.ns.key}} to the stored value', () => {
    store.set(A, 'posted', 'lastUrl', 'https://x.com/p/1', 'r');
    const ctx = { memory: buildMemoryReadProxy(store, A) };
    expect(resolveValue('{{memory.posted.lastUrl}}', ctx)).toBe('https://x.com/p/1');
  });

  it('absent memory key resolves to empty string in interpolation (no throw)', () => {
    const ctx = { memory: buildMemoryReadProxy(store, A) };
    expect(resolveValue('v=[{{memory.posted.missing}}]', ctx)).toBe('v=[]');
  });
});

import { resolveAgenticInstructions } from './executors/agenticBase.js';

describe('agentic instruction memory merge', () => {
  it('resolves {{memory.ns.key}} in agentic instructions without leaking secrets', () => {
    store.set(A, 'cfg', 'TOPIC', 'launch', 'r');
    const exec = { ctx: {}, agentId: A, memory: store } as unknown as import('./executors/base.js').ExecutionContext;
    expect(resolveAgenticInstructions('Write about {{memory.cfg.TOPIC}}; auth {{secret.TOKEN}}', exec))
      .toBe('Write about launch; auth {{secret.TOKEN}}');
  });
});

describe('describeAvailableMemory', () => {
  it('lists namespaces with counts, or empty string when none', () => {
    expect(describeAvailableMemory(store, A)).toBe('');
    store.set(A, 'posted', 'a', 1, 'r');
    const s = describeAvailableMemory(store, A);
    expect(s).toMatch(/posted \(1\)/);
    expect(s).toMatch(/memory_get/);
  });
});
