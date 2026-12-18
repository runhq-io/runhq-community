/**
 * The cloud API names the member's computer a workspace runs on. The list keeps it, so the
 * rail, the offline notice and settings can say "On <computer>" and what its host last reported.
 */
import { describe, it, expect } from 'vitest';
import { useServerStore } from './serverStore';

describe('serverStore — the computer a workspace runs on', () => {
  it('is kept from the list, and null when the API sends none', async () => {
    const computer = { id: 'cmp_0123456789abcdef', name: 'Mac mini', online: true, containerState: 'running', bootStatus: 'loaded' };
    (globalThis as any).window = {
      server: {
        cloud: {
          getServers: async () => ({
            servers: [
              { id: 'on-computer', name: 'api', deploymentType: 'byod', computerId: computer.id, computer },
              { id: 'pasted', name: 'box', deploymentType: 'byod', computerId: null, computer: null },
              { id: 'older-api', name: 'cloud', deploymentType: 'remote' },
            ],
            limits: null,
          }),
        },
      },
    };
    await useServerStore.getState().fetchCloudServers();
    const servers = useServerStore.getState().cloudServers;
    expect(servers.get('on-computer')?.computer).toEqual(computer);
    expect(servers.get('pasted')?.computer).toBeNull();
    expect(servers.get('older-api')?.computer).toBeNull();
  });
});
