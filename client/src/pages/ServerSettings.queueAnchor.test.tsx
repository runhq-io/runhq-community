// @vitest-environment jsdom
/**
 * `#job-queue` — the queued-job panel's deep link into Server settings › Jobs.
 *
 * The admission-queue toggles sit under the worktree and audit defaults, so
 * the link names the block itself (SERVER_SETTINGS_ANCHORS.jobQueue) and the
 * page is expected to land the reader ON it, not at the top of the section.
 *
 * The block is not in the DOM when the page first renders: the section body
 * waits on the settings request, and on a cold load (refresh, pasted URL) the
 * whole page sits behind the "no server" guard until the server list arrives.
 * Scrolling therefore has to happen when the block MOUNTS, whichever gate
 * released it last — the second test is the cold load, where a scroll keyed
 * on the loading flags alone fires while the block is absent and never again.
 *
 * jsdom has no `scrollIntoView`; it is stubbed on the prototype so the assertion
 * can see WHICH element was scrolled.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { useServerStore, useConnectionStore } from '@runhq/ui';
import { buildServerSettingsAnchorPath, SERVER_SETTINGS_ANCHORS } from './serverPath';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/BanModal', () => ({ BanModal: () => null }));
vi.mock('../components/DeleteServerModal', () => ({ DeleteServerModal: () => null }));
vi.mock('../components/RoleManagement', () => ({ RoleManagement: () => null }));
vi.mock('../components/MembersTable', () => ({ MembersTable: () => null }));
vi.mock('../components/Avatar', () => ({ Avatar: () => null }));
vi.mock('../components/ServerSecuritySection', () => ({ ServerSecuritySection: () => null }));
vi.mock('../components/settings/AdminMigrationsPanel', () => ({ AdminMigrationsPanel: () => null }));
vi.mock('./serverSettings/ServerSecretsSection', () => ({ ServerSecretsSection: () => null }));
vi.mock('./serverSettings/ServerProjectsSection', () => ({ ServerProjectsSection: () => null }));
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

import { ServerSettings } from './ServerSettings';

const SERVER_ID = 'ws_queue_anchor';
const ANCHOR_URL = buildServerSettingsAnchorPath(SERVER_ID, SERVER_SETTINGS_ANCHORS.jobQueue);
const SERVER_ROW = new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]);

const LOADED_SETTINGS = {
  success: true,
  settings: { cpuQueueEnabled: true, cpuQueueThreshold: 70, memoryQueueEnabled: false, memoryQueueThreshold: 80 },
  auditDefaults: null,
};

/** The elements `scrollIntoView` was invoked on, in call order. */
let scrolled: Element[] = [];

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/server/:serverId/settings" element={<ServerSettings />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  scrolled = [];
  window.HTMLElement.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
});

/** A server the page can render: listed, and the live connection is to it. */
function serverKnown() {
  useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
  useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: true, isLocalDev: false } as any);
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { server?: unknown }).server;
});

describe('Jobs — landing on #job-queue', () => {
  it('scrolls the admission-queue block into view once the section has loaded it', async () => {
    serverKnown();
    (window as unknown as { server: unknown }).server = {
      serverSettings: { get: vi.fn().mockResolvedValue(LOADED_SETTINGS) },
    };

    renderAt(ANCHOR_URL);
    await waitFor(() => expect(screen.getByText('cpuQueue')).toBeTruthy());

    const block = document.getElementById(SERVER_SETTINGS_ANCHORS.jobQueue.id)!;
    expect(block, 'the queue block carries the anchor id').toBeTruthy();
    expect(scrolled.at(-1)).toBe(block);
  });

  it('still lands on the block on a cold load, where the server list arrives after the settings request has come and gone', async () => {
    // Cold start: no server list and no live connection yet, so the page
    // renders its "no server" guard. The bridge, like the real one, can only
    // answer once the socket is up.
    useServerStore.setState({ cloudServers: new Map(), currentServerId: null } as any);
    useConnectionStore.setState({ serverId: null, serverName: null, connected: false, isLocalDev: false } as any);
    (window as unknown as { server: unknown }).server = {
      serverSettings: {
        get: vi.fn(async () => (useConnectionStore.getState().connected ? LOADED_SETTINGS : { success: false, error: 'Not connected' })),
      },
    };

    renderAt(ANCHOR_URL);
    expect(screen.getByText('noServerSelected')).toBeTruthy();
    await act(async () => { await Promise.resolve(); });
    expect(scrolled).toEqual([]);

    // The server list and connection arrive: the real page (and the block)
    // mounts only now.
    act(() => { serverKnown(); });
    await waitFor(() => expect(screen.getByText('cpuQueue')).toBeTruthy());

    const block = document.getElementById(SERVER_SETTINGS_ANCHORS.jobQueue.id)!;
    expect(scrolled.at(-1)).toBe(block);
  });

  it('does not scroll without the hash', async () => {
    serverKnown();
    (window as unknown as { server: unknown }).server = {
      serverSettings: { get: vi.fn().mockResolvedValue(LOADED_SETTINGS) },
    };

    renderAt(`/server/${SERVER_ID}/settings?section=jobs`);
    await waitFor(() => expect(screen.getByText('cpuQueue')).toBeTruthy());

    expect(scrolled).toEqual([]);
  });

  it('keeps the queue out of Agent defaults — it lives in Jobs', async () => {
    serverKnown();
    (window as unknown as { server: unknown }).server = {
      serverSettings: { get: vi.fn().mockResolvedValue(LOADED_SETTINGS) },
    };

    renderAt(`/server/${SERVER_ID}/settings?section=agent-defaults`);
    await waitFor(() => expect(screen.getByText('auditEngineTitle')).toBeTruthy());

    expect(screen.queryByText('cpuQueue')).toBeNull();
    expect(document.getElementById(SERVER_SETTINGS_ANCHORS.jobQueue.id)).toBeNull();
  });
});
