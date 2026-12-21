/**
 * The contract between the RunHQ desktop app (apps/desktop, Electron) and the
 * web client running inside it. The desktop preload implements it on
 * `window.runhqDesktop`; the client reads it through `desktopBridge()`.
 *
 * Types only, plus one accessor and the words the desktop answers with: the
 * client stays the same bundle on the web, where `desktopBridge()` answers null.
 */

export interface DesktopNotificationTarget {
  server_id: string;
  channel_id: string | null;
  job_id: string | null;
  task_id: string | null;
}

export interface DesktopNotification {
  /** The notification's own id: every kept server view surfaces the same one, and the desktop shows it once. */
  id: string;
  title: string;
  body: string;
  /** The server's icon as a PNG data URL (client notificationIcons); absent shows only the app's own icon. */
  icon?: string;
  /** Where a click on it should take the member; null when it routes nowhere. */
  target: DesktopNotificationTarget | null;
}

export interface DesktopUpdateStatus {
  available: boolean;
  version?: string;
  /** Why updates are off in this build or on this machine, when they are. */
  disabledReason?: string;
}

export interface DesktopAppInfo {
  version: string;
  platform: string;
  arch: string;
  /**
   * The web app's origin (e.g. https://app.example.com), which links meant for someone
   * else are built on: the UI's own app://runhq opens nowhere outside this app.
   * Null in a build that was not given one; absent from desktop builds before
   * it was added.
   */
  webAppUrl?: string | null;
}

export type DesktopNotificationPermission = 'granted' | 'denied' | 'default';

/** What browser sign-in ended with: the session, or why not, in words the member can read. */
export type DesktopBrowserSignInResult =
  | { ok: true; session: { accessToken: string; refreshToken: string; expiresIn: number } }
  | { ok: false; reason: string };

/**
 * `installHost`'s own `detail`s, beside the host's status lines it passes on (`refused <code>`: the protocol's
 * HOST_REFUSAL_CODES; `not-set-up`, `unknown`): the join was malformed (`malformed_*`, `untrusted_image`), this
 * computer can't run the host (`unsupported_computer`), or Docker failed or the host said nothing in time.
 */
export const DESKTOP_INSTALL_DETAILS = [
  'malformed_code', 'malformed_api_url', 'untrusted_image', 'unsupported_computer',
  'pull_failed', 'docker_run_failed', 'host_gone', 'timeout',
] as const;
export type DesktopInstallDetail = (typeof DESKTOP_INSTALL_DETAILS)[number];

/**
 * This computer as a RunHQ computer: the desktop
 * runs the host agent here under Docker, as the install line does. The UI gets
 * a join code for `deviceId` from RunHQ and hands it to `installHost`.
 */
export interface DesktopComputerBridge {
  /**
   * This install's id (made once, kept by the app), the OS's own name of this
   * computer, its OS and architecture, whether Docker answers, and whether the
   * `runhq-host` container runs here (while Docker is down, a host this app
   * knows of is `stopped`).
   */
  device(): Promise<{
    deviceId: string; name: string; hostOs: 'Darwin'|'Linux'|'Windows'; arch: string;
    docker: 'ready' | 'not-running' | 'missing';
    host: 'running' | 'stopped' | 'absent';
  }>;
  /**
   * Pulls the image, replaces any `runhq-host` container (its volume stays) and
   * runs the host with `join` (the code only in Docker's environment), then
   * answers with the host's status line. `ok`: RunHQ's id for this computer
   * (`cmp_…`) and the name it keeps for it. `invalid`: the join was malformed, or
   * RunHQ refused it (`detail` is its refusal code, e.g. `expired_code`);
   * `other-account`: this computer's host belongs to another RunHQ account;
   * `failed`: Docker failed, or the host said nothing in time (`detail` says which).
   */
  installHost(join: { code: string; apiUrl: string; image: string }): Promise<
    { ok: true; computerId: string; name: string } |
    { ok: false; error: 'docker-missing'|'docker-not-running'|'other-account'|'invalid'|'failed'; detail?: string }>;
  /** Opens Docker Desktop. Rejects, with a sentence for the member, where it cannot (Linux: a system service). */
  openDocker(): Promise<void>;
}

export interface RunhqDesktopBridge {
  readonly kind: 'electron';
  storage: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };
  secureStorage: {
    isSecure(): Promise<boolean>;
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    remove(key: string): Promise<void>;
  };
  openExternal(url: string): Promise<void>;
  notifications: {
    permission(): Promise<DesktopNotificationPermission>;
    show(n: DesktopNotification): Promise<void>;
    onAction(handler: (target: DesktopNotificationTarget) => void): () => void;
  };
  /**
   * The app's own updater. Absent from the Mac App Store build, which the App
   * Store updates (apps/desktop scripts/build.mjs --mas): the UI then offers no
   * update check at all.
   */
  updater?: {
    check(): Promise<DesktopUpdateStatus>;
    downloadAndInstall(onProgress?: (fraction: number) => void): Promise<void>;
    relaunch(): Promise<void>;
    /**
     * Calls `handler` when the member picks "Check for Updates…" in the app
     * menu, including a pick made before the UI subscribed. Returns an unsubscribe.
     */
    onCheckRequested(handler: () => void): () => void;
  };
  appInfo(): Promise<DesktopAppInfo>;
  /**
   * Share links handed to the app (`io.runhq.desktop://job/<token>`, opened
   * from the member's browser): main brings the window up and the shown view
   * opens the in-app path (`/job/<token>`, `/task/<shortId>`).
   */
  links: {
    /** Calls `handler` with each path to open, including one sent before the UI subscribed. Returns an unsubscribe. */
    onOpen(handler: (path: string) => void): () => void;
  };
  /**
   * Present only in the Mac App Store build, where nothing is bought in the app
   * (App Store guideline 3.1.1; purchases happen on the website): the UI shows
   * no purchase path at all. Absent everywhere else, which keeps billing as it is.
   */
  appStore?: {
    /** Whether to show the "Manage plan" link to the website: only on the US App Store storefront; false when it is unknown. */
    managePlanLinkShown(): Promise<boolean>;
    /** Opens that page in the member's browser (never inside the app). Main checks the storefront again. */
    openManagePlan(): Promise<void>;
  };
  window: {
    /**
     * Paints the OS window controls (minimize, maximize, close) drawn over the
     * UI's title bar in these colours (`#rrggbb`). A no-op on macOS.
     */
    setTitleBarColors(colors: { background: string; symbol: string }): Promise<void>;
  };
  /**
   * The RunHQ window keeps each recently visited server loaded in its own view,
   * so switching back is instant (apps/desktop src/main/serverViews.ts).
   */
  servers: {
    /** Shows `serverId`: its kept view at once when it has one, else a new view that loads it. */
    show(serverId: string): Promise<void>;
    /** Whether this view is the one the window shows now. */
    isForeground(): Promise<boolean>;
    /** Calls `handler` when this view is shown (true) or sent to the background (false). Returns an unsubscribe. */
    onForegroundChange(handler: (foreground: boolean) => void): () => void;
    /** Calls `handler` with 1 on Ctrl+Tab and -1 on Ctrl+Shift+Tab, in the shown view. Returns an unsubscribe. */
    onCycle(handler: (direction: 1 | -1) => void): () => void;
    /** Signed out here: closes every other kept view (their sessions are gone too). */
    closeOthers(): Promise<void>;
    /**
     * This copy of the app has drawn its shell (server rail, title bar). A server
     * opened for the first time loads beneath the one on screen and is raised
     * when it says so, so the window never shows an app still starting.
     */
    shellReady(): Promise<void>;
    /** Calls `handler` with the server loading beneath this view, and null when none is. Returns an unsubscribe. */
    onPending(handler: (serverId: string | null) => void): () => void;
    onAssign?(handler: (serverId: string) => void): void;
  };
  /**
   * This computer as a host for the member's workspaces.
   * Absent in builds that cannot run it (the Mac App Store build: its sandbox
   * cannot drive Docker), and on the web.
   */
  computer?: DesktopComputerBridge;
  auth: {
    /** Whether this build can sign in through the member's web browser. */
    browserSignInAvailable(): Promise<boolean>;
    /**
     * Opens RunHQ's sign-in page in the default browser (passkeys and two-factor
     * work there, on the website) and resolves with the session once the member has
     * signed in. PKCE and the one-time code stay in the desktop's main process.
     */
    signInWithBrowser(clientId: string): Promise<DesktopBrowserSignInResult>;
  };
  browser: {
    /** Opens a RunHQ Browser window, at `url` when given (http/https only). Grants nothing to anyone. */
    open(url?: string): Promise<void>;
    /**
     * Asks the member, in the desktop's own trusted window, whether jobs in the
     * workspace at `host` may ask to use RunHQ Browser here. On Allow, returns
     * this computer's device public key and name, which the UI registers with
     * the workspace; null when the member said no.
     */
    beginEnroll(host: string, workspaceName: string): Promise<{ publicKey: string; deviceName: string } | null>;
    /**
     * Records the device id the workspace gave and connects the link.
     * `serverId`: the workspace's RunHQ id, so the link can carry the edge token
     * a members-only computer workspace's host requires.
     */
    completeEnroll(host: string, workspaceName: string, deviceId: string, serverId?: string): Promise<void>;
    unenroll(host: string): Promise<void>;
    enrollments(): Promise<Array<{ host: string; workspaceName: string; online: boolean }>>;
    /** Jobs waiting for the member's OK to use the browser (shown as "Needs your OK"; §6.2). */
    requests(): Promise<Array<{ requestId: string; jobName: string; workspace: string }>>;
    /** Opens the desktop's own consent window for a waiting request; the UI can show it, never answer it. */
    openRequest(requestId: string): Promise<void>;
    /** The member's RunHQ access token, for the desktop's "is this click important?" check; null on sign-out. */
    setAccessToken(token: string | null): Promise<void>;
  };
}

declare global {
  interface Window {
    runhqDesktop?: RunhqDesktopBridge;
  }
}

/** The desktop bridge when running inside RunHQ desktop, else null. */
export function desktopBridge(): RunhqDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const b = window.runhqDesktop;
  return b && b.kind === 'electron' ? b : null;
}
