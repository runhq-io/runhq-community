/**
 * Opening a preview in this browser: at once where the address carries its own
 * credential (the cloud), after a sign-in ticket where it cannot (Community).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { previewSignInRequired, toSignedInProxyUrl, withPreviewUrl } from './proxyUrl';

function installBridge(bridge: Record<string, unknown>) {
  vi.stubGlobal('window', { server: bridge });
}

afterEach(() => vi.unstubAllGlobals());

describe('withPreviewUrl', () => {
  it('the cloud: hands over toProxyUrl’s address synchronously (a click’s window.open stays in the click)', () => {
    const toSignedInProxyUrl = vi.fn();
    installBridge({ toProxyUrl: (u: string) => `https://p/${u}`, previewSignInRequired: () => false, toSignedInProxyUrl });
    const use = vi.fn();
    withPreviewUrl('5173', use);
    expect(use).toHaveBeenCalledWith('https://p/5173');
    expect(toSignedInProxyUrl).not.toHaveBeenCalled();
    expect(previewSignInRequired()).toBe(false);
  });

  it('Community: hands over the signed-in address once the ticket is there', async () => {
    installBridge({
      toProxyUrl: (u: string) => `http://5173-local.localhost:3001/${u}`,
      previewSignInRequired: () => true,
      toSignedInProxyUrl: async () => 'http://5173-local.localhost:3001/?__runhq_preview_ticket=t',
    });
    const use = vi.fn();
    withPreviewUrl('5173', use);
    expect(use).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(use).toHaveBeenCalledWith('http://5173-local.localhost:3001/?__runhq_preview_ticket=t'));
    expect(await toSignedInProxyUrl('5173')).toBe('http://5173-local.localhost:3001/?__runhq_preview_ticket=t');
  });

  it('no bridge (tests, a renderer before boot): the address as given', async () => {
    const use = vi.fn();
    withPreviewUrl('http://localhost:5173', use);
    expect(use).toHaveBeenCalledWith('http://localhost:5173');
    expect(await toSignedInProxyUrl('http://localhost:5173')).toBe('http://localhost:5173');
  });
});
