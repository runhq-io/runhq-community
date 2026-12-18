// @vitest-environment jsdom
/**
 * The "Preview" settings section is split into two sub-tabs:
 *   - Preview — edits the project's browser/terminal preview tabs. The Folder
 *     (and legacy Activity) intrinsics are not preview tabs, so they must be
 *     (1) hidden from the editor, and (2) preserved in the persisted list on
 *     save — the mobile workspace pane uses the Folder entry as its only file
 *     access, so dropping it would break it.
 *   - PR Preview — edits the dedicated PR-preview setup command + the (multiple)
 *     start commands run in a PR's worktree.
 *
 * The PreviewItemsEditor and PrPreviewStartCommandsEditor are stubbed to
 * surface the `value` they receive and to let us drive their `onChange`;
 * everything else (the real TabsSection split + merge + sub-tab switch) is
 * exercised. The PR-preview stub exposes the value it received on a
 * `data-value` attribute.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import type { ProjectTabEntry, PrPreviewStartCommand } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Capture the value passed in, and expose a button that fires onChange with a
// caller-supplied next list so we can assert the merge-on-save behavior.
let lastValue: ProjectTabEntry[] = [];
vi.mock('./PreviewItemsEditor', () => ({
  PreviewItemsEditor: ({ tabs, onTabsChange }: { tabs: ProjectTabEntry[]; onTabsChange: (n: ProjectTabEntry[]) => void }) => {
    lastValue = tabs;
    return (
      <button
        data-testid="fire-change"
        onClick={() => onTabsChange([{ id: 'b_new', type: 'browser', url: 'http://x' } as ProjectTabEntry])}
      >
        EDITOR
      </button>
    );
  },
}));

vi.mock('../../components/channel-settings/PrPreviewStartCommandsEditor', () => ({
  PrPreviewStartCommandsEditor: ({ value, onChange }: { value: PrPreviewStartCommand[]; onChange: (n: PrPreviewStartCommand[]) => void }) => (
    <button
      data-testid="fire-pr-change"
      data-value={JSON.stringify(value)}
      onClick={() => onChange([{ id: 'c_new', command: 'pnpm preview --port $PORT' }])}
    >
      PR_EDITOR
    </button>
  ),
}));

import { TabsSection } from './TabsSection';

afterEach(() => { cleanup(); lastValue = []; });

const TABS: ProjectTabEntry[] = [
  { id: 'b1', type: 'browser', url: 'http://localhost:3000' },
  { id: 'folder', type: 'folder' },
  { id: 'repository', type: 'repository' },
];

const noop = () => {};

const baseProps = {
  projectId: 'p1',
  tabs: TABS,
  onChange: noop,
  prPreviewStartCommands: [] as PrPreviewStartCommand[],
  onPrPreviewStartCommandsChange: noop,
  prPreviewSetupCommand: '',
  onPrPreviewSetupCommandChange: noop,
};

describe('TabsSection — Preview sub-tab', () => {
  it('passes only browser/terminal tabs to the editor (intrinsics hidden)', () => {
    render(<TabsSection {...baseProps} />);
    expect(lastValue).toEqual([{ id: 'b1', type: 'browser', url: 'http://localhost:3000' }]);
  });

  it('re-attaches every preserved intrinsic (Folder, Repository) on save', () => {
    const onChange = vi.fn();
    render(<TabsSection {...baseProps} onChange={onChange} />);
    fireEvent.click(screen.getByTestId('fire-change'));
    // Editor returned [b_new]; TabsSection must merge the hidden folder back.
    expect(onChange).toHaveBeenCalledWith([
      { id: 'b_new', type: 'browser', url: 'http://x' },
      { id: 'folder', type: 'folder' },
      { id: 'repository', type: 'repository' },
    ]);
  });
});

describe('TabsSection — PR Preview sub-tab', () => {
  it('shows the PR-preview start-commands editor only after switching to the PR Preview sub-tab', () => {
    render(<TabsSection {...baseProps} prPreviewStartCommands={[{ id: 'c1', command: 'pnpm dev -- --port $PORT' }]} />);
    // The Preview sub-tab is active by default: no PR-preview editor yet.
    expect(screen.queryByTestId('fire-pr-change')).toBeNull();
    fireEvent.click(screen.getByTestId('preview-subtab-pr-preview'));
    const editor = screen.getByTestId('fire-pr-change');
    expect(JSON.parse(editor.getAttribute('data-value')!)).toEqual([{ id: 'c1', command: 'pnpm dev -- --port $PORT' }]);
  });

  it('edits the PR-preview setup command', () => {
    const onSetupChange = vi.fn();
    render(<TabsSection {...baseProps} prPreviewSetupCommand="pnpm i" onPrPreviewSetupCommandChange={onSetupChange} />);
    fireEvent.click(screen.getByTestId('preview-subtab-pr-preview'));
    const input = screen.getByDisplayValue('pnpm i');
    fireEvent.change(input, { target: { value: 'pnpm install --frozen-lockfile' } });
    expect(onSetupChange).toHaveBeenCalledWith('pnpm install --frozen-lockfile');
  });

  it('propagates multiple start commands from the PR-preview editor', () => {
    const onPrChange = vi.fn();
    render(<TabsSection {...baseProps} onPrPreviewStartCommandsChange={onPrChange} />);
    fireEvent.click(screen.getByTestId('preview-subtab-pr-preview'));
    fireEvent.click(screen.getByTestId('fire-pr-change'));
    expect(onPrChange).toHaveBeenCalledWith([{ id: 'c_new', command: 'pnpm preview --port $PORT' }]);
  });
});
