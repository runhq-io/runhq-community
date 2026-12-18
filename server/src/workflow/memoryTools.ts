import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { AdditionalTool } from '../agent/types.js';
import type { AgentMemoryStore } from './agentMemoryStore.js';
import type { ExecutionContext } from './executors/base.js';

const NS_KEY_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

export function buildMemoryTools(store: AgentMemoryStore, agentId: string, runId: string | null): AdditionalTool[] {
  const set: Tool = {
    name: 'memory_set',
    description:
      'Record a DURABLE domain fact that should survive across runs of this agent (e.g. something you ' +
      'posted, a user preference, a known fix). Stored under (namespace, key) and readable on every future ' +
      'run via memory_get/memory_list or {{memory.namespace.key}}. Store ONLY graph-invariant facts about ' +
      'the task/world — NOT node outputs, graph structure, or run-specific state (those are handled ' +
      'automatically). Use a stable namespace per concern (e.g. "posted", "preferences", "repairs").',
    input_schema: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: 'Stable group name, e.g. "posted".' },
        key: { type: 'string', description: 'Stable identity within the namespace, e.g. a content hash or url.' },
        value: { description: 'Any JSON value (object/array/string/number).' },
      },
      required: ['namespace', 'key', 'value'],
    },
  };
  const get: Tool = {
    name: 'memory_get',
    description: 'Read a single durable memory value by (namespace, key). Returns {value:null} when absent.',
    input_schema: {
      type: 'object',
      properties: { namespace: { type: 'string' }, key: { type: 'string' } },
      required: ['namespace', 'key'],
    },
  };
  const list: Tool = {
    name: 'memory_list',
    description: 'List recent memory entries in a namespace, newest first. Use to check history (e.g. "what did I already post?").',
    input_schema: {
      type: 'object',
      properties: { namespace: { type: 'string' }, limit: { type: 'number', description: 'Max entries (default 50).' } },
      required: ['namespace'],
    },
  };
  const del: Tool = {
    name: 'memory_delete',
    description: 'Delete a single memory entry by (namespace, key).',
    input_schema: {
      type: 'object',
      properties: { namespace: { type: 'string' }, key: { type: 'string' } },
      required: ['namespace', 'key'],
    },
  };

  const validNs = (input: Record<string, unknown>): string | null => {
    const ns = String(input.namespace ?? '');
    return NS_KEY_RE.test(ns) ? ns : null;
  };

  return [
    { definition: set, handle: async (input): Promise<ToolResult> => {
      const ns = validNs(input);
      const key = String(input.key ?? '');
      if (!ns || !NS_KEY_RE.test(key)) return { success: false, error: 'memory_set: namespace/key must match [a-zA-Z0-9_.:-]{1,128}' };
      try { store.set(agentId, ns, key, input.value, runId); }
      catch (err) { return { success: false, error: (err as Error).message }; }
      return { success: true, output: `Stored memory ${ns}/${key}.` };
    } },
    { definition: get, handle: async (input): Promise<ToolResult> => {
      const ns = validNs(input); const key = String(input.key ?? '');
      if (!ns) return { success: false, error: 'memory_get: invalid namespace' };
      return { success: true, output: JSON.stringify({ value: store.get(agentId, ns, key) }) };
    } },
    { definition: list, handle: async (input): Promise<ToolResult> => {
      const ns = validNs(input);
      if (!ns) return { success: false, error: 'memory_list: invalid namespace' };
      const limit = typeof input.limit === 'number' ? input.limit : 50;
      return { success: true, output: JSON.stringify({ entries: store.list(agentId, ns, { limit }) }) };
    } },
    { definition: del, handle: async (input): Promise<ToolResult> => {
      const ns = validNs(input); const key = String(input.key ?? '');
      if (!ns) return { success: false, error: 'memory_delete: invalid namespace' };
      store.delete(agentId, ns, key);
      return { success: true, output: `Deleted memory ${ns}/${key}.` };
    } },
  ];
}

/**
 * Lazy Proxy exposing `{{memory.<namespace>.<key>}}` to the templating engine.
 * `has` returns true at every level so templating's `lookup()` treats any path
 * as "found"; an absent key yields undefined → '' in interpolation (matching
 * how null values already render) and avoids a spurious UnresolvedReferenceError
 * for a not-yet-written key. `ownKeys` returns [] so the proxy is invisible to
 * JSON.stringify and filtrex's ctx flattening — though memory is never written
 * into persisted ctx (it is merged at resolve time, like secrets).
 */
export function buildMemoryReadProxy(store: AgentMemoryStore, agentId: string): Record<string, unknown> {
  const nsProxy = (namespace: string): Record<string, unknown> => new Proxy({}, {
    get: (_t, key): unknown => (typeof key === 'string' ? store.get(agentId, namespace, key) : undefined),
    has: () => true,
    ownKeys: () => [],
    getOwnPropertyDescriptor: () => undefined,
  });
  return new Proxy({}, {
    get: (_t, ns): unknown => (typeof ns === 'string' ? nsProxy(ns) : undefined),
    has: () => true,
    ownKeys: () => [],
    getOwnPropertyDescriptor: () => undefined,
  });
}

/**
 * The memory read proxy for templating, or {} when the run has no agent/memory.
 * Deterministic executors merge this as `memory:` into their LOCAL template
 * context alongside `secret:` (memory is never written onto persisted ctx).
 */
export function memoryTemplateValue(exec: ExecutionContext): Record<string, unknown> {
  return exec.memory && exec.agentId ? buildMemoryReadProxy(exec.memory, exec.agentId) : {};
}

/** Instruction section listing memory namespaces + counts (NOT values). '' when empty. */
export function describeAvailableMemory(store: AgentMemoryStore, agentId: string): string {
  const summary = store.namespaceSummary(agentId);
  if (summary.length === 0) return '';
  const lines = summary.map(s => `- ${s.namespace} (${s.count})`).join('\n');
  return (
    '\n\nCross-run memory (durable facts from past runs of this agent — read with memory_get / memory_list, ' +
    'write with memory_set; also available in templates as {{memory.namespace.key}}):\n' + lines
  );
}
