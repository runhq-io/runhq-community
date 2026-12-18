// @vitest-environment jsdom
/**
 * The framed app is untrusted: anything it posts as `runhq:navigate` lands in
 * the pane's history, and "Open in new tab" hands the current entry to
 * window.open() from the APP's origin. A `javascript:` URL there runs as the
 * signed-in member (window.open of a javascript: URL executes in the new
 * window, which inherits the opener's origin). Only a web address the frame
 * could actually be on may enter the history.
 */
import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrowserPane } from './BrowserPane';
import { PreviewPanel } from './PreviewPanel';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeAll(async () => {
  // The app's own web adapter: "Open in new tab" goes through platform().navigator.open → window.open.
  const { configurePlatform, createWebPlatform } = await import('@runhq/ui');
  try {
    configurePlatform(createWebPlatform({ apiUrl: '', consoleUrl: '', isDev: true } as never));
  } catch {
    // Already configured in this module graph.
  }
});

afterEach(() => {
  cleanup();
  delete (window as any).server;
  vi.restoreAllMocks();
});

function installServerStub() {
  (window as any).server = {
    toProxyUrl: (u: string) => u,
    toLocalUrl: (u: string) => u,
    previewHealth: async () => false,
    connection: { onTokenRefreshed: () => () => {} },
    instance: { onClosed: () => () => {} },
    terminal: { onExit: () => () => {} },
  };
}

function postFromFrame(url: string) {
  const frame = document.querySelector('iframe')!;
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'runhq:navigate', url },
      source: frame.contentWindow,
    }));
  });
}

const PANES: Array<[string, () => React.ReactElement]> = [
  ['BrowserPane', () => (
    <BrowserPane entryId="e1" homeUrl="http://localhost:3000" channelId="p1" hasStartCommand={false}
      terminalSessionsRef={{ current: [] }} />
  )],
  ['PreviewPanel', () => <PreviewPanel previewUrl="http://localhost:3000" />],
];

describe.each(PANES)('%s — runhq:navigate from the framed app', (_name, pane) => {
  it.each([
    'javascript://%0Aopener.document.title=localStorage.oauth_access_token',
    'javascript:alert(document.domain)',
    'data:text/html,<script>alert(1)</script>',
  ])('never lets %s reach "Open in new tab"', (evil) => {
    installServerStub();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(pane());

    postFromFrame(evil);
    fireEvent.click(screen.getByTitle(/new tab|openInNewTab/i));

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toBe('http://localhost:3000');
  });

  it('still follows a page the frame moved to', () => {
    installServerStub();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(pane());

    postFromFrame('http://localhost:3000/settings?tab=2');
    fireEvent.click(screen.getByTitle(/new tab|openInNewTab/i));

    expect(open.mock.calls[0][0]).toBe('http://localhost:3000/settings?tab=2');
  });
});

describe('BrowserPane — a home URL from project settings', () => {
  it('never hands a javascript: home URL to "Open in new tab"', () => {
    installServerStub();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    render(
      <BrowserPane entryId="e1" homeUrl="javascript://%0Aalert(document.domain)" channelId="p1" hasStartCommand={false}
        terminalSessionsRef={{ current: [] }} />,
    );
    fireEvent.click(screen.getByTitle('openInNewTab'));
    expect(open).not.toHaveBeenCalled();
  });
});
