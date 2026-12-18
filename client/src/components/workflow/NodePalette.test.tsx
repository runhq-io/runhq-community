// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { NodePalette } from './NodePalette';

afterEach(cleanup);

describe('NodePalette', () => {
  it('renders all groups + items by default', () => {
    const onAdd = vi.fn();
    const { getByText } = render(<NodePalette onAddNode={onAdd} />);
    expect(getByText('Triggers')).toBeTruthy();
    expect(getByText('Tools')).toBeTruthy();
    expect(getByText('Logic')).toBeTruthy();
    // Single Trigger entry — kind is chosen in the inspector after dropping it.
    expect(getByText('Trigger')).toBeTruthy();
  });

  it('does not list Agent in the palette', () => {
    const { queryByText } = render(<NodePalette onAddNode={vi.fn()} />);
    expect(queryByText('Agent')).toBeNull();
  });

  it('does not list Router in the palette', () => {
    const { queryByText } = render(<NodePalette onAddNode={vi.fn()} />);
    expect(queryByText('Router')).toBeNull();
  });

  it('does not render the legacy per-kind trigger entries', () => {
    const { queryByText } = render(<NodePalette onAddNode={vi.fn()} />);
    expect(queryByText('Job started')).toBeNull();
    expect(queryByText('Cron')).toBeNull();
    expect(queryByText('Webhook')).toBeNull();
  });

  it('returns null when readOnly', () => {
    const { container } = render(<NodePalette onAddNode={vi.fn()} readOnly />);
    expect(container.firstChild).toBeNull();
  });

  it('Trigger click yields a job-started trigger; kind switches via inspector', () => {
    const onAdd = vi.fn();
    const { getByRole } = render(<NodePalette onAddNode={onAdd} />);
    fireEvent.click(getByRole('button', { name: 'Trigger' }));
    expect(onAdd).toHaveBeenCalledTimes(1);
    const node = onAdd.mock.calls[0][0];
    expect(node.type).toBe('trigger');
    expect(node.data).toEqual({ kind: 'job-started' });
    expect(node.id).toMatch(/^trigger_/);
    expect(node.position).toEqual({ x: 200, y: 200 });
  });

  it('generates unique ids across clicks', () => {
    const onAdd = vi.fn();
    const { getByRole } = render(<NodePalette onAddNode={onAdd} />);
    fireEvent.click(getByRole('button', { name: 'End' }));
    fireEvent.click(getByRole('button', { name: 'End' }));
    const ids = onAdd.mock.calls.map(c => c[0].id);
    expect(new Set(ids).size).toBe(2);
  });
});
