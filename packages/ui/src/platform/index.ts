export interface Storage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface SecureStorage extends Storage {
  /**
   * True only on platforms with OS-backed secure storage (mobile Keychain/
   * Keystore). The web adapter is localStorage and reports `false` — callers
   * must not assume a stored value is safe from XSS.
   */
  readonly isSecure: boolean;
}

export interface Env {
  readonly apiUrl: string;
  readonly consoleUrl: string;
  readonly isDev: boolean;
  /**
   * The OAuth client id THIS app is registered as — the `client_id` it sends
   * on every /oauth/authorize and /oauth/token call, INCLUDING refresh
   * rotations. Per platform: the web SPA's constant
   * (`client/src/lib/webOAuthClientId.ts`, seeded by the RunHQ cloud API) or
   * the mobile app's row (Expo `Constants.expoConfig.extra.oauthClientId`).
   *
   * One field, not one per platform: a refresh token is bound server-side to
   * the client that issued it, so the refresh grant must present the SAME id
   * the app logged in with. (A web-specific field here once made mobile refresh
   * with the web id — every mobile session died at its first rotation.)
   * `undefined` when not yet configured (dev) — consumers must surface a clear
   * error before initiating OAuth.
   */
  readonly oauthClientId?: string;
}

export interface Navigator {
  open(url: string): Promise<void>;
  currentUrl(): string;
  origin(): string;
}

export interface Timing {
  now(): number;
  scheduleFrame(cb: () => void): { cancel: () => void };
}

export interface PlatformAdapters {
  storage: Storage;
  secureStorage: SecureStorage;
  env: Env;
  navigator: Navigator;
  timing: Timing;
}

let _platform: PlatformAdapters | null = null;

export function configurePlatform(adapters: PlatformAdapters): void {
  if (_platform) throw new Error('Platform already configured; call configurePlatform exactly once at boot');
  _platform = adapters;
}

export function platform(): PlatformAdapters {
  if (!_platform) throw new Error('Platform not configured; call configurePlatform() at app entry');
  return _platform;
}
