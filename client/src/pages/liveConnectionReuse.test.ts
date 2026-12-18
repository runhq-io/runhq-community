import { describe, it, expect } from 'vitest';
import { shouldReuseLiveConnection } from './liveConnectionReuse';

describe('shouldReuseLiveConnection', () => {
  it('reuses when the live socket is already bound to the routed server', () => {
    expect(shouldReuseLiveConnection({ connected: true, serverId: 'ws_a' }, 'ws_a')).toBe(true);
  });

  it('does NOT reuse on a genuine A→B switch (store still on A, route now B)', () => {
    // The case that makes teardown correct: connected, but to a DIFFERENT
    // server. Reusing here would show server A's data under server B.
    expect(shouldReuseLiveConnection({ connected: true, serverId: 'ws_a' }, 'ws_b')).toBe(false);
  });

  it('does NOT reuse when the socket is not connected (cold load / mid-reconnect)', () => {
    expect(shouldReuseLiveConnection({ connected: false, serverId: 'ws_a' }, 'ws_a')).toBe(false);
    expect(shouldReuseLiveConnection({ connected: false, serverId: null }, 'ws_a')).toBe(false);
  });

  it('does NOT reuse when the store has no bound server yet', () => {
    expect(shouldReuseLiveConnection({ connected: true, serverId: null }, 'ws_a')).toBe(false);
  });

  it('does NOT reuse when the route serverId is missing', () => {
    expect(shouldReuseLiveConnection({ connected: true, serverId: 'ws_a' }, undefined)).toBe(false);
  });
});
