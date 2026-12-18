/**
 * The Community build (`__RUNHQ_EDITION__ = 'community'`): no plans, nothing
 * sold, and every missing capability answered by RunHQ cloud's sign-up.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let purchases: typeof import('./purchases');
let authed: typeof import('../lib/authedFetch');

beforeAll(async () => {
  vi.stubGlobal('__RUNHQ_EDITION__', 'community');
  vi.resetModules();
  purchases = await import('./purchases');
  authed = await import('../lib/authedFetch');
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('Community capabilities', () => {
  it('sells nothing', () => {
    expect(purchases.purchasesInApp()).toBe(false);
  });

  it('is its own fixed set, with or without a plan answer: local accounts are its team', () => {
    expect([...purchases.capabilitiesOf(null)!].sort()).toEqual(['serverAi', 'team']);
    expect(purchases.missingCapability(purchases.capabilitiesOf(undefined), 'cloudServers')).toBe(true);
    expect(purchases.missingCapability(purchases.capabilitiesOf(null), 'widget')).toBe(true);
    expect(purchases.missingCapability(purchases.capabilitiesOf(null), 'paidModules')).toBe(true);
  });

  it('keeps the workspace’s own AI state', () => {
    expect(purchases.capabilitiesOf(null, [])!.has('serverAi')).toBe(false);
    expect(purchases.capabilitiesOf(null, ['serverAi'])!.has('serverAi')).toBe(true);
  });

  it('offers RunHQ cloud for anything missing, to anyone', () => {
    expect(purchases.upgradeOffer(null, 'cloudServers')).toBe('runhq-cloud');
    expect(purchases.upgradeOfferForRefusal(false)).toBe('runhq-cloud');
    expect(purchases.upgradeOffer(null, 'team')).toBeNull();
  });
});

describe('authedFetch in Community', () => {
  it('answers 501 not_in_edition without sending anything anywhere', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await authed.authedFetch('/api/servers');
    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ code: authed.NOT_IN_EDITION });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
