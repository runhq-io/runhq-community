import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { AgentMemoryStore } from '../agentMemoryStore.js';
import { buildMemoryReadProxy } from '../memoryTools.js';
import { resolveShellCommand } from '../templating.js';

// Proves a deterministic executor's resolve-time merge ({ ...ctx, memory })
// exposes {{memory.ns.key}} the same way {{secret.NAME}} works.
let store: AgentMemoryStore;
beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); store = new AgentMemoryStore(getDb()); });
afterEach(() => { closeDb(); });

describe('memory in deterministic templating', () => {
  it('resolves {{memory.ns.key}} inside a shell command', () => {
    store.set('a1', 'cfg', 'WPURL', 'https://blog.example', 'r');
    const ctx = { memory: buildMemoryReadProxy(store, 'a1') };
    expect(resolveShellCommand('curl {{memory.cfg.WPURL}}', ctx)).toBe('curl https://blog.example');
  });
});
