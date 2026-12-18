// @vitest-environment jsdom
/**
 * An app banner takes its own row above the page (App.tsx's banner row) and never floats over the shell. Found
 * driving RunHQ desktop: a `fixed` banner under the title bar covered the rail's Home square and the server header
 * while it was up.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { AppBanner } from './AppBanner';

/** The edition's app shell, and the pages it puts in its page area. */
const APP = IS_COMMUNITY ? 'edition/community/CommunityApp.tsx' : 'App.tsx';
const PAGES = IS_COMMUNITY
  ? ['components/Layout.tsx', 'components/ServerHomeView.tsx', 'edition/community/LocalAccountSettings.tsx', 'edition/community/LocalAuthPages.tsx']
  : ['components/Layout.tsx', 'pages/WelcomePage.tsx', 'components/ServerHomeView.tsx'];

afterEach(cleanup);

describe('AppBanner', () => {
  it('is in the flow (a row of its own), not positioned over the page', () => {
    render(<AppBanner role="status" tone="warn">Something</AppBanner>);
    const banner = screen.getByTestId('app-banner');
    expect(banner.className).not.toMatch(/\b(fixed|absolute|sticky)\b/);
    expect(banner.className).toContain('shrink-0');
  });

  it('the app gives the page only the height the banner row leaves: no page claims the whole viewport', () => {
    const src = (p: string) => readFileSync(path.resolve(__dirname, '..', p), 'utf8');
    // The app column: banner row, then the page area, which takes the rest.
    expect(src(APP)).toMatch(/className="h-viewport flex flex-col[^"]*"/);
    expect(src(APP)).toMatch(/data-testid="app-page" className="relative min-h-0 flex-1/);
    // Shell pages fill the page area: a viewport-tall page would run under a banner, off the bottom of the window.
    for (const page of [...PAGES, APP]) {
      expect(src(page).replace(/className="h-viewport flex flex-col/, ''), page).not.toMatch(/\bh-(screen|viewport)\b/);
    }
  });
});
