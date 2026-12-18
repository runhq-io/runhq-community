// @vitest-environment jsdom
/**
 * Opening the Machine section must re-read the server version status.
 *
 * Both halves of "is my server up to date?" used to be captured once and never
 * refreshed while the SPA stayed mounted:
 *  - the CURRENT version came from the workspace `/info` probe that Layout runs
 *    once per connection;
 *  - the LATEST version came from the BE `/session` response at connect time.
 * A server image released after that snapshot therefore kept rendering
 * "Your server is up to date." until the user hard-refreshed the page.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { useServerStore, useConnectionStore, useAppStore, useServerStatusStore } from '@runhq/ui';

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

const SERVER_ID = 'ws_test1';
/** What the stores hold from the stale connect-time snapshot. */
const RUNNING_VERSION = '8ab422d7';
/** What the BE reports as the newest published image right now. */
const PUBLISHED_VERSION = 'dde33ceb';

let cloudServerInfo: ReturnType<typeof vi.fn>;
let workspaceInfo: ReturnType<typeof vi.fn>;

function stubServerApis() {
  cloudServerInfo = vi.fn().mockResolvedValue({
    success: true,
    server: {
      id: SERVER_ID,
      name: 'Test Server',
      region: 'nbg1',
      tier: 'shared-4x-4gb',
      provider: 'hetzner',
      machineId: 'mach_1',
      latestServerVersion: PUBLISHED_VERSION,
    },
  });
  workspaceInfo = vi.fn().mockResolvedValue({ version: RUNNING_VERSION, serverId: SERVER_ID });
  (window as any).server = {
    getServerInfo: workspaceInfo,
    cloud: {
      getServerInfo: cloudServerInfo,
      getMachineUsage: vi.fn().mockResolvedValue({
        machineStartedAt: new Date().toISOString(),
        uptimeMinutes: 5,
        hourlyRateCents: 15,
        tier: 'shared-4x-4gb',
      }),
      getAuthState: vi.fn().mockResolvedValue(null),
    },
  };
}

async function flush() {
  await act(async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); });
}

function renderMachineSection() {
  return render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}/settings?section=machine`]}>
      <Routes>
        <Route path="/server/:serverId/settings" element={<ServerSettings />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  stubServerApis();
  useServerStore.setState({
    cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    currentServerId: SERVER_ID,
  } as any);
  useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', isLocalDev: false } as any);
  // Stale snapshot taken when the SPA connected: latest == current, so the UI
  // renders "up to date" even though a newer image has since been published.
  useAppStore.setState({ latestServerVersion: RUNNING_VERSION, serverSettingsTab: null } as any);
  useServerStatusStore.setState({ serverVersion: RUNNING_VERSION, serverRelease: null } as any);
});

afterEach(() => {
  cleanup();
  delete (window as any).server;
});

describe('machine section version refresh', () => {
  it('re-reads the latest published version and surfaces the update', async () => {
    renderMachineSection();
    await flush();

    expect(useAppStore.getState().latestServerVersion).toBe(PUBLISHED_VERSION);
    expect(screen.getByText('serverVersionUpdateAvailable')).toBeTruthy();
    expect(screen.queryByText('serverVersionUpToDate')).toBeNull();
  });

  it('re-reads the version the machine is actually running', async () => {
    // The machine was updated out-of-band; the store still holds the old sha.
    workspaceInfo.mockResolvedValue({ version: PUBLISHED_VERSION, serverId: SERVER_ID });

    renderMachineSection();
    await flush();

    expect(workspaceInfo).toHaveBeenCalled();
    expect(useServerStatusStore.getState().serverVersion).toBe(PUBLISHED_VERSION);
    // Current caught up with latest → back to "up to date".
    expect(screen.getByText('serverVersionUpToDate')).toBeTruthy();
  });

  it('shows the release the machine runs, not its build SHA', async () => {
    workspaceInfo.mockResolvedValue({ version: PUBLISHED_VERSION, release: 'v0.2.57', serverId: SERVER_ID });

    renderMachineSection();
    await flush();

    expect(screen.getByText('v0.2.57')).toBeTruthy();
    expect(screen.queryByText(PUBLISHED_VERSION)).toBeNull();
    // Update detection still compares builds: same SHA as latest → up to date.
    expect(screen.getByText('serverVersionUpToDate')).toBeTruthy();
  });

  it('shows the build SHA from a server that reports no release', async () => {
    renderMachineSection();
    await flush();

    expect(screen.getByText(RUNNING_VERSION)).toBeTruthy();
  });

  it('keeps the known latest version when the API omits it (older BE)', async () => {
    cloudServerInfo.mockResolvedValue({
      success: true,
      server: { id: SERVER_ID, name: 'Test Server', region: 'nbg1', provider: 'hetzner' },
    });
    useAppStore.setState({ latestServerVersion: PUBLISHED_VERSION } as any);

    renderMachineSection();
    await flush();

    expect(useAppStore.getState().latestServerVersion).toBe(PUBLISHED_VERSION);
  });
});
