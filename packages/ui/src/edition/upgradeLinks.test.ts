import { describe, expect, it } from 'vitest';
import { UPGRADE_ENTRIES, UPGRADE_SIGNUP_URL, upgradeUrl } from './upgradeLinks';

describe('upgradeUrl', () => {
  it('is the sign-up page with the OSS campaign, the entry point and the version', () => {
    const url = new URL(upgradeUrl('add_server', 'v1.4.0'));
    expect(`${url.origin}${url.pathname}`).toBe(UPGRADE_SIGNUP_URL);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      utm_source: 'oss',
      utm_medium: 'app',
      utm_campaign: 'community',
      utm_content: 'add_server',
      utm_term: 'v1.4.0',
    });
  });

  it('leaves the version out when it is not known, rather than sending it empty', () => {
    for (const version of [undefined, null, '', '   ']) {
      const url = new URL(upgradeUrl('use_hosted', version));
      expect(url.searchParams.has('utm_term')).toBe(false);
      expect(url.searchParams.get('utm_content')).toBe('use_hosted');
    }
  });

  it('carries nothing but the campaign, the entry and the version (no install id, no user data)', () => {
    for (const entry of UPGRADE_ENTRIES) {
      const keys = [...new URL(upgradeUrl(entry, 'v1')).searchParams.keys()].sort();
      expect(keys).toEqual(['utm_campaign', 'utm_content', 'utm_medium', 'utm_source', 'utm_term']);
    }
  });

  it('names every upgrade entry point', () => {
    expect([...UPGRADE_ENTRIES].sort()).toEqual(
      ['add_server', 'inference_pool', 'invite_team', 'mobile_push', 'remote_server', 'sso', 'use_hosted'],
    );
  });

  it('escapes the version', () => {
    expect(new URL(upgradeUrl('sso', 'v1.0.0-3-gabc def&x=1')).searchParams.get('utm_term')).toBe('v1.0.0-3-gabc def&x=1');
  });
});
