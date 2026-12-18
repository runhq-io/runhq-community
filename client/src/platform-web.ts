import { configurePlatform, createWebPlatform } from '@runhq/ui';
import { createElectronPlatform } from '@runhq/ui/platform/electron';
import { desktopBridge } from '@runhq/ui/platform/desktopBridge';
// The edition's: the cloud API, console and OAuth client, or (Community) none of them.
import { webPlatformEnv as env } from './lib/webPlatformEnv';

/**
 * Resolves once the platform abstraction is configured. Inside RunHQ desktop
 * (apps/desktop, Electron) the preload has put `window.runhqDesktop` on the
 * page before this bundle runs, so detection is a runtime check and the SAME
 * client bundle ships to the web (Cloudflare Pages) and to the desktop app.
 * main.tsx awaits this before bootstrapAuth() / rendering, so stores never
 * observe an unconfigured platform.
 */
export const platformReady: Promise<void> = (async () => {
  const bridge = desktopBridge();
  if (bridge) {
    configurePlatform(await createElectronPlatform(env, bridge));
  } else {
    configurePlatform(createWebPlatform(env));
  }
})();
