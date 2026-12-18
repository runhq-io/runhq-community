/**
 * Client API + console origins.
 *
 * Single source for values that were briefly (and wrongly) imported from
 * @runhq/ui — which is platform-agnostic and must not read web env. The cloud
 * web app feeds these same values into platform().env (lib/webPlatformEnv.ts):
 * empty string in dev so requests resolve relative through Vite's proxy, and
 * the absolute VITE_* origins in prod.
 *
 * Read from import.meta.env (not platform().env) so they're safe at module
 * scope: platform() is configured asynchronously (platformReady) and is not
 * yet available while these modules first evaluate.
 */
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';

// Community has no cloud API or console: both stay empty (edition/community/webPlatformEnv.ts).
export const API_URL = IS_COMMUNITY || import.meta.env.DEV ? '' : (import.meta.env.VITE_API_URL ?? '');
export const CONSOLE_URL = IS_COMMUNITY || import.meta.env.DEV ? '' : (import.meta.env.VITE_CONSOLE_URL ?? '');
