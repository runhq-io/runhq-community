// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntitlementsAnswer, WorkspaceEntitlementsAnswer } from '../types/entitlements';
import { useAuthStore } from './authStore';
import { ENTITLEMENTS_STALE_MS, loadMyEntitlements, loadServerEntitlements, refreshEntitlements, resetEntitlementsForTests, useEntitlementsStore } from './entitlementsStore';

const FREE: EntitlementsAnswer = {
  planId: 'free', planName: 'Free', unlimited: false,
  entitlements: { cloudServers: false, computers: true, maxComputerWorkspaces: 3, maxMembers: 5, widget: 'none', hostedAi: false, paidModules: false, publicPorts: false },
};
const WS: WorkspaceEntitlementsAnswer = { ...FREE, serverId: 's1', isOwner: true, teamSize: 1 };

const getEntitlements = vi.fn<() => Promise<EntitlementsAnswer | null>>();
const getServerEntitlements = vi.fn<(id: string) => Promise<WorkspaceEntitlementsAnswer | null>>();

function signIn(id: string) {
  useAuthStore.setState({ user: { id, email: `${id}@x.io`, name: id } } as never);
}

beforeEach(() => {
  resetEntitlementsForTests();
  getEntitlements.mockReset().mockResolvedValue(FREE);
  getServerEntitlements.mockReset().mockResolvedValue(WS);
  (window as unknown as { server: unknown }).server = { billing: { getEntitlements, getServerEntitlements } };
  signIn('u1');
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { server?: unknown }).server;
});

describe('entitlementsStore', () => {
  it('reads once, shares an in-flight read, and holds a fresh answer', async () => {
    const [a, b] = await Promise.all([loadMyEntitlements(), loadMyEntitlements()]);
    expect(a).toEqual(FREE);
    expect(b).toEqual(FREE);
    await loadMyEntitlements();
    expect(getEntitlements).toHaveBeenCalledTimes(1);
    expect(useEntitlementsStore.getState().mine?.answer).toEqual(FREE);
  });

  it('re-reads when stale or forced', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await loadMyEntitlements();
    await loadMyEntitlements(true);
    expect(getEntitlements).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + ENTITLEMENTS_STALE_MS + 1);
    await loadMyEntitlements();
    expect(getEntitlements).toHaveBeenCalledTimes(3);
  });

  it('holds each workspace on its own, and refresh re-reads all held', async () => {
    await loadServerEntitlements('s1');
    await loadServerEntitlements('s2');
    expect(getServerEntitlements.mock.calls.map((c) => c[0])).toEqual(['s1', 's2']);
    await loadMyEntitlements();
    refreshEntitlements();
    await vi.waitFor(() => expect(getServerEntitlements).toHaveBeenCalledTimes(4));
    expect(getEntitlements).toHaveBeenCalledTimes(2);
  });

  it('a failure or an older API is null, not a throw', async () => {
    getEntitlements.mockRejectedValueOnce(new Error('down'));
    expect(await loadMyEntitlements()).toBeNull();
    (window as unknown as { server: unknown }).server = { billing: {} };
    expect(await loadServerEntitlements('s1')).toBeNull();
  });

  it("drops another account's answers on a sign-in as someone else", async () => {
    await loadMyEntitlements();
    signIn('u2');
    await loadServerEntitlements('s1');
    expect(useEntitlementsStore.getState().userId).toBe('u2');
    expect(useEntitlementsStore.getState().mine).toBeNull();
  });

  it("an answer that lands after the account changed is not kept", async () => {
    let resolve!: (a: EntitlementsAnswer) => void;
    getEntitlements.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const read = loadMyEntitlements();
    signIn('u2');
    resolve(FREE);
    await read;
    expect(useEntitlementsStore.getState().mine).toBeNull();
  });
});
