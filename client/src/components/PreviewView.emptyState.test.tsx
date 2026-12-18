// @vitest-environment jsdom
/**
 * A project with no browser/terminal preview configured must tell the user
 * WHERE previews are configured — and take them there.
 *
 * Before: the empty Preview tab said "Configure a startup process in channel
 * settings." — a leftover from channel-backed previews. Project previews are
 * edited in Project Settings → Preview, so the sentence sent people looking
 * for a screen that doesn't hold the setting (and had no way to get there).
 *
 * After: with `onConfigureTabs` supplied (the project workspace), the empty
 * state names the project, and a button invokes the same deep-link the `+`
 * button uses. Channel-backed callers (no callback) keep the original line.
 *
 * This renders the REAL WorkspaceTabs (mocked transport + leaf viewports).
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, render, fireEvent } from '@testing-library/react';
import { WorkspaceTabs } from './PreviewView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./TerminalViewport', () => ({
  TerminalViewport: () => <div data-testid="term" />,
}));
vi.mock('./BrowserPane', () => ({
  BrowserPane: () => <div data-testid="browser" />,
}));

beforeEach(() => {
  (window as any).server = {
    instance: {
      getAll: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
      close: vi.fn().mockResolvedValue(undefined),
      onCreated: () => () => {},
      onClosed: () => () => {},
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete (window as any).server;
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('WorkspaceTabs — empty state points at where previews are configured', () => {
  it('names Project Settings and deep-links there when the project supplies onConfigureTabs', async () => {
    const onConfigureTabs = vi.fn();
    const { getByRole, queryByText } = render(
      <WorkspaceTabs
        ownerId="owner_A"
        tabs={[]}
        renderIntrinsic={() => <div />}
        onConfigureTabs={onConfigureTabs}
      />,
    );
    await flush();

    // The channel-era sentence must not appear for a project.
    expect(queryByText('previewEmptyState')).toBeNull();
    expect(queryByText('previewEmptyStateProject')).not.toBeNull();

    fireEvent.click(getByRole('button', { name: 'previewEmptyStateConfigure' }));
    expect(onConfigureTabs).toHaveBeenCalledTimes(1);
  });

  it('keeps the channel-settings sentence for channel-backed callers with no callback', async () => {
    const { queryByText, queryByRole } = render(
      <WorkspaceTabs ownerId="owner_B" tabs={[]} renderIntrinsic={() => <div />} />,
    );
    await flush();

    expect(queryByText('previewEmptyState')).not.toBeNull();
    expect(queryByRole('button', { name: 'previewEmptyStateConfigure' })).toBeNull();
  });
});
