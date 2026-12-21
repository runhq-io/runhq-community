/**
 * The web client's build target (vite.config.ts BUILD_TARGET) covers the oldest
 * runtime that loads it: the RunHQ iOS app's WebView, which is the iPhone's own
 * Safari — iOS 15.1 and up (apps/mobile, Expo SDK 54). A bundle built for a newer
 * Safari can use syntax iOS 15 cannot parse, and the app shows a blank pane.
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfigFromFile } from 'vite';

describe('the web client build target', () => {
  it('reaches Safari 15 (the iOS app WebView) and is set, not left to Vite\'s default', async () => {
    const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.resolve(__dirname, '../../vite.config.ts'));
    const target = loaded?.config.build?.target;
    expect(Array.isArray(target)).toBe(true);
    const safari = (target as string[]).find((t) => t.startsWith('safari'));
    expect(safari).toBeDefined();
    expect(Number(safari!.slice('safari'.length))).toBeLessThanOrEqual(15);
  });
});
