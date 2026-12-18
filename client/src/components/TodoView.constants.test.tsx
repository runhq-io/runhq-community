// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { todoStatusMeta, buildTodoStatusOptions } from './TodoView.constants';
import { makeDeployedStatus } from '@runhq/server-protocol';

const envs = [
  { id: 'stg', name: 'staging' },
  { id: 'prod', name: 'production' },
];

describe('todoStatusMeta', () => {
  it('resolves env-qualified deployed statuses to "Deployed → <name>"', () => {
    const meta = todoStatusMeta(makeDeployedStatus('prod'), envs);
    expect(meta.label).toBe('Deployed → production');
    expect(meta.color).toBe('text-cyan-400');
  });

  it('labels reviewed and merged', () => {
    expect(todoStatusMeta('reviewed', envs).label).toBe('Reviewed');
    expect(todoStatusMeta('merged', envs).label).toBe('Merged');
  });

  it('labels legacy bare deployed as "Deployed"', () => {
    expect(todoStatusMeta('deployed', envs).label).toBe('Deployed');
  });

  it('falls back to pending style for an unknown status without crashing', () => {
    const meta = todoStatusMeta('totally_unknown', envs);
    expect(meta.color).toBe('text-slate-400');
  });
});

describe('buildTodoStatusOptions', () => {
  it('orders base phases, then per-env deployed rows, then cancelled (no needs_review)', () => {
    const values = buildTodoStatusOptions(envs).map((o) => o.value);
    expect(values).toEqual([
      'pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged',
      'deployed:stg', 'deployed:prod', 'cancelled',
    ]);
    expect(values).not.toContain('needs_review');
  });

  it('omits deployed rows when no environments are configured', () => {
    const values = buildTodoStatusOptions([]).map((o) => o.value);
    expect(values).toEqual(['pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged', 'cancelled']);
  });
});
