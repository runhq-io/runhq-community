/**
 * The product map is what the assistant knows about where things are in
 * RunHQ. The regression: asked "how do I change the theme", it answered that
 * none of the RunHQ pages it knew about had a theme setting — the account
 * pages were one line ("Account, billing, usage, …") that never said what was
 * on them.
 */
import { describe, it, expect } from 'vitest';
import { ACCOUNT_SETTINGS_SECTIONS } from '@runhq/server-protocol';
import { PRODUCT_MAP, renderProductMap } from './productMap.js';

describe('PRODUCT_MAP: account settings', () => {
  it('says the theme is on Settings › Appearance', () => {
    const entry = PRODUCT_MAP.find((e) => /theme/i.test(e.task));
    expect(entry?.where).toContain('"settings/appearance"');
    expect(entry?.how).toMatch(/Appearance/);
  });

  it('sends the assistant to every account settings page', () => {
    const map = renderProductMap();
    for (const section of ACCOUNT_SETTINGS_SECTIONS) expect(map).toContain(`"settings/${section}"`);
  });
});
