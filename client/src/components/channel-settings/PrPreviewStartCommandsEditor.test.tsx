// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import type { PrPreviewStartCommand } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key }),
}));

import { PrPreviewStartCommandsEditor } from './PrPreviewStartCommandsEditor';

afterEach(() => cleanup());

describe('PrPreviewStartCommandsEditor', () => {
  it('appends a new blank command on Add', () => {
    const onChange = vi.fn();
    render(<PrPreviewStartCommandsEditor value={[]} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('add-pr-start-command'));
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as PrPreviewStartCommand[];
    expect(next).toHaveLength(1);
    expect(next[0].command).toBe('');
    expect(typeof next[0].id).toBe('string');
  });

  it('edits a command entry by index', () => {
    const value: PrPreviewStartCommand[] = [{ id: 'c1', command: 'old' }];
    const onChange = vi.fn();
    render(<PrPreviewStartCommandsEditor value={value} onChange={onChange} />);
    fireEvent.change(screen.getByTestId('pr-start-command'), { target: { value: 'pnpm dev -- --port $PORT' } });
    expect(onChange).toHaveBeenCalledWith([{ id: 'c1', command: 'pnpm dev -- --port $PORT' }]);
  });

  it('removes a command entry', () => {
    const value: PrPreviewStartCommand[] = [
      { id: 'c1', command: 'a' },
      { id: 'c2', command: 'b' },
    ];
    const onChange = vi.fn();
    render(<PrPreviewStartCommandsEditor value={value} onChange={onChange} />);
    fireEvent.click(screen.getAllByLabelText('removePrPreviewStartCommand')[0]);
    expect(onChange).toHaveBeenCalledWith([{ id: 'c2', command: 'b' }]);
  });

  it('shows the empty-state hint when there are no commands', () => {
    render(<PrPreviewStartCommandsEditor value={[]} onChange={vi.fn()} />);
    expect(screen.getByText('noPrPreviewStartCommands')).toBeTruthy();
  });

  it('labels the command textarea with the PR-preview copy', () => {
    const value: PrPreviewStartCommand[] = [{ id: 'c1', command: 'a' }];
    render(<PrPreviewStartCommandsEditor value={value} onChange={vi.fn()} />);
    expect(screen.getByLabelText('prPreviewStartCommandLabel')).toBeTruthy();
  });
});
