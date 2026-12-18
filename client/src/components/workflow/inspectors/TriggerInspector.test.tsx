// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { TriggerInspector } from './TriggerInspector';
import type { WorkflowNode, WorkflowDefinition } from '@runhq/server-protocol';

afterEach(cleanup);

const node = (data: any): Extract<WorkflowNode, { type: 'trigger' }> => ({
  id: 't', type: 'trigger', position: { x: 0, y: 0 }, data,
});

// Single-node `def` — the trigger is the only node in the graph for these
// unit tests, which is enough for the inspector's available-variables
// computation (it filters out the focused node anyway).
const defOf = (n: WorkflowNode): WorkflowDefinition => ({ nodes: [n], edges: [] });

describe('TriggerInspector cron preview', () => {
  it('shows Next fires for a valid cron expression', () => {
    const n = node({ kind: 'cron', schedule: '0 9 * * *' });
    const { getByText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} />,
    );
    expect(getByText(/Next fires:/)).toBeTruthy();
  });

  it('shows error for an invalid cron expression', () => {
    const n = node({ kind: 'cron', schedule: 'not a cron' });
    const { getByText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} />,
    );
    expect(getByText(/Invalid cron/)).toBeTruthy();
  });

  it('shows empty error when schedule is blank', () => {
    const n = node({ kind: 'cron', schedule: '' });
    const { container } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} />,
    );
    expect(container.textContent).toMatch(/Invalid cron|empty/);
  });

  it('does not crash for job-started trigger (no cron preview)', () => {
    const n = node({ kind: 'job-started' });
    const { queryByText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} />,
    );
    expect(queryByText(/Next fires:/)).toBeNull();
  });
});

describe('TriggerInspector Run button', () => {
  it('is absent when no onRun handler is provided', () => {
    const n = node({ kind: 'job-started' });
    const { queryByLabelText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} />,
    );
    expect(queryByLabelText('Run trigger')).toBeNull();
  });

  it('fires onRun with this trigger node id when clicked', () => {
    const onRun = vi.fn();
    const n = node({ kind: 'job-started' });
    const { getByLabelText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} onRun={onRun} />,
    );
    fireEvent.click(getByLabelText('Run trigger'));
    expect(onRun).toHaveBeenCalledWith('t');
  });

  it('is hidden in readOnly mode', () => {
    const onRun = vi.fn();
    const n = node({ kind: 'job-started' });
    const { queryByLabelText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} onRun={onRun} readOnly />,
    );
    expect(queryByLabelText('Run trigger')).toBeNull();
  });

  it('is disabled and shows Running… while a run is in flight', () => {
    const onRun = vi.fn();
    const n = node({ kind: 'job-started' });
    const { getByLabelText, getByText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} onRun={onRun} running />,
    );
    const btn = getByLabelText('Run trigger') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(getByText('Running…')).toBeTruthy();
    fireEvent.click(btn);
    expect(onRun).not.toHaveBeenCalled();
  });

  it('is disabled with an explanatory tooltip when runDisabled (e.g. invalid graph)', () => {
    const onRun = vi.fn();
    const n = node({ kind: 'job-started' });
    const { getByLabelText } = render(
      <TriggerInspector
        node={n} def={defOf(n)} onChange={vi.fn()} onRun={onRun}
        runDisabled runDisabledReason="Can't run: invalid graph"
      />,
    );
    const btn = getByLabelText('Run trigger') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('title')).toBe("Can't run: invalid graph");
    fireEvent.click(btn);
    expect(onRun).not.toHaveBeenCalled();
  });
});

describe('TriggerInspector webhook secret generation', () => {
  it('switching to webhook kind generates a 64-hex random secret (not the placeholder)', () => {
    const onChange = vi.fn();
    const n = node({ kind: 'job-started' });
    const { container } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={onChange} agentId="ag_1" />,
    );
    const select = container.querySelector('select')!;
    fireEvent.change(select, { target: { value: 'webhook' } });
    const passedNode = onChange.mock.calls[0][0];
    expect(passedNode.data.kind).toBe('webhook');
    // Must be 64 lowercase hex chars (32 random bytes).
    expect(passedNode.data.secretToken).toMatch(/^[0-9a-f]{64}$/);
    // Must NOT be the old predictable placeholder.
    expect(passedNode.data.secretToken).not.toBe('a'.repeat(32));
    // Each call must produce a different token (entropy check — fails with probability 2^-256).
    fireEvent.change(select, { target: { value: 'job-started' } });
    fireEvent.change(select, { target: { value: 'webhook' } });
    const secondToken = onChange.mock.calls[2][0].data.secretToken;
    expect(secondToken).not.toBe(passedNode.data.secretToken);
  });
});

describe('TriggerInspector webhook URL + rotate', () => {
  it('shows webhook URL when agentId provided', () => {
    const n = node({ kind: 'webhook', secretToken: 'a'.repeat(32) });
    const { container } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} agentId="ag_1" />,
    );
    expect(container.querySelector('input[readOnly]')!.getAttribute('value')).toMatch(/\/api\/workflows\/ag_1\/webhook\//);
  });

  it('does not show webhook URL when agentId missing', () => {
    const n = node({ kind: 'webhook', secretToken: 'a'.repeat(32) });
    const { queryByText } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} />,
    );
    expect(queryByText('Webhook URL')).toBeNull();
  });

  it('shows Rotate token button only when agentId provided and not readOnly', () => {
    const n = node({ kind: 'webhook', secretToken: 'a'.repeat(32) });
    const { queryByText, rerender } = render(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} agentId="ag_1" />,
    );
    expect(queryByText('Rotate token')).toBeTruthy();
    rerender(
      <TriggerInspector node={n} def={defOf(n)} onChange={vi.fn()} agentId="ag_1" readOnly />,
    );
    expect(queryByText('Rotate token')).toBeNull();
  });
});
