import { compileExpression } from 'filtrex';

/**
 * Thrown by compileCondition when the expression is not a valid filtrex
 * expression. The expression itself is included so callers (validate-time
 * errors, surfacing in the editor) can show the user what failed.
 */
export class ConditionParseError extends Error {
  constructor(public readonly expression: string, public readonly underlying: unknown) {
    super(`invalid edge condition: ${expression}`);
    this.name = 'ConditionParseError';
  }
}

export type CompiledCondition = (ctx: Record<string, unknown>) => boolean;

/**
 * Compile a condition expression. Throws ConditionParseError if the
 * expression is not parseable. Callers should call this at workflow-save
 * time to surface errors to the author, and may cache the compiled result
 * for hot-path evaluation.
 */
export function compileCondition(expr: string): CompiledCondition {
  let compiled: (data: object) => unknown;
  try {
    compiled = compileExpression(expr);
  } catch (err) {
    throw new ConditionParseError(expr, err);
  }
  return (ctx: Record<string, unknown>) => {
    let raw: unknown;
    try {
      raw = compiled(ctx);
    } catch {
      // Runtime errors (thrown synchronously) → false. Caller logs.
      return false;
    }
    // Filtrex v3 returns Error objects rather than throwing for runtime
    // problems such as UnknownPropertyError (missing identifier). An Error
    // object is truthy, so we must test for it explicitly before coercing.
    if (raw instanceof Error) {
      return false;
    }
    return Boolean(raw);
  };
}

/**
 * Convenience wrapper: compile-and-evaluate in one call. For hot paths,
 * cache `compileCondition` results instead.
 */
export function evaluateCondition(expr: string, ctx: Record<string, unknown>): boolean {
  return compileCondition(expr)(ctx);
}

/**
 * Flatten an engine run-context into a filtrex-safe form.
 *
 * Filtrex v3 identifiers are alphanumeric + underscore only — the `$` prefix
 * the engine uses for built-in ctx keys (`$trigger`, `$visits`, `$job`) is
 * not a valid identifier character. This helper produces a flat Record
 * suitable for passing to compiled conditions.
 *
 * Mapping rules:
 *   • Top-level keys with a `$` prefix have the `$` stripped and the `.`
 *     separator replaced with `_` so nested references become valid
 *     identifiers (e.g. `$trigger` → `trigger`; `$job` → `job`).
 *   • Object values for `$`-prefixed keys are shallow-flattened one level
 *     deep, producing `trigger_priority`, `job_taskId`, etc. so condition
 *     authors can reference `trigger_priority == "high"` without knowing
 *     the nesting structure.
 *   • Non-`$`-prefixed keys (node output keys, which are plain node IDs)
 *     are passed through unchanged — node IDs are alphanumeric and valid
 *     identifiers already.
 *
 * The original ctx is never mutated; a new flat Record is returned.
 */
export function flattenCtxForConditions(ctx: Record<string, unknown>): Record<string, unknown> {
  const flat: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx)) {
    if (key.startsWith('$')) {
      const base = key.slice(1); // strip '$'
      // Pass the object itself under the base name so `trigger` resolves.
      flat[base] = value;
      // Also shallow-flatten one level so `trigger_priority` resolves.
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        for (const [subKey, subVal] of Object.entries(value as Record<string, unknown>)) {
          flat[`${base}_${subKey}`] = subVal;
        }
      }
    } else {
      flat[key] = value;
    }
  }
  return flat;
}
