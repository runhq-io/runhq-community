// @vitest-environment jsdom
import { afterEach, describe, it, expect } from 'vitest';
import { canUpdateItself, checkForUpdate, downloadAndInstallUpdate, onUpdateCheckRequested, relaunchApp } from './updater';

// In the test environment there is no `window.runhqDesktop` bridge, so
// isDesktop() is false. Both functions must be safe no-ops that never import
// desktop API — this is the guarantee that keeps the shared client
// bundle working on the web.
describe('updater — web no-op safety', () => {
  it('checkForUpdate returns { available: false } on web', async () => {
    expect(await checkForUpdate()).toEqual({ available: false });
  });

  it('downloadAndInstallUpdate resolves without throwing on web', async () => {
    await expect(downloadAndInstallUpdate()).resolves.toBeUndefined();
  });

  it('downloadAndInstallUpdate does not invoke the progress callback on web', async () => {
    let called = false;
    await downloadAndInstallUpdate(() => {
      called = true;
    });
    expect(called).toBe(false);
  });

  it('relaunchApp resolves without throwing on web', async () => {
    await expect(relaunchApp()).resolves.toBeUndefined();
  });
});

// The Mac App Store build's bridge has no updater: the App Store updates it
// (apps/desktop scripts/build.mjs --mas).
describe('updater — Mac App Store build', () => {
  afterEach(() => { delete (window as { runhqDesktop?: unknown }).runhqDesktop; });

  it('does not update itself, so nothing offers a check', () => {
    (window as { runhqDesktop?: unknown }).runhqDesktop = { kind: 'electron' };
    expect(canUpdateItself()).toBe(false);
  });

  it('every call is a no-op, never a call into a missing updater', async () => {
    (window as { runhqDesktop?: unknown }).runhqDesktop = { kind: 'electron' };
    expect(await checkForUpdate()).toEqual({ available: false });
    await expect(downloadAndInstallUpdate()).resolves.toBeUndefined();
    await expect(relaunchApp()).resolves.toBeUndefined();
    const off = onUpdateCheckRequested(() => {});
    expect(off).toBeTypeOf('function');
    off();
  });

  it('the direct-download build does update itself', () => {
    (window as { runhqDesktop?: unknown }).runhqDesktop = { kind: 'electron', updater: { check: async () => ({ available: false }) } };
    expect(canUpdateItself()).toBe(true);
  });

  it('the web does not', () => {
    expect(canUpdateItself()).toBe(false);
  });
});
