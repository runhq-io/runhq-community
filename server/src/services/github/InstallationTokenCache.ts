/**
 * The workspace's GitHub installation tokens, one per (installation, repo),
 * handed out only once GitHub's git service reliably accepts them.
 *
 * Why: every git command asks the credential helper, and the
 * helper used to mint a brand-new token per command. github.com's git service
 * does not accept a new token everywhere at once — measured on a live
 * workspace, a token used in its first ~3 s was refused ~2–12% of the time
 * (HTTP 404, which git reports as "remote: Repository not found"), on any
 * request in that window and even after an earlier request had succeeded,
 * while tokens 5 s and older were refused 0 times in hundreds. The REST API
 * accepted the same fresh tokens every time. A deploy's `git fetch` died this
 * way and the redeploy worked.
 *
 * So:
 * - a token is handed out only once it is {@link TOKEN_SETTLE_MS} old;
 * - it is reused, and after {@link TOKEN_REFRESH_AFTER_MS} replaced in the
 *   background while the old one keeps being handed out — a git command pays
 *   the settle wait only when no usable token exists at all;
 * - a refresh that failed only in passing (network, 502/503/504 — GitHub
 *   answers the odd mint with a 504) keeps the old token in use until it nears
 *   expiry; any other failure (the grant is gone, GitHub refused the mint —
 *   which kills the old token too — or an answer we cannot classify) drops it;
 * - {@link InstallationTokenCache.forget} (a grant revoked from this process)
 *   drops it at once, including a mint then in flight.
 */

export interface InstallationToken { token: string; expiresAt: string }

/** Below this age a token is not handed out: GitHub's git service may not accept it yet (see above). */
export const TOKEN_SETTLE_MS = 5_000;
/**
 * Past this age a token is replaced, at the next request for it. Short on
 * purpose: the broker re-checks the workspace's grant on every mint, so a grant
 * revoked elsewhere (the BE, another member) is noticed by the first refresh
 * after it — the request that starts that refresh, and those during it, still
 * get the old token (itself valid on GitHub for at most an hour, as any minted
 * token always was).
 */
export const TOKEN_REFRESH_AFTER_MS = 5 * 60_000;
/** Never hand out a token this close to its expiry: a clone or push started with it must finish. */
export const TOKEN_EXPIRY_MARGIN_MS = 10 * 60_000;

interface Entry { minted: InstallationToken; mintedAt: number; expiresAtMs: number }

export interface InstallationTokenCacheDeps {
  /** One mint from the broker. Rejects with `status` (and the body's `code`) set when the broker answered. */
  mint: (installationId: number, owner: string, repo: string) => Promise<InstallationToken>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/**
 * Network failure (no status), the broker saying GitHub is unavailable
 * (`github_unavailable` — a 500 from the cloud API, which never answers
 * 502/503/504: its hosting edge would drop the code), or a bare
 * gateway/availability answer (the edge's own 504, or an older API's 502):
 * says nothing about the token.
 */
function isTransientMintFailure(status: number | undefined, code: string | undefined): boolean {
  if (code === 'github_unavailable') return true;
  return status === undefined || status === 502 || status === 503 || status === 504;
}

export class InstallationTokenCache {
  private entries = new Map<string, Entry>();
  private refreshing = new Map<string, Promise<InstallationToken>>();
  /** Bumped per key by {@link forget}, so a mint in flight then is never stored. */
  private generations = new Map<string, number>();

  constructor(private deps: InstallationTokenCacheDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
  private sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? ((t) => new Promise<void>((resolve) => setTimeout(resolve, t))))(ms);
  }
  private key(installationId: number, owner: string, repo: string): string {
    return `${installationId}:${owner.toLowerCase()}/${repo.toLowerCase()}`;
  }
  private usable(entry: Entry | undefined): entry is Entry {
    return !!entry && this.now() < entry.expiresAtMs - TOKEN_EXPIRY_MARGIN_MS;
  }

  async get(installationId: number, owner: string, repo: string): Promise<InstallationToken> {
    const key = this.key(installationId, owner, repo);
    const entry = this.entries.get(key);
    if (this.usable(entry)) {
      if (this.now() - entry.mintedAt >= TOKEN_REFRESH_AFTER_MS) {
        // Due for replacement: keep serving this one while the next settles.
        this.refresh(key, installationId, owner, repo).catch(() => { /* logged in refresh */ });
      }
      return entry.minted;
    }
    this.entries.delete(key);
    return this.refresh(key, installationId, owner, repo);
  }

  /** Drop a repo's token now: its grant is gone (or going). */
  forget(installationId: number, owner: string, repo: string): void {
    const key = this.key(installationId, owner, repo);
    this.entries.delete(key);
    // A caller arriving from now on must not join a mint started before the revoke.
    this.refreshing.delete(key);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
  }

  /** Mint, wait until the token has settled, then make it the one handed out. One per key at a time. */
  private refresh(key: string, installationId: number, owner: string, repo: string): Promise<InstallationToken> {
    const inFlight = this.refreshing.get(key);
    if (inFlight) return inFlight;
    const generation = this.generations.get(key) ?? 0;
    const run = (async () => {
      let minted: InstallationToken;
      try {
        minted = await this.deps.mint(installationId, owner, repo);
      } catch (err) {
        const { status, code } = err as { status?: number; code?: string };
        // Only a passing failure leaves the old token in use: anything else may
        // mean it is dead or no longer ours. Not when a forget() happened
        // meanwhile — what is stored now is newer than this refresh.
        if (!isTransientMintFailure(status, code) && (this.generations.get(key) ?? 0) === generation) this.entries.delete(key);
        this.deps.log?.(`[github-token] mint failed for ${owner}/${repo} (installation ${installationId})${status ? ` — ${status}` : ''}: ${(err as Error).message}`);
        throw err;
      }
      const mintedAt = this.now();
      await this.sleep(TOKEN_SETTLE_MS);
      if ((this.generations.get(key) ?? 0) === generation) {
        const expiresAtMs = Date.parse(minted.expiresAt);
        // An unreadable expiry (NaN) is never stored: it would read as never-usable anyway.
        if (Number.isFinite(expiresAtMs)) this.entries.set(key, { minted, mintedAt, expiresAtMs });
      }
      return minted;
    })();
    this.refreshing.set(key, run);
    const clear = () => { if (this.refreshing.get(key) === run) this.refreshing.delete(key); };
    run.then(clear, clear);
    return run;
  }
}
