/**
 * The coder sign-ins dictation borrows: the workspace's claude.ai login (for
 * Claude's speech-to-text) and its ChatGPT login (for Codex's).
 *
 * Both are the ONE credential each CLI keeps for the whole workspace, which
 * the CLI refreshes — and rotates — itself. Refreshing here would race the
 * CLI for a single-use refresh token and could sign the workspace out, so
 * neither credential is ever refreshed by RunHQ. The CLI is asked to:
 *
 *   claude   `claude auth status` refreshes an expired access token (under
 *            the CLI's own lock) before it answers; the token is then read
 *            from `.credentials.json`.
 *   codex    `codex app-server`'s `getAuthStatus` with `refreshToken: true`
 *            hands back a current token, refreshed by codex if it was due;
 *            `account/read` names the ChatGPT account and backend it is for.
 *
 * Availability (`has()`) is only "a sign-in of the right kind is on disk" —
 * cheap enough to answer on every page load. Whether it still works is found
 * out when it is used, and said then.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accountHome } from '../../workflow/codexSession.js';
import { codexHomeFor } from '../codexSessions/CodexLoginService.js';
import { codexUsesChatgptSignIn } from '../codexSessions/codexGateway.js';

/** Refresh a token this close to expiring rather than hand it out. */
const EXPIRY_MARGIN_MS = 5 * 60_000;

function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || path.join(env.HOME && env.HOME !== '/' ? env.HOME : accountHome(), '.claude');
}

interface ClaudeOauthRecord {
  accessToken?: unknown;
  expiresAt?: unknown;
}

export interface ClaudeVoiceCredentialsDeps {
  env?: NodeJS.ProcessEnv;
  /** Runs `claude auth status`, which refreshes an expired token as a side effect. */
  refreshViaCli: () => Promise<unknown>;
  /** RunHQ pool, while live: the gateway stands in for a sign-in, and holds the account. */
  gateway?: () => { token: string; baseUrl: string } | null;
  readFile?: (file: string) => string;
  now?: () => number;
}

export class ClaudeVoiceCredentials {
  private readonly file: string;
  private readonly readFile: (file: string) => string;
  private readonly now: () => number;
  private refreshing: Promise<unknown> | null = null;

  constructor(private readonly deps: ClaudeVoiceCredentialsDeps) {
    this.file = path.join(claudeConfigDir(deps.env ?? process.env), '.credentials.json');
    this.readFile = deps.readFile ?? ((f) => fs.readFileSync(f, 'utf8'));
    this.now = deps.now ?? Date.now;
  }

  private read(): { accessToken: string; expiresAt: number | null } | null {
    try {
      const oauth = (JSON.parse(this.readFile(this.file)) as { claudeAiOauth?: ClaudeOauthRecord }).claudeAiOauth;
      if (!oauth || typeof oauth.accessToken !== 'string' || !oauth.accessToken) return null;
      return { accessToken: oauth.accessToken, expiresAt: typeof oauth.expiresAt === 'number' ? oauth.expiresAt : null };
    } catch {
      return null;
    }
  }

  /** A claude.ai sign-in is on disk (a Console API-key login has none: voice is a Claude plan feature). */
  has(): boolean {
    return this.deps.gateway?.() != null || this.read() !== null;
  }

  /** Where the speech engine is, when it is not Anthropic directly. */
  baseUrl(): string | undefined {
    return this.deps.gateway?.()?.baseUrl;
  }

  /**
   * A token to use now, or null when there is no claude.ai sign-in. `stale`
   * is a token the service just refused: the CLI is asked again even if the
   * file says it is current, and a token no different from it is not handed
   * back as though it were new.
   */
  async token(stale?: string): Promise<string | null> {
    const gateway = this.deps.gateway?.();
    if (gateway) return gateway.token === stale ? null : gateway.token;
    const current = this.read();
    if (!current) return null;
    const fresh = current.expiresAt === null || current.expiresAt - this.now() > EXPIRY_MARGIN_MS;
    if (fresh && current.accessToken !== stale) return current.accessToken;
    // One CLI run at a time, however many sessions asked.
    this.refreshing ??= this.deps.refreshViaCli().finally(() => { this.refreshing = null; });
    await this.refreshing.catch(() => undefined);
    const after = this.read();
    if (!after || after.accessToken === stale) return null;
    return after.accessToken;
  }
}

export interface CodexVoiceAuth {
  accessToken: string;
  accountId: string;
  /** e.g. `https://chatgpt.com` — where the account's backend lives. */
  backendOrigin: string;
  /** Epoch ms the access token stops working, from its own `exp`. */
  expiresAt: number | null;
}

/** Asks a codex for its current ChatGPT credential. Null when it is not signed in with ChatGPT. */
export type CodexAuthReader = () => Promise<CodexVoiceAuth | null>;

function jwtExpiry(token: string): number | null {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Ask `codex app-server` (JSON-RPC over stdio, one JSON object per line) for
 * the ChatGPT credential: `initialize`, then `getAuthStatus` (with the token,
 * refreshed if due) and `account/read` (which account, which backend). The
 * process lives for these three calls only.
 */
export function codexAppServerAuthReader(options: {
  codexBin: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawnAppServer?: (bin: string, env: NodeJS.ProcessEnv) => ChildProcessWithoutNullStreams;
}): CodexAuthReader {
  const spawnAppServer = options.spawnAppServer ?? ((bin, env) => spawn(bin, ['app-server'], { env, stdio: ['pipe', 'pipe', 'pipe'] }));
  return () =>
    new Promise<CodexVoiceAuth | null>((resolve, reject) => {
      const child = spawnAppServer(options.codexBin, options.env);
      const replies = new Map<number, { result?: Record<string, unknown>; error?: { message?: string } }>();
      let buffer = '';
      let settled = false;
      const finish = (outcome: { auth: CodexVoiceAuth | null } | { error: Error }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill('SIGTERM');
        if ('error' in outcome) reject(outcome.error);
        else resolve(outcome.auth);
      };
      const timer = setTimeout(() => finish({ error: new Error('codex app-server did not answer in time') }), options.timeoutMs ?? 20_000);
      const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

      const conclude = () => {
        const status = replies.get(2);
        const account = replies.get(3);
        if (!status || !account) return;
        if (status.error) return finish({ error: new Error(`codex getAuthStatus failed: ${status.error.message ?? 'unknown error'}`) });
        if (account.error) return finish({ error: new Error(`codex account/read failed: ${account.error.message ?? 'unknown error'}`) });
        const token = status.result?.authToken;
        const routing = (account.result?.workspaceRouting ?? {}) as { chatgptAccountId?: unknown; backendOrigin?: unknown };
        if (status.result?.authMethod !== 'chatgpt' || typeof token !== 'string' || typeof routing.chatgptAccountId !== 'string') {
          return finish({ auth: null });
        }
        finish({
          auth: {
            accessToken: token,
            accountId: routing.chatgptAccountId,
            backendOrigin: typeof routing.backendOrigin === 'string' ? routing.backendOrigin : 'https://chatgpt.com',
            expiresAt: jwtExpiry(token),
          },
        });
      };

      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let message: { id?: unknown; result?: Record<string, unknown>; error?: { message?: string } };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof message.id !== 'number') continue; // a notification
          if (message.id === 1) {
            if (message.error) return finish({ error: new Error(`codex app-server initialize failed: ${message.error.message ?? 'unknown error'}`) });
            send({ method: 'initialized' });
            send({ id: 2, method: 'getAuthStatus', params: { includeToken: true, refreshToken: true } });
            send({ id: 3, method: 'account/read', params: { refreshToken: false } });
            continue;
          }
          replies.set(message.id, message);
          conclude();
        }
      });
      child.stderr.resume();
      child.on('error', (err) => finish({ error: err }));
      child.on('close', () => finish({ error: new Error('codex app-server exited before answering') }));
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'runhq', version: '1' } } });
    });
}

export interface CodexVoiceCredentialsDeps {
  env?: NodeJS.ProcessEnv;
  readAuth: CodexAuthReader;
  /** Codex runs on its ChatGPT sign-in, not another model provider (the RunHQ pool's). Default: its config.toml says so. */
  usesChatgptSignIn?: () => boolean;
  readFile?: (file: string) => string;
  now?: () => number;
}

export class CodexVoiceCredentials {
  private readonly file: string;
  private readonly readFile: (file: string) => string;
  private readonly now: () => number;
  private readonly usesChatgptSignIn: () => boolean;
  private cached: CodexVoiceAuth | null = null;
  private reading: Promise<CodexVoiceAuth | null> | null = null;

  constructor(private readonly deps: CodexVoiceCredentialsDeps) {
    const codexHome = codexHomeFor(deps.env ?? process.env);
    this.file = path.join(codexHome, 'auth.json');
    this.readFile = deps.readFile ?? ((f) => fs.readFileSync(f, 'utf8'));
    this.now = deps.now ?? Date.now;
    this.usesChatgptSignIn = deps.usesChatgptSignIn ?? (() => codexUsesChatgptSignIn(codexHome));
  }

  /**
   * A ChatGPT sign-in is on disk and Codex runs on it (an API-key login is
   * not one: Codex's voice runs on the ChatGPT plan). On another model
   * provider (the RunHQ pool's) an `auth.json` left from before is not
   * Codex's sign-in: Codex itself reports none, so there is no voice to offer.
   */
  has(): boolean {
    if (!this.usesChatgptSignIn()) return false;
    try {
      const auth = JSON.parse(this.readFile(this.file)) as { auth_mode?: unknown; tokens?: { access_token?: unknown } };
      return typeof auth.tokens?.access_token === 'string' && (auth.auth_mode === undefined || auth.auth_mode === 'chatgpt');
    } catch {
      return false;
    }
  }

  /**
   * The credential to use now, or null when codex is not signed in with
   * ChatGPT. Kept while it has life left; `refused` (the backend just said
   * 401) asks codex again.
   */
  async auth(refused = false): Promise<CodexVoiceAuth | null> {
    if (!this.usesChatgptSignIn()) {
      this.cached = null;
      return null;
    }
    const cached = this.cached;
    if (!refused && cached && (cached.expiresAt === null || cached.expiresAt - this.now() > EXPIRY_MARGIN_MS)) return cached;
    this.reading ??= this.deps.readAuth().finally(() => { this.reading = null; });
    this.cached = await this.reading;
    return this.cached;
  }
}
