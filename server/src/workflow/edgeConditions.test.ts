import { describe, it, expect } from 'vitest';
import { compileCondition, evaluateCondition, ConditionParseError, flattenCtxForConditions } from './edgeConditions.js';

describe('edgeConditions', () => {
  describe('compileCondition', () => {
    it('compiles a valid expression', () => {
      expect(() => compileCondition('priority == "high"')).not.toThrow();
    });
    it('throws ConditionParseError on a malformed expression', () => {
      expect(() => compileCondition('priority ==')).toThrow(ConditionParseError);
    });
  });

  describe('evaluateCondition', () => {
    it('compares strings with ==', () => {
      expect(evaluateCondition('priority == "high"', { priority: 'high' })).toBe(true);
      expect(evaluateCondition('priority == "high"', { priority: 'low' })).toBe(false);
    });

    it('compares numbers with > and <', () => {
      expect(evaluateCondition('count > 5', { count: 10 })).toBe(true);
      expect(evaluateCondition('count > 5', { count: 3 })).toBe(false);
      expect(evaluateCondition('count <= 5', { count: 5 })).toBe(true);
    });

    it('supports && / || / !', () => {
      expect(evaluateCondition('a == 1 and b == 2', { a: 1, b: 2 })).toBe(true);
      expect(evaluateCondition('a == 1 or b == 2', { a: 0, b: 2 })).toBe(true);
      expect(evaluateCondition('not (a == 1)', { a: 2 })).toBe(true);
    });

    it('supports nested keys via dotted ctx keys flattened by caller', () => {
      // Caller is responsible for flattening $trigger.priority → trigger_priority
      // or providing the nested object as a flat key. We test the flat form.
      expect(evaluateCondition('trigger_priority == "high"', { trigger_priority: 'high' })).toBe(true);
    });

    it('returns false when an identifier is missing (filtrex default)', () => {
      expect(evaluateCondition('missing == "x"', {})).toBe(false);
    });

    it('returns false when types mismatch in ==', () => {
      expect(evaluateCondition('count == "5"', { count: 5 })).toBe(false);
    });
  });

  describe('flattenCtxForConditions', () => {
    it('strips $ prefix from top-level keys', () => {
      const ctx = { $trigger: { x: 1 }, $job: { y: 2 } };
      const flat = flattenCtxForConditions(ctx);
      expect(flat).toHaveProperty('trigger');
      expect(flat).toHaveProperty('job');
      expect(flat).not.toHaveProperty('$trigger');
      expect(flat).not.toHaveProperty('$job');
    });

    it('flattens nested objects one level deep with underscore separator', () => {
      const ctx = { $trigger: { priority: 'high', id: 123 } };
      const flat = flattenCtxForConditions(ctx);
      expect(flat).toHaveProperty('trigger_priority', 'high');
      expect(flat).toHaveProperty('trigger_id', 123);
    });

    it('preserves non-$-prefixed keys unchanged', () => {
      const ctx = { previousOutput: 'result', nodeId: 'node123', count: 5 };
      const flat = flattenCtxForConditions(ctx);
      expect(flat).toHaveProperty('previousOutput', 'result');
      expect(flat).toHaveProperty('nodeId', 'node123');
      expect(flat).toHaveProperty('count', 5);
    });

    it('includes both parent object form AND flattened scalar form', () => {
      const ctx = { $trigger: { priority: 'high' } };
      const flat = flattenCtxForConditions(ctx);
      // Parent object should be present
      expect(flat).toHaveProperty('trigger');
      expect(typeof flat.trigger).toBe('object');
      // Flattened scalar form should also be present
      expect(flat).toHaveProperty('trigger_priority', 'high');
    });

    it('preserves arrays in nested objects by value (not by flattening indices)', () => {
      const ctx = { $payload: { items: [1, 2, 3] } };
      const flat = flattenCtxForConditions(ctx);
      expect(flat).toHaveProperty('payload');
      expect(typeof flat.payload).toBe('object');
      // The array is stored under the flattened key payload_items
      expect(flat).toHaveProperty('payload_items');
      expect(Array.isArray(flat.payload_items)).toBe(true);
      expect(flat.payload_items).toEqual([1, 2, 3]);
      // Array indices are not flattened into separate keys (payload_0, etc.)
      expect(flat).not.toHaveProperty('payload_0');
      expect(flat).not.toHaveProperty('payload_1');
    });

    it('skips null values (does not attempt to flatten them)', () => {
      const ctx = { $result: null };
      const flat = flattenCtxForConditions(ctx);
      expect(flat).toHaveProperty('result', null);
      // Should not crash or try to iterate null
      expect(Object.keys(flat)).toContain('result');
    });

    it('handles mixed context with both $ and non-$ keys', () => {
      const ctx = {
        $trigger: { source: 'webhook', priority: 'urgent' },
        nodeOutput: 'ready',
        $visits: { count: 2 },
      };
      const flat = flattenCtxForConditions(ctx);
      // $ keys stripped and flattened
      expect(flat).toHaveProperty('trigger');
      expect(flat).toHaveProperty('trigger_source', 'webhook');
      expect(flat).toHaveProperty('trigger_priority', 'urgent');
      expect(flat).toHaveProperty('visits');
      expect(flat).toHaveProperty('visits_count', 2);
      // Non-$ keys preserved
      expect(flat).toHaveProperty('nodeOutput', 'ready');
    });

    it('does not mutate the original context', () => {
      const ctx = { $trigger: { priority: 'high' } };
      const flat = flattenCtxForConditions(ctx);
      expect(ctx).toHaveProperty('$trigger');
      expect(ctx).not.toHaveProperty('trigger');
      expect(flat).toHaveProperty('trigger');
      expect(flat).not.toHaveProperty('$trigger');
    });

    it('handles empty objects gracefully', () => {
      const ctx = { $empty: {} };
      const flat = flattenCtxForConditions(ctx);
      expect(flat).toHaveProperty('empty');
      expect(typeof flat.empty).toBe('object');
    });

    it('handles deeply nested objects (only flattens one level)', () => {
      const ctx = { $trigger: { nested: { deep: 'value' } } };
      const flat = flattenCtxForConditions(ctx);
      expect(flat).toHaveProperty('trigger_nested');
      // Deep nesting is not further flattened; nested is the object
      expect(typeof flat.trigger_nested).toBe('object');
      expect((flat.trigger_nested as Record<string, unknown>).deep).toBe('value');
    });
  });
});
