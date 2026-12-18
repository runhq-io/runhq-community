import { afterEach, describe, expect, it } from 'vitest';
import { isSignedConnection, workspaceConnection } from './workspaceConnection';

const fake = (over: Record<string, unknown>) => ({
  serverUrl: 'http://hq.local',
  buildUrl: (p: string) => `http://hq.local${p}`,
  getHeaders: (ct?: string) => ({ 'X-RunHQ-CSRF': 'c', ...(ct ? { 'Content-Type': ct } : {}) }),
  ...over,
});

function install(connection: unknown): void {
  (globalThis as { window?: unknown }).window = { server: { connection } };
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe('workspaceConnection', () => {
  it('is the connection when it has a session with no token (Community’s cookie)', () => {
    install(fake({ getToken: () => '', hasSession: () => true }));
    const c = workspaceConnection();
    expect(c).not.toBeNull();
    expect(c!.buildUrl('/api/x')).toBe('http://hq.local/api/x');
    expect(c!.getHeaders('application/json')).toEqual({ 'X-RunHQ-CSRF': 'c', 'Content-Type': 'application/json' });
  });

  it('is null without a session or an address', () => {
    install(fake({ hasSession: () => false }));
    expect(workspaceConnection()).toBeNull();
    install(fake({ serverUrl: null, hasSession: () => true }));
    expect(workspaceConnection()).toBeNull();
    install(undefined);
    expect(workspaceConnection()).toBeNull();
  });

  it('falls back to the token on a bridge that predates hasSession', () => {
    expect(isSignedConnection(fake({ getToken: () => 'tok' }))).toBe(true);
    expect(isSignedConnection(fake({ getToken: () => null }))).toBe(false);
  });
});
