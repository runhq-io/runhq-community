// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ProjectTabEntry } from '@runhq/server-protocol';
import { PreviewCopyPathsEditor, PreviewModeToggle } from './PreviewSlotModeEditor';

const TABS: ProjectTabEntry[] = [
  { id: 'b1', type: 'browser', url: 'http://localhost:3000', public: true },
  { id: 't1', type: 'terminal', name: 'Postgres', command: 'pg_ctlcluster 15 main start' },
  { id: 't2', type: 'terminal', name: 'Frontend', command: 'npm run dev' },
];

/** The mode switch + the pinned port it implies. */
function setupToggle(overrides: Record<string, unknown> = {}) {
  const props = {
    mode: 'split' as const,
    onModeChange: vi.fn(),
    terminalTabs: TABS,
    basePort: null,
    onBasePortChange: vi.fn(),
    ...overrides,
  };
  render(<PreviewModeToggle {...(props as any)} />);
  return props;
}

/** The files copied into every preview. */
function setup(overrides: Record<string, unknown> = {}) {
  const props = {
    copyPaths: [],
    onCopyPathsChange: vi.fn(),
    ...overrides,
  };
  render(<PreviewCopyPathsEditor {...(props as any)} />);
  return props;
}

describe('PreviewModeToggle', () => {
  it('names the commands slot mode would stop, BEFORE the mode is on', () => {
    // The whole point: you see that Postgres is in the "gets stopped" pile
    // while the switch is still off.
    setupToggle();
    const warning = screen.getByTestId('slot-mode-affected-commands');
    expect(warning.textContent).toContain('pg_ctlcluster 15 main start');
    expect(warning.textContent).toContain('npm run dev');
    expect(warning.textContent).toMatch(/would be stopped/i);
  });

  it('switches the warning to present tense once slot mode is on', () => {
    setupToggle({ mode: 'slot' });
    expect(screen.getByTestId('slot-mode-affected-commands').textContent)
      .toMatch(/are stopped and restarted/i);
  });

  it('does not list browser tabs as affected — only terminals run', () => {
    setupToggle();
    expect(screen.getByTestId('slot-mode-affected-commands').textContent)
      .not.toContain('localhost:3000');
  });

  it('toggling on reports slot, toggling off reports split', () => {
    const p = setupToggle();
    fireEvent.click(screen.getByTestId('preview-slot-mode-toggle'));
    expect(p.onModeChange).toHaveBeenCalledWith('slot');

    const p2 = setupToggle({ mode: 'slot' });
    fireEvent.click(screen.getAllByTestId('preview-slot-mode-toggle')[1]);
    expect(p2.onModeChange).toHaveBeenCalledWith('split');
  });

  it('hides the pinned port in split mode', () => {
    setupToggle();
    expect(screen.queryByTestId('preview-base-port')).toBeNull();
  });

  it('shows the pinned port in slot mode', () => {
    setupToggle({ mode: 'slot', basePort: 3000 });
    expect((screen.getByTestId('preview-base-port') as HTMLInputElement).value).toBe('3000');
  });

  it('clears the port to null rather than 0 when emptied', () => {
    const p = setupToggle({ mode: 'slot', basePort: 3000 });
    fireEvent.change(screen.getByTestId('preview-base-port'), { target: { value: '' } });
    expect(p.onBasePortChange).toHaveBeenCalledWith(null);
  });
});

describe('files to copy into previews', () => {
  it('shows nothing configured by default and says so', () => {
    setup();
    expect(screen.queryAllByTestId('copy-path-row')).toHaveLength(0);
    // The safety property must be stated, not implied by an empty list.
    expect(document.body.textContent).toMatch(/Nothing is copied unless you list it here/i);
  });

  it('adds a path via the button and clears the input', () => {
    const p = setup();
    fireEvent.change(screen.getByTestId('copy-path-input'), { target: { value: ' .env ' } });
    fireEvent.click(screen.getByTestId('copy-path-add'));
    expect(p.onCopyPathsChange).toHaveBeenCalledWith(['.env']);
    expect((screen.getByTestId('copy-path-input') as HTMLInputElement).value).toBe('');
  });

  it('adds on Enter too', () => {
    const p = setup();
    fireEvent.change(screen.getByTestId('copy-path-input'), { target: { value: 'secrets/**' } });
    fireEvent.keyDown(screen.getByTestId('copy-path-input'), { key: 'Enter' });
    expect(p.onCopyPathsChange).toHaveBeenCalledWith(['secrets/**']);
  });

  it('ignores a blank entry', () => {
    const p = setup();
    fireEvent.change(screen.getByTestId('copy-path-input'), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('copy-path-add'));
    expect(p.onCopyPathsChange).not.toHaveBeenCalled();
  });

  it('removes the right path', () => {
    const p = setup({ copyPaths: ['.env', 'secrets/**'] });
    fireEvent.click(screen.getAllByLabelText('Remove path')[0]);
    expect(p.onCopyPathsChange).toHaveBeenCalledWith(['secrets/**']);
  });
});
