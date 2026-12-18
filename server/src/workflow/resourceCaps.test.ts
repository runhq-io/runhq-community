import { describe, it, expect } from 'vitest';
import { CAPS, assertWithinCaps } from './resourceCaps.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

describe('CAPS', () => {
  it('exposes V1 limits', () => {
    expect(CAPS.MAX_NODES).toBe(30);
    expect(CAPS.MAX_ACTIVE_RUNS_PER_SERVER).toBe(100);
    expect(CAPS.MAX_TOKENS_PER_RUN).toBe(100_000);
    expect(CAPS.MAX_CRON_SCHEDULES_PER_AGENT).toBe(10);
    expect(CAPS.RUN_WALL_TIME_MS).toBe(15 * 60_000);
    expect(CAPS.MAX_PERSISTED_OUTPUT_BYTES).toBe(64 * 1024);
    expect(CAPS.MAX_WEBHOOK_BODY_BYTES).toBe(1024 * 1024);
    expect(CAPS.WEBHOOK_RATE_LIMIT_PER_MIN).toBe(60);
    expect(CAPS.PARALLEL_JOBS_PER_SERVER).toBe(4);
  });

  it('exposes modify-workflow caps', () => {
    expect(CAPS.MAX_OPS_PER_MODIFY_CALL).toBeGreaterThan(0);
    expect(CAPS.MAX_MODIFY_CALLS_PER_RUN).toBeGreaterThan(0);
    expect(CAPS.MAX_AGENT_ADDED_NODES_PER_RUN).toBeGreaterThan(0);
    expect(CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN).toBeGreaterThan(0);
  });
});

describe('assertWithinCaps', () => {
  function makeDef(nodeCount: number): WorkflowDefinition {
    return {
      nodes: Array.from({ length: nodeCount }, (_, i) => ({
        id: `n${i}`,
        type: 'terminal' as const,
        position: { x: 0, y: 0 },
        data: { command: 'echo ok' },
      })),
      edges: [],
    };
  }

  it('rejects definitions over MAX_NODES', () => {
    expect(() => assertWithinCaps(makeDef(31))).toThrow(/MAX_NODES/);
  });

  it('passes for definitions at the limit', () => {
    expect(() => assertWithinCaps(makeDef(30))).not.toThrow();
  });

  it('passes for empty definitions', () => {
    expect(() => assertWithinCaps({ nodes: [], edges: [] })).not.toThrow();
  });
});
