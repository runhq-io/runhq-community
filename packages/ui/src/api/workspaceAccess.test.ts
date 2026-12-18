import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerWorkspaceAccess, resetWorkspaceAccessForTests, workspaceAccess } from './workspaceAccess';

afterEach(() => resetWorkspaceAccessForTests());

describe('workspaceAccess', () => {
  it('reaches a workspace directly when no edition registered a gate', async () => {
    const access = workspaceAccess();
    await expect(access.prepare('srv_1')).resolves.toBeUndefined();
    expect(() => access.forget('srv_1')).not.toThrow();
    expect(access.authorize('https://ws.example.test/api/x?a=1')).toBe('https://ws.example.test/api/x?a=1');
  });

  it("goes through the edition's gate once one is registered", async () => {
    const gate = {
      prepare: vi.fn(async () => 'ready'),
      forget: vi.fn(),
      authorize: vi.fn((url: string) => `${url}&t=1`),
    };
    registerWorkspaceAccess(gate);
    await workspaceAccess().prepare('srv_1');
    workspaceAccess().forget('srv_1');
    expect(workspaceAccess().authorize('https://ws.example.test/?a=1')).toBe('https://ws.example.test/?a=1&t=1');
    expect(gate.prepare).toHaveBeenCalledWith('srv_1');
    expect(gate.forget).toHaveBeenCalledWith('srv_1');
  });
});
