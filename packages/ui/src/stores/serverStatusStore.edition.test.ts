import { afterEach, describe, expect, it } from 'vitest';
import { useServerStatusStore } from './serverStatusStore';

const has = (cap: 'byoModel' | 'computers') => useServerStatusStore.getState().edition?.capabilities.has(cap) ?? false;

afterEach(() => useServerStatusStore.getState().reset());

describe('the server’s edition from /info', () => {
  it('is unknown until /info answers, and no capability is assumed', () => {
    expect(useServerStatusStore.getState().edition).toBeNull();
    expect(has('byoModel')).toBe(false);
  });

  it('follows the capabilities /info reports', () => {
    useServerStatusStore.getState().applyServerInfo({ version: 'v', edition: 'community', capabilities: ['tickets', 'byoModel'] });
    expect(has('byoModel')).toBe(true);
    expect(useServerStatusStore.getState().edition?.edition).toBe('community');
  });

  it('keeps what it knew when a probe fails, and forgets it on reset', () => {
    const store = useServerStatusStore.getState();
    store.applyServerInfo({ version: 'v', edition: 'cloud', capabilities: ['byoModel', 'computers'] });
    store.applyServerInfo(null);
    expect(useServerStatusStore.getState().edition?.capabilities.has('computers')).toBe(true);
    store.reset();
    expect(useServerStatusStore.getState().edition).toBeNull();
  });

  it('reads a server that predates editions as having none', () => {
    useServerStatusStore.getState().applyServerInfo({ version: 'v' });
    expect(useServerStatusStore.getState().edition).toEqual({ edition: 'cloud', capabilities: new Set() });
  });
});

describe('the server’s project folder from /info', () => {
  it('is what /info reports, and forgotten on reset', () => {
    useServerStatusStore.getState().applyServerInfo({ version: 'v', projectBaseDir: '/data/projects' });
    expect(useServerStatusStore.getState().projectBaseDir).toBe('/data/projects');
    useServerStatusStore.getState().reset();
    expect(useServerStatusStore.getState().projectBaseDir).toBeNull();
  });

  it('keeps what it knew when a probe fails', () => {
    useServerStatusStore.getState().applyServerInfo({ version: 'v', projectBaseDir: '/data/projects' });
    useServerStatusStore.getState().applyServerInfo(null);
    expect(useServerStatusStore.getState().projectBaseDir).toBe('/data/projects');
  });
});
