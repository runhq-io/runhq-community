// @vitest-environment jsdom
/**
 * Previews in a browser whose session no page can read (RunHQ Community): the
 * preview panes load each address with a single-use sign-in ticket instead of
 * a token, starting empty until it is there; a slower ticket for an earlier
 * address never overwrites a later one; "Open in new tab" opens the signed-in
 * address too. In the cloud the frame starts on its address at once.
 */
import React from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { BrowserPane } from './BrowserPane';
import { PreviewPanel } from './PreviewPanel';
import { loadPreviewFrame } from '../utils/proxyUrl';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeAll(async () => {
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

const ORIGIN = 'http://3000-local.localhost:3001';

/** A Community bridge: plain loopback addresses, and tickets handed out in order (`release` resolves the oldest). */
function installCommunityBridge() {
  const pending: Array<() => void> = [];
  let n = 0;
  (window as any).server = {
    toProxyUrl: (u: string) => u.replace('http://localhost:3000', ORIGIN),
    previewSignInRequired: () => true,
    toSignedInProxyUrl: (u: string) => {
      const ticket = `t${++n}`;
      return new Promise<string>((resolve) => pending.push(() => resolve(`${u.replace('http://localhost:3000', ORIGIN)}?__runhq_preview_ticket=${ticket}`)));
    },
    toLocalUrl: (u: string) => u,
    previewHealth: async () => false,
    connection: { onTokenRefreshed: () => () => {} },
    instance: { onClosed: () => () => {} },
    terminal: { onExit: () => () => {} },
  };
  return { release: async () => { await act(async () => { pending.shift()?.(); }); }, pending };
}

const PANES: Array<[string, () => React.ReactElement]> = [
  ['BrowserPane', () => (
    <BrowserPane entryId="e1" homeUrl="http://localhost:3000" channelId="p1" hasStartCommand={false}
      terminalSessionsRef={{ current: [] }} />
  )],
  ['PreviewPanel', () => <PreviewPanel previewUrl="http://localhost:3000" />],
];

describe.each(PANES)('%s in Community', (_name, pane) => {
  it('starts empty and loads the preview signed in, once the ticket is there', async () => {
    const bridge = installCommunityBridge();
    render(pane());
    const frame = document.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBeNull();
    expect(bridge.pending).toHaveLength(1);
    await bridge.release();
    expect(frame.getAttribute('src')).toBe(`${ORIGIN}?__runhq_preview_ticket=t1`);
  });

  it('opens a new tab on the signed-in address', async () => {
    const bridge = installCommunityBridge();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(pane());
    await bridge.release();
    act(() => screen.getByTitle(/^(open in new tab|openInNewTab)$/i).click());
    await bridge.release();
    expect(open).toHaveBeenCalledWith(`${ORIGIN}?__runhq_preview_ticket=t2`);
  });
});

describe('loadPreviewFrame', () => {
  it('the latest load wins, whichever ticket arrives first', async () => {
    const bridge = installCommunityBridge();
    const frame = document.createElement('iframe');
    loadPreviewFrame(frame, 'http://localhost:3000/a');
    loadPreviewFrame(frame, 'http://localhost:3000/b');
    // The later one's ticket first, then the earlier one's: the frame stays on /b.
    const [first, second] = bridge.pending.splice(0, 2);
    await act(async () => second());
    await act(async () => first());
    expect(frame.getAttribute('src')).toBe(`${ORIGIN}/b?__runhq_preview_ticket=t2`);
  });

  it('the cloud: sets the address at once, with no ticket', () => {
    (window as any).server = { toProxyUrl: (u: string) => `https://3000-m.preview.example.com/?token=jwt&u=${u}`, previewSignInRequired: () => false };
    const frame = document.createElement('iframe');
    loadPreviewFrame(frame, 'x');
    expect(frame.getAttribute('src')).toBe('https://3000-m.preview.example.com/?token=jwt&u=x');
  });
});
