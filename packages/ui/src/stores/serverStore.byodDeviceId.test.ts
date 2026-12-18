/**
 * The cloud API names, on the owner's own rows, the RunHQ desktop install a retired "This computer" workspace is.
 * The list keeps it, so the desktop can move that workspace onto its computer.
 */
import { describe, it, expect } from 'vitest';
import { useServerStore } from './serverStore';

describe('serverStore — a This computer workspace\'s device id', () => {
  it('is kept from the list, and absent when the API sends none', async () => {
    (globalThis as any).window = {
      server: {
        cloud: {
          getServers: async () => ({
            servers: [
              { id: 'mine', name: 'jeff-mbp', deploymentType: 'byod', byodDeviceId: '0e00001a-0000-4000-8000-000000000000' },
              { id: 'pasted', name: 'box', deploymentType: 'byod', byodDeviceId: null },
            ],
            limits: null,
          }),
        },
      },
    };
    await useServerStore.getState().fetchCloudServers();
    expect(useServerStore.getState().cloudServers.get('mine')?.byodDeviceId).toBe('0e00001a-0000-4000-8000-000000000000');
    expect(useServerStore.getState().cloudServers.get('pasted')?.byodDeviceId ?? null).toBeNull();
  });
});
