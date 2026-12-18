import { describe, expect, it } from 'vitest';
import { CLOUD_ONLY_ROUTES, COMMUNITY_ROUTES } from './routes';

const paths = COMMUNITY_ROUTES.map((r) => r.path);

describe('the Community route manifest', () => {
  it('has the workspace, account settings and the local sign-in', () => {
    expect(paths).toEqual(expect.arrayContaining(['/', '/server/:serverId/*', '/settings', '/setup', '/login', '/invite/accept', '*']));
  });

  it('has none of RunHQ cloud’s pages', () => {
    for (const p of CLOUD_ONLY_ROUTES) expect(paths).not.toContain(p);
    for (const p of ['/welcome', '/billing/success', '/oauth/callback', '/mfa-verify', '/preview-gateway', '/tests', '/join/:code']) {
      expect(CLOUD_ONLY_ROUTES).toContain(p);
    }
  });

  it('puts the workspace and settings behind the local sign-in, and the sign-in pages in front of it', () => {
    const signedIn = (p: string) => COMMUNITY_ROUTES.find((r) => r.path === p)!.signedIn;
    expect(signedIn('/')).toBe(true);
    expect(signedIn('/server/:serverId/*')).toBe(true);
    expect(signedIn('/settings')).toBe(true);
    expect(signedIn('/login')).toBe(false);
    expect(signedIn('/setup')).toBe(false);
    expect(signedIn('/invite/accept')).toBe(false);
  });
});
