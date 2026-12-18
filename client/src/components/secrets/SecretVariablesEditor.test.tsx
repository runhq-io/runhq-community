// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import type { SecretVar } from './SecretVariablesEditor';
import { SecretVariablesEditor } from './SecretVariablesEditor';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
afterEach(() => cleanup());

function renderEditor(initial: SecretVar[] = [], onSave = vi.fn()) {
  render(<SecretVariablesEditor scope="project" value={initial} onSave={onSave} />);
  return { onSave };
}

describe('SecretVariablesEditor', () => {
  it('renders one row per secret', () => {
    renderEditor([{ name: 'GH_TOKEN', value: 'abc' }, { name: 'API_KEY', value: 'xyz' }]);
    expect(screen.getByDisplayValue('GH_TOKEN')).toBeTruthy();
    expect(screen.getByDisplayValue('API_KEY')).toBeTruthy();
  });

  // Regression: secrets load asynchronously (parent fetches GET /secrets after
  // mount), so the editor mounts with value=[] and value becomes populated on a
  // later render. The initial useState([]) used to be stale → panel stayed empty
  // even though secrets existed. It must render the rows once value arrives.
  it('renders secrets that arrive on a later render (async load)', () => {
    const { rerender } = render(<SecretVariablesEditor scope="project" value={[]} onSave={vi.fn()} />);
    expect(screen.queryByDisplayValue('WP_URL')).toBeNull();
    rerender(<SecretVariablesEditor scope="project" value={[{ name: 'WP_URL', value: 'https://x.test' }]} onSave={vi.fn()} />);
    expect(screen.getByDisplayValue('WP_URL')).toBeTruthy();
  });

  it('the [+] button adds a blank row', () => {
    renderEditor([]);
    fireEvent.click(screen.getByRole('button', { name: /add/i }));
    expect(screen.getAllByPlaceholderText('NAME').length).toBe(1);
  });

  it('uppercases/sanitizes the name as the user types', () => {
    renderEditor([]);
    fireEvent.click(screen.getByRole('button', { name: /add/i }));
    const nameInput = screen.getByPlaceholderText('NAME') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'gh-token!' } });
    expect(nameInput.value).toBe('GH_TOKEN');
  });

  it('saving calls onSave with the current rows', () => {
    const { onSave } = renderEditor([{ name: 'A', value: 'b' }]);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith([{ name: 'A', value: 'b' }]);
  });

  it('blocks save with a duplicate name and shows an error', () => {
    const onSave = vi.fn();
    render(<SecretVariablesEditor scope="project" value={[{ name: 'DUP', value: '1' }, { name: 'DUP', value: '2' }]} onSave={onSave} />);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/duplicate/i)).toBeTruthy();
  });
});
