import { and, desc, eq, sql } from 'drizzle-orm';
import type { DrizzleDb } from '../db/index.js';
import { agentMemory } from '../db/schema.js';
import { CAPS } from './resourceCaps.js';

export interface MemoryEntry {
  namespace: string;
  key: string;
  value: unknown;
  writtenByRunId: string | null;
  updatedAt: number;
}

/**
 * Cross-run, agent-scoped memory. Stores ONLY graph-invariant domain facts
 * (what the agent did, user preferences, known fixes) — never node/graph/
 * execution state, which lives in per-run ctx. Keyed by agentId so memory
 * survives the new-job-per-cron-fire lifecycle.
 */
export class AgentMemoryStore {
  constructor(private db: DrizzleDb) {}

  get(agentId: string, namespace: string, key: string): unknown {
    const row = this.db.select().from(agentMemory)
      .where(and(eq(agentMemory.agentId, agentId), eq(agentMemory.namespace, namespace), eq(agentMemory.key, key)))
      .get();
    if (!row) return null;
    return safeParse(row.value);
  }

  list(agentId: string, namespace: string, opts: { limit?: number } = {}): MemoryEntry[] {
    const rows = this.db.select().from(agentMemory)
      .where(and(eq(agentMemory.agentId, agentId), eq(agentMemory.namespace, namespace)))
      .orderBy(desc(agentMemory.updatedAt), desc(agentMemory.key))
      .limit(opts.limit ?? 100)
      .all();
    return rows.map(r => ({
      namespace: r.namespace, key: r.key, value: safeParse(r.value),
      writtenByRunId: r.writtenByRunId, updatedAt: r.updatedAt,
    }));
  }

  set(agentId: string, namespace: string, key: string, value: unknown, runId: string | null): void {
    const json = JSON.stringify(value ?? null);
    if (Buffer.byteLength(json, 'utf8') > CAPS.MAX_MEMORY_VALUE_BYTES) {
      throw new Error(`memory value exceeds ${CAPS.MAX_MEMORY_VALUE_BYTES} bytes`);
    }
    const now = Date.now();
    const exists = this.db.select({ k: agentMemory.key }).from(agentMemory)
      .where(and(eq(agentMemory.agentId, agentId), eq(agentMemory.namespace, namespace), eq(agentMemory.key, key)))
      .get();

    if (!exists) {
      // Namespace cap only applies when introducing a NEW namespace.
      const nsExists = this.db.select({ ns: agentMemory.namespace }).from(agentMemory)
        .where(and(eq(agentMemory.agentId, agentId), eq(agentMemory.namespace, namespace))).get();
      if (!nsExists) {
        const nsCount = (this.db.select({ ns: agentMemory.namespace }).from(agentMemory)
          .where(eq(agentMemory.agentId, agentId)).groupBy(agentMemory.namespace).all()).length;
        if (nsCount >= CAPS.MAX_MEMORY_NAMESPACES_PER_AGENT) {
          throw new Error(`memory namespace cap reached (${CAPS.MAX_MEMORY_NAMESPACES_PER_AGENT}) for agent ${agentId}`);
        }
      }
    }

    this.db.insert(agentMemory)
      .values({ agentId, namespace, key, value: json, writtenByRunId: runId, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [agentMemory.agentId, agentMemory.namespace, agentMemory.key],
        set: { value: json, writtenByRunId: runId, updatedAt: now },
      })
      .run();

    this.evictIfNeeded(agentId, namespace);
  }

  delete(agentId: string, namespace: string, key: string): void {
    this.db.delete(agentMemory)
      .where(and(eq(agentMemory.agentId, agentId), eq(agentMemory.namespace, namespace), eq(agentMemory.key, key)))
      .run();
  }

  namespaceSummary(agentId: string): Array<{ namespace: string; count: number }> {
    return this.db.select({ namespace: agentMemory.namespace, count: sql<number>`count(*)` })
      .from(agentMemory)
      .where(eq(agentMemory.agentId, agentId))
      .groupBy(agentMemory.namespace)
      .all()
      .map(r => ({ namespace: r.namespace, count: Number(r.count) }));
  }

  private evictIfNeeded(agentId: string, namespace: string): void {
    const count = (this.db.select({ k: agentMemory.key }).from(agentMemory)
      .where(and(eq(agentMemory.agentId, agentId), eq(agentMemory.namespace, namespace))).all()).length;
    const over = count - CAPS.MAX_MEMORY_KEYS_PER_NAMESPACE;
    if (over <= 0) return;
    const victims = this.db.select({ key: agentMemory.key }).from(agentMemory)
      .where(and(eq(agentMemory.agentId, agentId), eq(agentMemory.namespace, namespace)))
      .orderBy(agentMemory.updatedAt, agentMemory.key) // oldest first
      .limit(over).all();
    for (const v of victims) this.delete(agentId, namespace, v.key);
  }
}

function safeParse(json: string): unknown {
  try { return JSON.parse(json); } catch { return json; }
}
