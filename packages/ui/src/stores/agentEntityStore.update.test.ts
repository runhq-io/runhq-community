/**
 * updateEntity must not swallow a refused update. Its callers say "Saved" once
 * it resolves; when it ate a 403 (no manage_agent), a settings page showed a change
 * the workspace had refused (an agent shown switched on that the workspace
 * still had off).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAgentEntityStore } from './agentEntityStore';

const agent = { id: 'ae_1', serverId: 'srv_1', name: 'Coder', description: null } as never;

afterEach(() => {
  useAgentEntityStore.getState().hydrateEntities([]);
  delete (globalThis as { window?: unknown }).window;
});

function stubServer(update: (id: string, data: unknown) => Promise<unknown>) {
  (globalThis as { window?: unknown }).window = { server: { agentEntities: { update } } };
}

describe('agentEntityStore.updateEntity', () => {
  it('rejects with the workspace\'s reason and leaves the stored agent as it was', async () => {
    useAgentEntityStore.getState().hydrateEntities([agent]);
    stubServer(vi.fn(async () => { throw new Error('Permission denied'); }));
    await expect(useAgentEntityStore.getState().updateEntity('ae_1', { description: 'Ships code' })).rejects.toThrow('Permission denied');
    expect(useAgentEntityStore.getState().entities.get('ae_1')?.description).toBe(null);
  });

  it('stores the saved agent on success', async () => {
    useAgentEntityStore.getState().hydrateEntities([agent]);
    stubServer(vi.fn(async () => ({ ...(agent as object), description: 'Ships code' })));
    await useAgentEntityStore.getState().updateEntity('ae_1', { description: 'Ships code' });
    expect(useAgentEntityStore.getState().entities.get('ae_1')?.description).toBe('Ships code');
  });
});
