// @vitest-environment jsdom
/**
 * Tab-row Restart button — the preview restart action lives in the
 * `WorkspaceTabs` tab strip (the same row as the Folder/Browser/Terminal tabs),
 * NOT inside the per-pane browser toolbar where it used to be a bare Play icon.
 *
 * Asserts:
 *   1. With a configured terminal start command, the tab row shows a button
 *      with the visible text "restart" (i18n key) and the restartPreview label.
 *   2. Clicking it closes every commandId-tagged session and triggers a
 *      reconcile create for the owner.
 *   3. After the restart resolves, every mounted BrowserPane receives a bumped
 *      `restartNonce` (so panes reload their iframes).
 *   4. Without any start command, the button is absent.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { ProjectTabEntry } from '@runhq/server-protocol';
import { WorkspaceTabs } from './PreviewView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('./TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => (
    <div data-testid="term" data-term-id={terminalId} />
  ),
}));
vi.mock('./BrowserPane', () => ({
  BrowserPane: ({ restartNonce }: { restartNonce?: number }) => (
    <div data-testid="browser" data-restart-nonce={restartNonce} />
  ),
}));

type CreatedCb = (p: { agentId: string; instance: any }) => void;

let createdCbs: Set<CreatedCb>;
let getAll: ReturnType<typeof vi.fn>;
let create: ReturnType<typeof vi.fn>;
let close: ReturnType<typeof vi.fn>;

beforeEach(() => {
  createdCbs = new Set();
  getAll = vi.fn().mockResolvedValue([]);
  create = vi.fn().mockResolvedValue({});
  close = vi.fn().mockResolvedValue(undefined);
  (window as any).server = {
    instance: {
      getAll,
      create,
      close,
      onCreated: (cb: CreatedCb) => {
        createdCbs.add(cb);
        return () => createdCbs.delete(cb);
      },
      onClosed: () => () => {},
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete (window as any).server;
});

const TERMINAL_TAB: ProjectTabEntry = {
  id: 'term_tab',
  type: 'terminal',
  name: 'shell',
  command: 'pnpm dev',
};

const BROWSER_TAB: ProjectTabEntry = {
  id: 'browser_tab',
  type: 'browser',
  name: 'app',
  url: 'http://localhost:3000',
};

/** Flush the bootstrap promise chain (getAll().then().finally()) + effects. */
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe('WorkspaceTabs — Restart button in the tab row', () => {
  it('renders an icon+"restart"-labeled button in the tab strip when a start command exists', async () => {
    const { getByRole } = render(
      <WorkspaceTabs
        ownerId="owner_A"
        tabs={[TERMINAL_TAB, BROWSER_TAB]}
        renderIntrinsic={() => null}
      />,
    );
    await flush();

    const button = getByRole('button', { name: 'restartPreview' });
    // Visible text label (not just an icon-only button anymore).
    expect(button.textContent).toContain('restart');
    // It sits in the tab strip row — the same container as the tab entries.
    const tabStrip = button.parentElement!;
    expect(tabStrip.textContent).toContain('shell');
  });

  it('clicking it closes commandId-tagged sessions, reconciles, and bumps every pane restartNonce', async () => {
    getAll.mockResolvedValue([
      { instanceId: 'inst_1', commandId: 'term_tab', modalityType: 'terminal', label: 'shell' },
      { instanceId: 'inst_adhoc', commandId: undefined, modalityType: 'terminal' },
    ]);
    const { getByRole, getByTestId } = render(
      <WorkspaceTabs
        ownerId="owner_A"
        tabs={[TERMINAL_TAB, BROWSER_TAB]}
        renderIntrinsic={() => null}
      />,
    );
    await flush();

    expect(getByTestId('browser').getAttribute('data-restart-nonce')).toBe('0');
    create.mockClear(); // drop the bootstrap ensureOne/reconcile call

    await act(async () => {
      fireEvent.click(getByRole('button', { name: 'restartPreview' }));
    });

    // Only the configured (commandId-tagged) session is killed — never ad-hoc ones.
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith('owner_A', 'inst_1');
    expect(create).toHaveBeenCalledWith('owner_A', 'terminal', { reconcile: true });
    // BrowserPane panes are told to reload.
    expect(getByTestId('browser').getAttribute('data-restart-nonce')).toBe('1');
  });

  it('is absent when there is no start command', async () => {
    const { queryByRole } = render(
      <WorkspaceTabs ownerId="owner_A" tabs={[BROWSER_TAB]} renderIntrinsic={() => null} />,
    );
    await flush();

    expect(queryByRole('button', { name: 'restartPreview' })).toBeNull();
  });

  it('shows when only extraHasStartCommand is set (channel startingCommand case)', async () => {
    const { getByRole } = render(
      <WorkspaceTabs
        ownerId="owner_A"
        tabs={[BROWSER_TAB]}
        extraHasStartCommand
        renderIntrinsic={() => null}
      />,
    );
    await flush();

    expect(getByRole('button', { name: 'restartPreview' })).toBeTruthy();
  });
});
