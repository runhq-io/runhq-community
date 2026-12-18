// @vitest-environment jsdom
/**
 * A cold load of Server settings must show the server's settings, not the
 * page's defaults.
 *
 * On a refresh (or a pasted link — the queued-job panel now mints one), the
 * page mounts before the WebSocket has connected. Its settings request used to
 * fire once, keyed on the URL's server id, which is fixed from the first
 * render: the bridge answered "Not connected", the failure branch wrote the
 * defaults (queuing off, 70% / 80%) into state, and nothing asked again once
 * the connection came up. An owner who had queuing ON at 60% saw it OFF at 70%
 * until they left the section and came back.
 *
 * The same conflation lived in the failure branch: ANY failed request wrote the
 * defaults into the form as if they were the server's. A failed load now says
 * so and offers a retry; a server not yet connected says that instead of
 * spinning; and the form appears only once the settings have really loaded.
 *
 * The stubbed bridge behaves like the real one (`serverApi.ts` serverSettings.
 * get): it can only answer once the connection store says connected.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { useServerStore, useConnectionStore } from '@runhq/ui';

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

const SERVER_ID = 'ws_cold_load';
const SERVER_ROW = new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]);

/** What the server really has: queuing ON at a non-default threshold. */
const STORED_SETTINGS = {
  success: true,
  settings: { cpuQueueEnabled: true, cpuQueueThreshold: 60, memoryQueueEnabled: true, memoryQueueThreshold: 55 },
  auditDefaults: null,
};

let getSettings: ReturnType<typeof vi.fn>;

function renderAgentDefaults() {
  return render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}/settings?section=jobs`]}>
      <Routes>
        <Route path="/server/:serverId/settings" element={<ServerSettings />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
}

/** The bridge as it really is: nothing to ask until the socket is up. */
function stubBridge() {
  getSettings = vi.fn(async () =>
    useConnectionStore.getState().connected ? STORED_SETTINGS : { success: false, error: 'Not connected' },
  );
  (window as unknown as { server: unknown }).server = { serverSettings: { get: getSettings } };
}

function cpuSwitch(): HTMLElement {
  return screen.getByText('cpuQueue').closest('label')!.querySelector('[role="switch"]')!;
}

beforeEach(() => {
  stubBridge();
  window.HTMLElement.prototype.scrollIntoView = function () {};
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { server?: unknown }).server;
});

describe('Server settings › Jobs on a cold load', () => {
  it('shows the stored queue settings once the connection comes up, not the defaults', async () => {
    // Cold start: the URL names the server, but nothing else knows it yet.
    useServerStore.setState({ cloudServers: new Map(), currentServerId: null } as any);
    useConnectionStore.setState({ serverId: null, serverName: null, connected: false, isLocalDev: false } as any);

    renderAgentDefaults();
    expect(screen.getByText('noServerSelected')).toBeTruthy();
    await act(async () => { await Promise.resolve(); });

    // The server list and the socket arrive.
    act(() => {
      useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
      useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: true } as any);
    });

    await waitFor(() => expect(cpuSwitch().getAttribute('aria-checked')).toBe('true'));
    expect((document.getElementById('cpuQueueThreshold') as HTMLInputElement).value).toBe('60');
    expect((document.getElementById('memoryQueueThreshold') as HTMLInputElement).value).toBe('55');
  });

  it('does not ask the server for its settings before it is connected', async () => {
    useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
    useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: false, isLocalDev: false } as any);

    renderAgentDefaults();
    await act(async () => { await Promise.resolve(); });
    expect(getSettings).not.toHaveBeenCalled();

    act(() => { useConnectionStore.setState({ connected: true } as any); });
    await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(cpuSwitch().getAttribute('aria-checked')).toBe('true'));
  });

  it('says the server is not connected, rather than spinning or showing defaults, while nothing is connecting', async () => {
    useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
    useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: false, connecting: false, reconnecting: false, isLocalDev: false } as any);

    renderAgentDefaults();
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByText('serverSettingsDisconnected')).toBeTruthy();
    expect(screen.queryByText('loading')).toBeNull();
    expect(screen.queryByText('cpuQueue')).toBeNull();
  });

  it('shows the loading state while the connection is being made', async () => {
    useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
    useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: false, connecting: true, reconnecting: false, isLocalDev: false } as any);

    renderAgentDefaults();
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByText('loading')).toBeTruthy();
    expect(screen.queryByText('cpuQueue')).toBeNull();
  });

  it('reports a failed load and retries on request, instead of presenting the defaults as the settings', async () => {
    useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
    useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: true, isLocalDev: false } as any);
    getSettings
      .mockResolvedValueOnce({ success: false, error: 'HTTP 502' })
      .mockResolvedValueOnce(STORED_SETTINGS);

    renderAgentDefaults();
    await waitFor(() => expect(screen.getByText('serverSettingsLoadFailed')).toBeTruthy());
    expect(screen.getByText('HTTP 502')).toBeTruthy();
    expect(screen.queryByText('cpuQueue')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'tryAgain' }));
    await waitFor(() => expect(cpuSwitch().getAttribute('aria-checked')).toBe('true'));
    expect(getSettings).toHaveBeenCalledTimes(2);
  });

  it('keeps the loaded form through a reconnect, refreshing its values from the server', async () => {
    useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
    useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: true, connecting: false, reconnecting: false, isLocalDev: false } as any);

    renderAgentDefaults();
    await waitFor(() => expect(cpuSwitch().getAttribute('aria-checked')).toBe('true'));

    // The socket blips: the form stays (the values it shows were real) …
    act(() => { useConnectionStore.setState({ connected: false, reconnecting: true } as any); });
    expect(screen.getByText('cpuQueue')).toBeTruthy();
    expect(screen.queryByText('loading')).toBeNull();

    // … and the reconnect reloads them.
    act(() => { useConnectionStore.setState({ connected: true, reconnecting: false } as any); });
    await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(2));
    expect(screen.getByText('cpuQueue')).toBeTruthy();
  });

  it('loads straight away when the page opens on an already-connected server (the in-app hop)', async () => {
    useServerStore.setState({ cloudServers: SERVER_ROW, currentServerId: SERVER_ID } as any);
    useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', connected: true, isLocalDev: false } as any);

    renderAgentDefaults();
    await waitFor(() => expect(cpuSwitch().getAttribute('aria-checked')).toBe('true'));
    expect(getSettings).toHaveBeenCalledTimes(1);
  });
});
