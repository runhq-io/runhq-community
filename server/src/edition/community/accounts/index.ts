/**
 * RunHQ Community's local accounts (`AUTH_MODE=local`), composed: the account
 * store in the server's database, the owner token, cookie sessions with CSRF
 * tokens, the auth service, the member directory, the browser request guard,
 * the `/auth/*` routes and the web app. See README.md.
 */
import type { Database } from 'better-sqlite3';
import type { Hono } from 'hono';
import type { Config, LocalAuthConfig } from '../../../config.js';
import type { AuthServiceOptions } from '../../../auth/index.js';
import type { RoleService } from '../../../services/RoleService.js';
import { AccountStore } from './accountStore.js';
import { LocalAccounts } from './LocalAccounts.js';
import { LocalAuthService } from './LocalAuthService.js';
import { LocalMemberDirectory } from './LocalMemberDirectory.js';
import { OwnerToken } from './ownerToken.js';
import { registerLocalAuthRoutes } from './routes.js';
import { localModeRequestGuard } from './requestGuard.js';
import { CsrfTokens, cookieNames, loadCsrfKey, loadSecretKey, type CookieNames } from './sessionCookies.js';
import { LocalPreviewSignIn, PREVIEW_SESSION_KEY_FILE } from './previewSignIn.js';
import { loopbackPreviewOriginFor, loopbackPreviewOriginOf } from '../../../http/preview-host.js';
import { registerWebClient, webClientBuilt } from './webClient.js';

export { localModeRequestGuard } from './requestGuard.js';

/** How often expired sessions are swept from the database. */
export const SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The local settings `AUTH_MODE=local` runs on; throws for any other mode (Community signs in with local accounts only). */
export function localAuthConfigOf(config: Config): LocalAuthConfig {
  if (config.authMode !== 'local' || !config.local) {
    throw new Error(`RunHQ Community signs in with local accounts only: AUTH_MODE must be local (it is ${config.authMode}).`);
  }
  return config.local;
}

export class LocalAccountsModule {
  readonly accounts: LocalAccounts;
  readonly cookies: CookieNames;
  readonly csrf: CsrfTokens;
  readonly auth: LocalAuthService;
  readonly directory: LocalMemberDirectory;
  /** Signing browsers in to previews (previewSignIn.ts). */
  readonly previewSignIn: LocalPreviewSignIn;
  private readonly local: LocalAuthConfig;

  constructor(private readonly deps: { config: Config; sqlite: Database; authOptions: AuthServiceOptions }) {
    const { config } = deps;
    this.local = localAuthConfigOf(config);
    this.accounts = new LocalAccounts({ store: new AccountStore(deps.sqlite), ownerToken: new OwnerToken(config.dataDir) });
    this.cookies = cookieNames(!!(this.local.tls || this.local.trustProxyTls));
    this.csrf = new CsrfTokens(loadCsrfKey(config.dataDir));
    this.auth = new LocalAuthService({
      accounts: this.accounts,
      cookies: this.cookies,
      csrf: this.csrf,
      serverId: () => config.serverId,
      networkPolicy: deps.authOptions.networkPolicy ?? null,
      onAuthenticated: deps.authOptions.onAuthenticated,
    });
    this.directory = new LocalMemberDirectory(this.accounts);
    this.previewSignIn = new LocalPreviewSignIn({
      accounts: this.accounts,
      key: loadSecretKey(config.dataDir, PREVIEW_SESSION_KEY_FILE),
      // Read when asked: the port is the listener's, known once it listens.
      previewOrigin: (port) => {
        const origin = loopbackPreviewOriginOf(config);
        return origin ? loopbackPreviewOriginFor(origin, port) : null;
      },
      appOrigins: () => this.appOrigins(config.port),
      ownPort: () => config.port,
    });
  }

  mountRoutes(root: Hono<any>, roleService: RoleService): void {
    registerLocalAuthRoutes(root, {
      accounts: this.accounts,
      auth: this.auth,
      cookies: this.cookies,
      csrf: this.csrf,
      roleService,
      serverId: () => this.deps.config.serverId,
      previewSignIn: this.previewSignIn,
    });
  }

  mountWebClient(root: Hono<any>): void {
    if (!webClientBuilt(this.local.webDist)) {
      console.warn(`[Community] No web app at ${this.local.webDist}: build it (pnpm --filter client build:community) or set RUNHQ_WEB_DIST.`);
    }
    registerWebClient(root, { webDist: this.local.webDist });
  }

  /** The address people open the app at. */
  appUrl(port: number): string {
    const { config } = this.deps;
    if (this.local.publicHostname && (this.local.trustProxyTls || this.local.tls)) {
      return this.local.trustProxyTls ? `https://${this.local.publicHostname}` : `https://${this.local.publicHostname}:${port}`;
    }
    const scheme = this.local.tls ? 'https' : 'http';
    const published = this.local.publishedAt;
    if (published) return `${scheme}://${published.host}:${published.port}`;
    const host = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host.includes(':') ? `[${config.host}]` : config.host;
    return `${scheme}://${host}:${port}`;
  }

  /**
   * Every origin the app is served at (the pages that may frame a preview, as
   * CSP `frame-ancestors` sources): its loopback names on this computer, the
   * published address in a container, the public name. `[::1]` cannot be named
   * in CSP, so an app opened there cannot frame previews.
   */
  appOrigins(port: number): string[] {
    const scheme = this.local.tls ? 'https' : 'http';
    const reachedAt = this.local.publishedAt?.port ?? port;
    const origins = [`${scheme}://localhost:${reachedAt}`, `${scheme}://127.0.0.1:${reachedAt}`];
    const appUrl = this.appUrl(port);
    if (!appUrl.includes('[')) origins.push(appUrl);
    return [...new Set(origins)];
  }

  /**
   * Once the server listens: with no owner yet, this boot's one-time sign-in
   * link (Jupyter-style), printed for whoever started the server.
   */
  announce(port: number): void {
    const token = this.accounts.issueOwnerTokenIfNeeded();
    const url = this.appUrl(port);
    if (!token) {
      console.log(`[Community] RunHQ is running at ${url}`);
      return;
    }
    console.log('');
    console.log('  RunHQ is running. Open this link to create the owner account (it works until the owner exists):');
    console.log('');
    console.log(`    ${url}/?token=${token}`);
    console.log('');
    console.log(`  The token is also in ${this.accounts.ownerTokenFile}.`);
    console.log('');
  }

  sweep(): void {
    this.accounts.store.sweep();
  }
}
