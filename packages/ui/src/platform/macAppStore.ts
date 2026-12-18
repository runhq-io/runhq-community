/**
 * Whether this is RunHQ desktop's Mac App Store build:
 * the one bridge that carries `appStore`.
 * App Review's rules for that build differ from every other platform's:
 * nothing is bought in it (platform/purchases.ts), and an account is asked for
 * only where a feature needs one (guideline 5.1.1(v)).
 */
import { desktopBridge } from './desktopBridge';

export function isMacAppStoreBuild(): boolean {
  return !!desktopBridge()?.appStore;
}
