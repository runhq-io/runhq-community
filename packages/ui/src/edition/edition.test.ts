import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverEditionOf } from './edition';

/** A `/info` body as JSON: the server is another program, so the reader takes what it sends. */
const info = (body: Record<string, unknown>) => body as Parameters<typeof serverEditionOf>[0];

describe('EDITION', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('is the cloud wherever the build defines no edition (Metro, tests)', async () => {
    const mod = await import('./edition');
    expect(mod.EDITION).toBe('cloud');
    expect(mod.IS_COMMUNITY).toBe(false);
  });

  it('is Community when the build defines it so', async () => {
    vi.stubGlobal('__RUNHQ_EDITION__', 'community');
    vi.resetModules();
    const mod = await import('./edition');
    expect(mod.EDITION).toBe('community');
    expect(mod.IS_COMMUNITY).toBe(true);
  });

  it('is the cloud for any other value', async () => {
    vi.stubGlobal('__RUNHQ_EDITION__', 'enterprise');
    vi.resetModules();
    expect((await import('./edition')).EDITION).toBe('cloud');
  });
});

describe('serverEditionOf', () => {
  it('reads a Community server’s edition and capabilities', () => {
    const e = serverEditionOf(info({ serverId: 's', edition: 'community', capabilities: ['tickets', 'localAccounts', 'byoModel'] }));
    expect(e.edition).toBe('community');
    expect([...e.capabilities].sort()).toEqual(['byoModel', 'localAccounts', 'tickets']);
  });

  it('never lets a Community server switch on a cloud-only capability', () => {
    const e = serverEditionOf({ edition: 'community', capabilities: ['tickets', 'cloudServers', 'widget', 'hostedAi'] });
    expect([...e.capabilities]).toEqual(['tickets']);
  });

  it('drops names it does not know', () => {
    expect([...serverEditionOf(info({ edition: 'community', capabilities: ['tickets', 'teleport', 7] })).capabilities]).toEqual(['tickets']);
  });

  it('is a cloud server with no edition capabilities when the server predates editions', () => {
    const e = serverEditionOf(info({ serverId: 's', version: 'abc' }));
    expect(e.edition).toBe('cloud');
    expect(e.capabilities.size).toBe(0);
    expect(serverEditionOf(null).edition).toBe('cloud');
  });
});
