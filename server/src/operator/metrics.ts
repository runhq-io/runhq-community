import type { OperatorMetricsSink } from './OperatorService.js';

/**
 * In-memory metrics sink for the Operator path. Exposes the four metrics
 * declared in the M5 plan (`operator_turn_total`, `operator_turn_duration_ms`,
 * `operator_anthropic_cache_read_tokens_total`, `operator_tool_call_total`)
 * as in-process counters and histograms.
 *
 * The shape is process-local: a `/metrics` HTTP endpoint can serialize
 * `getSnapshot()` into Prometheus exposition format when M10 hardening
 * lands a registry. Until then, callers can read the snapshot directly
 * for debugging or smoke tests.
 *
 * Thread-safety: the server uses a single Node event loop, so increments
 * and reads are atomic without locks.
 */

interface CounterMap {
  /** Map of label-string → count. Label-string is JSON-encoded for stability. */
  values: Map<string, number>;
}

interface HistogramMap {
  /** Per label-string: array of observed values. */
  observations: Map<string, number[]>;
}

function labelKey(labels: Record<string, string>): string {
  // Stable serialization: keys sorted alphabetically.
  const sorted = Object.keys(labels).sort();
  const obj: Record<string, string> = {};
  for (const k of sorted) obj[k] = labels[k];
  return JSON.stringify(obj);
}

export interface OperatorMetricsSnapshot {
  turnTotal: Record<string, number>;
  turnDurationMs: Record<string, { count: number; sum: number; values: number[] }>;
  cacheReadTokensTotal: number;
  toolCallTotal: Record<string, number>;
}

/**
 * In-process metrics implementation. Use {@link createOperatorMetrics} to
 * obtain a fresh instance; one per process is the canonical wiring.
 */
export class OperatorMetrics implements OperatorMetricsSink {
  private readonly turnTotal: CounterMap = { values: new Map() };
  private readonly turnDuration: HistogramMap = { observations: new Map() };
  private cacheReadTokens = 0;
  private readonly toolCallTotal: CounterMap = { values: new Map() };

  incTurnTotal(status: 'completed' | 'failed'): void {
    incCounter(this.turnTotal, { status });
  }

  observeTurnDuration(status: 'completed' | 'failed', durationMs: number): void {
    observe(this.turnDuration, { status }, durationMs);
  }

  addCacheReadTokens(n: number): void {
    if (n > 0) this.cacheReadTokens += n;
  }

  incToolCall(toolName: string, status: 'ok' | 'err'): void {
    incCounter(this.toolCallTotal, { tool: toolName, status });
  }

  /**
   * Returns a structured snapshot of every metric. The values map is keyed
   * by the JSON-encoded label string used internally (stable for a given
   * label set). Callers building a Prometheus exposition can decode the
   * key back into labels.
   */
  getSnapshot(): OperatorMetricsSnapshot {
    return {
      turnTotal: Object.fromEntries(this.turnTotal.values.entries()),
      turnDurationMs: Object.fromEntries(
        Array.from(this.turnDuration.observations.entries()).map(([k, vs]) => [
          k,
          {
            count: vs.length,
            sum: vs.reduce((a, b) => a + b, 0),
            values: vs.slice(),
          },
        ]),
      ),
      cacheReadTokensTotal: this.cacheReadTokens,
      toolCallTotal: Object.fromEntries(this.toolCallTotal.values.entries()),
    };
  }

  /** Test-only helper — reset every counter/histogram. */
  reset(): void {
    this.turnTotal.values.clear();
    this.turnDuration.observations.clear();
    this.cacheReadTokens = 0;
    this.toolCallTotal.values.clear();
  }
}

function incCounter(counter: CounterMap, labels: Record<string, string>): void {
  const k = labelKey(labels);
  counter.values.set(k, (counter.values.get(k) ?? 0) + 1);
}

function observe(hist: HistogramMap, labels: Record<string, string>, value: number): void {
  const k = labelKey(labels);
  const arr = hist.observations.get(k) ?? [];
  arr.push(value);
  hist.observations.set(k, arr);
}

export function createOperatorMetrics(): OperatorMetrics {
  return new OperatorMetrics();
}
