import { describe, it, expect } from 'vitest';
import { AllowlistProxy } from './AllowlistProxy.js';

describe('AllowlistProxy.isAllowed', () => {
  const p = new AllowlistProxy({ allow: ['registry.npmjs.org', '*.stripe.com'] });
  it('allows exact host', () => expect(p.isAllowed('registry.npmjs.org')).toBe(true));
  it('allows wildcard subdomain', () => expect(p.isAllowed('api.stripe.com')).toBe(true));
  it('denies wildcard apex mismatch', () => expect(p.isAllowed('stripe.com.evil.test')).toBe(false));
  it('denies unlisted host (default deny)', () => expect(p.isAllowed('production-db.internal')).toBe(false));
  it('denies when allowlist empty', () => expect(new AllowlistProxy({ allow: [] }).isAllowed('anything')).toBe(false));
  // *.stripe.com must NOT match the bare apex (spec requirement).
  it('denies wildcard rule matching bare apex (stripe.com)', () =>
    expect(p.isAllowed('stripe.com')).toBe(false));
  // *.stripe.com must NOT match evilstripe.com — dot boundary is required.
  it('denies wildcard rule with no dot boundary (evilstripe.com)', () =>
    expect(p.isAllowed('evilstripe.com')).toBe(false));
});
