// @vitest-environment jsdom
/**
 * The workspace `+` button must take the user to the place where tabs are
 * actually configured.
 *
 * Before: `+` opened a tiny dropdown that spawned EPHEMERAL, non-persisted
 * terminals/browsers — they vanished on reload, so from the user's seat the
 * button looked broken ("+ button not working here").
 *
 * After: when `WorkspaceTabs` is given an `onConfigureTabs` callback (the
 * project workspace supplies one that deep-links to Project Settings → Tabs),
 * the `+` button invokes it directly with NO ad-hoc dropdown. Channel-backed
 * callers that pass no callback keep the original dropdown unchanged.
 *
 * This renders the REAL WorkspaceTabs (mocked transport + leaf viewports).
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, render, fireEvent } from '@testing-library/react';
import type { ProjectTabEntry } from '@runhq/server-protocol';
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

const FOLDER_TAB: ProjectTabEntry = { id: 'folder', type: 'folder' };

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('WorkspaceTabs — `+` button routes to tab configuration', () => {
  it('invokes onConfigureTabs and shows NO ad-hoc dropdown when the callback is provided', async () => {
    const onConfigureTabs = vi.fn();
    const { getByLabelText, queryByText } = render(
      <WorkspaceTabs
        ownerId="owner_A"
        tabs={[FOLDER_TAB]}
        renderIntrinsic={() => <div />}
        onConfigureTabs={onConfigureTabs}
      />,
    );
    await flush();

    fireEvent.click(getByLabelText('Add tab'));

    expect(onConfigureTabs).toHaveBeenCalledTimes(1);
    // The old ephemeral dropdown must be gone entirely.
    expect(queryByText('Add terminal')).toBeNull();
    expect(queryByText('Add browser')).toBeNull();
  });

  it('keeps the original ad-hoc dropdown when no onConfigureTabs is given (channel context)', async () => {
    const { getByLabelText, queryByText } = render(
      <WorkspaceTabs ownerId="owner_A" tabs={[FOLDER_TAB]} renderIntrinsic={() => <div />} />,
    );
    await flush();

    fireEvent.click(getByLabelText('Add tab'));

    expect(queryByText('Add terminal')).not.toBeNull();
    expect(queryByText('Add browser')).not.toBeNull();
  });
});
