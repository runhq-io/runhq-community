/**
 * Where Community's GitHub credential comes from, in order:
 *
 *   1. a personal access token the owner saved (Settings › GitHub), held in
 *      `<dataDir>/github-credentials.env`;
 *   2. else the GitHub CLI's own login on this machine (`gh auth token`);
 *   3. else none — a named state the UI shows, never a silent failure.
 *
 * The saved token goes through the server's secrets store (`EnvSecretsStore`:
 * a 0600 file, written without following symlinks or hard links) but into a
 * file of its own, NOT the server-wide `<dataDir>/.env`: that file's values
 * are injected into every MCP server's environment and listed back by the
 * Secret Variables route, and this token is for GitHub's API and the git
 * credential helper only.
 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { EnvSecretsStore, type SecretVar } from '../../../services/secrets/EnvSecretsStore.js';

// ---------------------------------------------------------------------------
// Saved personal access token
// ---------------------------------------------------------------------------

export interface SavedGitHubToken {
  token: string;
  /** The API base the token is for (absent: github.com). */
  apiBaseUrl: string | null;
  savedAt: number;
  savedByUserId: string | null;
  /** The GitHub account the token authenticated as when it was saved. */
  login: string | null;
}

/** Persistence for the owner's saved token. */
export interface GitHubTokenStore {
  read(): SavedGitHubToken | null;
  save(value: SavedGitHubToken): void;
  clear(): void;
}

const VAR = {
  token: 'GITHUB_TOKEN',
  apiBaseUrl: 'GITHUB_API_URL',
  savedAt: 'GITHUB_TOKEN_SAVED_AT',
  savedBy: 'GITHUB_TOKEN_SAVED_BY',
  login: 'GITHUB_LOGIN',
} as const;

export const GITHUB_CREDENTIALS_FILE = 'github-credentials.env';

export class FileGitHubTokenStore implements GitHubTokenStore {
  private readonly path: string;

  constructor(dataDir: string, private readonly store: EnvSecretsStore = new EnvSecretsStore()) {
    this.path = join(dataDir, GITHUB_CREDENTIALS_FILE);
  }

  read(): SavedGitHubToken | null {
    const vars = new Map(this.store.read(this.path).map((v) => [v.name, v.value]));
    const token = vars.get(VAR.token);
    if (!token) return null;
    const savedAt = Number(vars.get(VAR.savedAt));
    return {
      token,
      apiBaseUrl: vars.get(VAR.apiBaseUrl) || null,
      savedAt: Number.isFinite(savedAt) ? savedAt : 0,
      savedByUserId: vars.get(VAR.savedBy) || null,
      login: vars.get(VAR.login) || null,
    };
  }

  save(value: SavedGitHubToken): void {
    const vars: SecretVar[] = [
      { name: VAR.token, value: value.token },
      ...(value.apiBaseUrl ? [{ name: VAR.apiBaseUrl, value: value.apiBaseUrl }] : []),
      { name: VAR.savedAt, value: String(value.savedAt) },
      ...(value.savedByUserId ? [{ name: VAR.savedBy, value: value.savedByUserId }] : []),
      ...(value.login ? [{ name: VAR.login, value: value.login }] : []),
    ];
    this.store.write(this.path, vars, { ensureGitignore: false });
  }

  clear(): void {
    // An empty file, written the same guarded way, rather than an unlink that
    // would follow nothing but leave a stale token in a backup's hard link.
    this.store.write(this.path, [], { ensureGitignore: false });
  }
}

// ---------------------------------------------------------------------------
// GitHub CLI login
// ---------------------------------------------------------------------------

export interface GhCliOptions {
  /** The `gh` executable (default: `gh`, looked up on PATH). */
  command?: string;
  /** Environment for the child (default: this process's). */
  env?: NodeJS.ProcessEnv;
  /** Kill `gh` after this long (default 5 s): a hung CLI must not hold a git push. */
  timeoutMs?: number;
}

/** What a token printed by `gh` may look like: anything else is not a token. */
const TOKEN_SHAPE = /^[A-Za-z0-9_.-]{20,255}$/;

/**
 * The GitHub CLI's token for `host`, or null when there is none (gh not
 * installed, not logged in to that host, timed out, printed something that is
 * not a token). Spawned directly — no shell — with the host as an argument.
 */
export function ghCliToken(host: string, opts: GhCliOptions = {}): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      opts.command ?? 'gh',
      ['auth', 'token', '--hostname', host],
      {
        shell: false,
        windowsHide: true,
        timeout: opts.timeoutMs ?? 5_000,
        maxBuffer: 64 * 1024,
        env: { ...(opts.env ?? process.env), GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      },
      (err, stdout) => {
        if (err) return resolve(null);
        const token = String(stdout).trim();
        resolve(TOKEN_SHAPE.test(token) ? token : null);
      },
    );
  });
}
