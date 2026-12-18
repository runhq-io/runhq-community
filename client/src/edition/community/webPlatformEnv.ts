/**
 * Community's platform env, in place of the cloud's (client/build-config/
 * edition.ts maps `src/lib/webPlatformEnv.ts` here): no cloud API, no console
 * and no OAuth client — the workspace server is this page's origin and signs
 * people in itself (@runhq/ui edition/localAuth.ts).
 */
import type { Platform } from '@runhq/ui';

export const webPlatformEnv: Platform.Env = {
  apiUrl: '',
  consoleUrl: '',
  isDev: !!import.meta.env.DEV,
};
