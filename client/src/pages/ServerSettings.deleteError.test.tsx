// @vitest-environment jsdom
/**
 * The Delete Server modal says WHY a delete failed.
 *
 * It used to replace every failure with "Failed to delete server. Please try
 * again." — including the API's 409 server_busy, where trying again right away
 * cannot work. An owner whose first delete was still finishing (it outlived the
 * client's 60 s abort) retried into that refusal and was told nothing useful.
 * The reason comes from the STRUCTURED refusal (code + busyOp), localised; the
 * `error` prose — English, or transport text — is never shown.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { useServerStore, useConnectionStore, useAppStore, useServerStatusStore } from '@runhq/ui';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/DeleteServerModal', () => ({
  DeleteServerModal: ({ serverName, onConfirm, error }: {
    serverName: string;
    onConfirm: (name: string) => void;
    error?: string | null;
  }) => (
    <div data-testid="delete-modal">
      <button onClick={() => onConfirm(serverName)}>confirm-delete</button>
      {error && <p data-testid="delete-error">{error}</p>}
    </div>
  ),
}));
vi.mock('../components/BanModal', () => ({ BanModal: () => null }));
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

let deleteServer: ReturnType<typeof vi.fn>;

beforeEach(() => {
  deleteServer = vi.fn();
  (window as any).server = {
    getServerInfo: vi.fn().mockResolvedValue({ version: 'abc', serverId: SERVER_ID }),
    cloud: {
      getServerInfo: vi.fn().mockResolvedValue({
        success: true,
        server: { id: SERVER_ID, name: 'Test Server', region: 'iad', tier: 'shared-4x-4gb', provider: 'fly' },
      }),
      getAuthState: vi.fn().mockResolvedValue(null),
      deleteServer,
    },
  };
  useServerStore.setState({
    cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    currentServerId: SERVER_ID,
  } as any);
  useConnectionStore.setState({ serverId: SERVER_ID, serverName: 'Test Server', isLocalDev: false, myPermissions: null } as any);
  useAppStore.setState({ latestServerVersion: 'abc', serverSettingsTab: null } as any);
  useServerStatusStore.setState({ serverVersion: 'abc' } as any);
});

afterEach(() => {
  cleanup();
  delete (window as any).server;
});

async function flush() {
  await act(async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); });
}

async function confirmDelete() {
  render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}/settings`]}>
      <Routes>
        <Route path="/server/:serverId/settings" element={<ServerSettings />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>,
  );
  await flush();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'deleteServer' })); });
  await act(async () => { fireEvent.click(screen.getByText('confirm-delete')); });
  await flush();
}

// What the real bridge (serverApi.deleteServer) resolves with — it never rejects.
const BUSY_DELETE = {
  success: false,
  code: 'server_busy',
  busyOp: 'delete',
  error: 'Another operation (delete) is in progress on this server. Please try again once it completes.',
};
const QUARANTINED = {
  success: false,
  code: 'server_busy',
  busyOp: null,
  error: 'This workspace is paused and needs attention from our team. It will not recover on its own — please contact support.',
};

describe('Delete Server modal error', () => {
  it('names the operation holding the server — localised from busyOp, not the English prose', async () => {
    deleteServer.mockResolvedValue(BUSY_DELETE);

    await confirmDelete();

    expect(deleteServer).toHaveBeenCalledWith(SERVER_ID, 'Test Server');
    expect(screen.getByTestId('delete-error').textContent).toBe('serverBusy_delete');
  });

  it('tells the owner of a quarantined workspace to contact support, not to try again', async () => {
    deleteServer.mockResolvedValue(QUARANTINED);

    await confirmDelete();

    expect(screen.getByTestId('delete-error').textContent).toBe('serverQuarantinedHint');
  });

  it.each([
    ['a network failure', 'TypeError: Failed to fetch'],
    ['a gateway error with no JSON body', 'HTTP 504'],
  ])('shows the generic message for %s — never the raw transport text', async (_label, error) => {
    deleteServer.mockResolvedValue({ success: false, error });

    await confirmDelete();

    expect(screen.getByTestId('delete-error').textContent).toBe('failedToDeleteServer');
  });
});
