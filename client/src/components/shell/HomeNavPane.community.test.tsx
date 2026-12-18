// @vitest-environment jsdom
/**
 * The Community build's Home nav lists the account pages its local account has
 * (LocalAccountSettings) — no billing, usage, computers — and does not speak of
 * "all your servers": there is one.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => `settings.${key}` }),
}));
vi.mock('@runhq/ui/edition/edition', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui/edition/edition')>()),
  IS_COMMUNITY: true,
  EDITION: 'community',
}));

import { HomeNavPane } from './HomeNavPane';
import { COMMUNITY_ACCOUNT_SETTINGS_SECTIONS, OFFERED_ACCOUNT_SETTINGS_SECTIONS } from '../../pages/accountSettingsSections';

describe('HomeNavPane (Community)', () => {
  it('offers the local account’s pages only', () => {
    expect(OFFERED_ACCOUNT_SETTINGS_SECTIONS).toEqual(COMMUNITY_ACCOUNT_SETTINGS_SECTIONS);
    render(<HomeNavPane serverId="s1" section="dashboard" onSelect={vi.fn()} />);
    const labels = screen.getAllByRole('link').map((a) => a.textContent);
    expect(labels.slice(2)).toEqual(['settings.account', 'settings.security', 'settings.appearance', 'settings.about']);
    for (const cloudOnly of ['billing', 'usage', 'computers', 'remoteBrowser', 'browser', 'voice', 'notifications']) {
      expect(screen.queryByText(`settings.${cloudOnly}`)).toBeNull();
    }
    expect(screen.queryByText('All your servers')).toBeNull();
  });
});
