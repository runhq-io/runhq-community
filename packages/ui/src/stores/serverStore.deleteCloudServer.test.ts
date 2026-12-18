/**
 * TDD regression for deleteCloudServer — it must call the cloud API before
 * mutating local state, mirroring renameCloudServer's contract.
 *
 * Root cause: the original implementation only mutated the in-memory
 * `cloudServers` map and never called `window.server.cloud.deleteServer`,
 * so the Fly machine / volume was never destroyed.
 *
 * Spec:
 *   1. Calls `window.server.cloud.deleteServer(serverId, workspaceName)`.
 *   2. On `{ success: true }`: removes server from local state.
 *   3. On `{ success: false, timedOut: true }`: deletion is finishing in the
 *      background — still removes server from local state (treat as success).
 *   4. On hard failure `{ success: false, error }`: does NOT remove server
 *      from local state and throws.
 *   5. When the bridge method is undefined (non-connected env): preserves the
 *      original optimistic-remove behaviour (back-compat, no throw).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useServerStore } from './serverStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SERVER_A = { id: 'srv_a', name: 'Alpha' };
const SERVER_B = { id: 'srv_b', name: 'Beta' };

/** Seed the store with two servers, server A selected as current. */
const seedStore = () => {
  const map = new Map([
    [SERVER_A.id, SERVER_A],
    [SERVER_B.id, SERVER_B],
  ]);
  useServerStore.setState({
    cloudServers: map,
    currentServerId: SERVER_A.id,
    isLoading: false,
    error: null,
    serverLimits: null,
  });
};

/** Install a mock `window.server.cloud.deleteServer` and return the mock fn. */
const installDeleteMock = (returnValue: { success: boolean; error?: string; timedOut?: boolean }) => {
  const fn = vi.fn().mockResolvedValue(returnValue);
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = {
    cloud: { deleteServer: fn },
  };
  return fn;
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('serverStore.deleteCloudServer', () => {
  beforeEach(() => {
    seedStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).window?.server;
  });

  it('calls window.server.cloud.deleteServer with the correct serverId', async () => {
    const mock = installDeleteMock({ success: true });
    await useServerStore.getState().deleteCloudServer(SERVER_A.id, SERVER_A.name);
    expect(mock).toHaveBeenCalledOnce();
    expect(mock).toHaveBeenCalledWith(SERVER_A.id, SERVER_A.name);
  });

  it('removes the server from cloudServers on { success: true }', async () => {
    installDeleteMock({ success: true });
    await useServerStore.getState().deleteCloudServer(SERVER_A.id, SERVER_A.name);
    const state = useServerStore.getState();
    expect(state.cloudServers.has(SERVER_A.id)).toBe(false);
    // Remaining server is untouched
    expect(state.cloudServers.has(SERVER_B.id)).toBe(true);
  });

  it('re-selects another server when deleted server was current (success path)', async () => {
    installDeleteMock({ success: true });
    await useServerStore.getState().deleteCloudServer(SERVER_A.id, SERVER_A.name);
    const state = useServerStore.getState();
    // currentServerId must no longer point at the deleted server
    expect(state.currentServerId).not.toBe(SERVER_A.id);
    // Should now point at the remaining server
    expect(state.currentServerId).toBe(SERVER_B.id);
  });

  it('sets currentServerId to null when the last server is deleted', async () => {
    // Reduce to only SERVER_A (the current server)
    useServerStore.setState({ cloudServers: new Map([[SERVER_A.id, SERVER_A]]), currentServerId: SERVER_A.id });
    installDeleteMock({ success: true });
    await useServerStore.getState().deleteCloudServer(SERVER_A.id, SERVER_A.name);
    const state = useServerStore.getState();
    expect(state.cloudServers.size).toBe(0);
    expect(state.currentServerId).toBeNull();
  });

  it('removes server on { success: false, timedOut: true } (deletion finishing in background)', async () => {
    installDeleteMock({ success: false, timedOut: true });
    // Must NOT throw even though success is false
    await expect(
      useServerStore.getState().deleteCloudServer(SERVER_A.id, SERVER_A.name)
    ).resolves.toBeUndefined();
    // Server is gone from local state
    expect(useServerStore.getState().cloudServers.has(SERVER_A.id)).toBe(false);
  });

  it('does NOT remove server and throws on hard failure { success: false, error }', async () => {
    installDeleteMock({ success: false, error: 'nope' });
    await expect(
      useServerStore.getState().deleteCloudServer(SERVER_A.id, SERVER_A.name)
    ).rejects.toThrow('nope');
    // Local state must be untouched
    const state = useServerStore.getState();
    expect(state.cloudServers.has(SERVER_A.id)).toBe(true);
    expect(state.currentServerId).toBe(SERVER_A.id);
  });

  it('removes server locally and does not throw when bridge is absent (back-compat)', async () => {
    // window.server.cloud.deleteServer is undefined — no bridge installed
    (globalThis as any).window = (globalThis as any).window ?? {};
    (globalThis as any).window.server = { cloud: {} }; // deleteServer absent

    await expect(
      useServerStore.getState().deleteCloudServer(SERVER_A.id, SERVER_A.name)
    ).resolves.toBeUndefined();
    expect(useServerStore.getState().cloudServers.has(SERVER_A.id)).toBe(false);
  });
});
