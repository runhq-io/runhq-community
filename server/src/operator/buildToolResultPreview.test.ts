import { describe, it, expect } from 'vitest';
import type { ToolResult } from '@runhq/server-protocol';
import { buildToolResultPreview } from './OperatorService.js';

/**
 * The tool-activity line's result blob is what turns the operator's silent,
 * model-facing tool dispatch into something a user can read. These cases pin
 * the three outcomes that matter for "stop hiding the details":
 *   - a plain success surfaces ✓ + a payload preview,
 *   - a tool error surfaces ✗ + the error,
 *   - an applied-but-validation-failed patch surfaces ✗ + WHY (so the user
 *     sees the rejection instead of the model silently retrying).
 */
describe('buildToolResultPreview', () => {
  it('marks a successful tool result success:true and previews its payload', () => {
    const result: ToolResult = { ok: true, result: { status: 'applied', newVersion: 4 } };
    const preview = buildToolResultPreview(result);
    expect(preview?.success).toBe(true);
    expect(preview?.summary).toContain('applied');
    expect(preview?.output).toContain('newVersion');
  });

  it('marks a tool error success:false and surfaces the error text', () => {
    const result: ToolResult = { ok: false, error: 'stale_version: expected 3 got 2' };
    const preview = buildToolResultPreview(result);
    expect(preview?.success).toBe(false);
    expect(preview?.error).toContain('stale_version');
  });

  it('marks an applied patch that failed validation success:false and shows why', () => {
    const result: ToolResult = { ok: true, result: { status: 'applied', newVersion: 5 } };
    const preview = buildToolResultPreview(result, [
      'node term_a: missing required field command',
      'edge e2: dangling target',
    ]);
    expect(preview?.success).toBe(false);
    expect(preview?.summary).toContain('2 error');
    expect(preview?.output).toContain('dangling target');
  });

  it('bounds a very large payload preview', () => {
    const big = 'x'.repeat(10_000);
    const result: ToolResult = { ok: true, result: { blob: big } };
    const preview = buildToolResultPreview(result);
    expect(preview?.success).toBe(true);
    expect((preview?.output?.length ?? 0)).toBeLessThan(5_000);
    expect(preview?.output).toContain('more chars');
  });
});
