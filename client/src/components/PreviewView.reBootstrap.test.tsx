// @vitest-environment jsdom
/**
 * Re-bootstrap gate — `WorkspaceTabs` MUST re-bootstrap its instance
 * subscription when `ownerId` changes.
 *
 * Regression (the "Connecting to terminal…" forever bug):
 *   ProjectWorkspaceView correctly (post reactive-ownerId fix) renders
 *   WorkspaceTabs with `ownerId = project.id` on first paint, then flips it to
 *   the files-channel id once channels hydrate. The bootstrap effect is keyed
 *   `[ownerId]`, so React tears down the old subscription and runs a fresh
 *   effect for the new owner — BY DESIGN (the component's own comment says so).
 *
 *   But a module-lifetime `terminalCreatingRef` "bootstrap-once" latch was set
 *   true on the first run and never reset. On the ownerId change the cleanup
 *   unsubscribed the old owner's instance listeners, then the re-run hit
 *   `if (terminalCreatingRef.current) return;` and bailed immediately — never
 *   re-fetching `getAll(newOwner)` and never re-subscribing `onCreated` for the
 *   new owner. The terminal the server then created was broadcast to a listener
 *   nobody held, so the client's terminalSessions stayed empty and
 *   TerminalViewport hung on "Connecting to terminal…" forever.
 *
 * This renders the REAL WorkspaceTabs with a real (mocked-transport)
 * `window.server.instance`, stubbing only the leaf viewports. It asserts the
 * re-bootstrap actually happens for the new owner:
 *   1. getAll(newOwner) is invoked after ownerId changes.
 *   2. An onCreated event for the NEW owner produces a terminal viewport
 *      (proves the listener was re-subscribed for the new owner).
 *
 * A non-reactive / latched implementation passes nothing after the ownerId
 * flip — both assertions FAIL until the latch is removed.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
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
  BrowserPane: () => <div data-testid="browser" />,
}));

type CreatedCb = (p: { agentId: string; instance: any }) => void;

let createdCbs: Set<CreatedCb>;
let getAll: ReturnType<typeof vi.fn>;

beforeEach(() => {
  createdCbs = new Set();
  getAll = vi.fn().mockResolvedValue([]);
  (window as any).server = {
    instance: {
      getAll,
      create: vi.fn().mockResolvedValue({}),
      close: vi.fn().mockResolvedValue(undefined),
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
  command: 'bash',
};

/** Flush the bootstrap promise chain (getAll().then().finally()) + effects. */
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const emitCreated = (ownerId: string, instanceId: string) => {
  for (const cb of createdCbs) {
    cb({
      agentId: ownerId,
      instance: { instanceId, commandId: 'term_tab', modalityType: 'terminal', label: 'shell' },
    });
  }
};

describe('WorkspaceTabs — re-bootstraps instance subscription on ownerId change', () => {
  it('falls back then re-bootstraps getAll + onCreated for the NEW owner when ownerId flips', async () => {
    const { rerender } = render(
      <WorkspaceTabs ownerId="owner_A" tabs={[TERMINAL_TAB]} renderIntrinsic={() => null} />,
    );
    await flush();
    // First owner bootstrapped.
    expect(getAll).toHaveBeenCalledWith('owner_A');

    // ownerId flips (files channel hydrated) — same component instance.
    rerender(
      <WorkspaceTabs ownerId="owner_B" tabs={[TERMINAL_TAB]} renderIntrinsic={() => null} />,
    );
    await flush();

    // GATE 1: the [ownerId] effect must have re-bootstrapped for the new owner.
    expect(getAll).toHaveBeenCalledWith('owner_B');
  });

  it('a terminal created for the NEW owner surfaces a viewport (no infinite "Connecting…")', async () => {
    const { rerender, queryByTestId, getByTestId } = render(
      <WorkspaceTabs ownerId="owner_A" tabs={[TERMINAL_TAB]} renderIntrinsic={() => null} />,
    );
    await flush();

    rerender(
      <WorkspaceTabs ownerId="owner_B" tabs={[TERMINAL_TAB]} renderIntrinsic={() => null} />,
    );
    await flush();

    expect(queryByTestId('term')).toBeNull();

    // Server creates the terminal for the new owner and broadcasts it. With the
    // listener correctly re-subscribed for owner_B this updates state; with the
    // latch bug nobody is listening and it is silently dropped.
    await act(async () => {
      emitCreated('owner_B', 'inst_B1');
    });

    const term = getByTestId('term');
    expect(term.getAttribute('data-term-id')).toBe('inst_B1');
  });
});
