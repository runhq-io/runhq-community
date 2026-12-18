import { describe, it, expect } from 'vitest';
import { getTemplate } from './templates.js';

describe('base coder templates — per-task worktree', () => {
  it('claude-code has NO worktree node and includes the worktree-aware finish-up', () => {
    const t = getTemplate('claude-code');
    expect(t.graph.nodes.some((n) => n.type === 'worktree')).toBe(false);
    const terminal = t.graph.nodes.find((n) => n.type === 'terminal') as any;
    expect(terminal.data.command).toContain('runhq ready-for-review');
    expect(terminal.data.command).toContain('git branch --show-current');
  });

  it('codex has NO worktree node and includes the worktree-aware finish-up', () => {
    const t = getTemplate('codex');
    expect(t.graph.nodes.some((n) => n.type === 'worktree')).toBe(false);
    const terminal = t.graph.nodes.find((n) => n.type === 'terminal') as any;
    expect(terminal.data.command).toContain('runhq ready-for-review');
    expect(terminal.data.command).toContain('git branch --show-current');
  });

  // Drive-by: these two asserted the widget templates still carried a Worktree
  // node. They have been red since 02f56b79 dropped it (a widget ticket is ALWAYS
  // isolated, provisioned server-side by WidgetCoderLauncher, so the isolation is
  // not a node the user can toggle off). templates.test.ts already asserts the
  // absence; these now agree instead of contradicting it.
  it('claude-code-widget has NO worktree node (WidgetCoderLauncher provisions it)', () => {
    const t = getTemplate('claude-code-widget');
    expect(t.graph.nodes.some((n) => n.type === 'worktree')).toBe(false);
  });

  it('codex-widget has NO worktree node (WidgetCoderLauncher provisions it)', () => {
    const t = getTemplate('codex-widget');
    expect(t.graph.nodes.some((n) => n.type === 'worktree')).toBe(false);
  });
});
