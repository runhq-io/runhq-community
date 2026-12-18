/** Embed an installation token into an https github clone URL (transiently). */
export function authedHttpsUrl(url: string, token: string): string {
  if (!url.startsWith('https://')) return url;
  return url.replace(/^https:\/\//, `https://x-access-token:${token}@`);
}

export interface ParsedRemote {
  owner: string;
  repo: string;
  /**
   * The literal host from the remote. It may be a real hostname (`github.com`)
   * or an SSH config alias (`github-work`). Deciding whether the host is
   * GitHub is the caller's job — an alias can only be resolved against the
   * machine's SSH config (see {@link isGithubHost} / resolveSshHostname).
   */
  host: string;
}

function parsePath(pathname: string): { owner: string; repo: string } | null {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { owner: decodeURIComponent(parts[0]), repo: decodeURIComponent(parts[1].replace(/\.git$/i, '')) };
}

/**
 * Parse owner/repo and the literal host from any https, ssh://, or scp-style
 * git remote (`git@host:owner/repo.git`). Returns null only when owner/repo
 * can't be extracted. Crucially, this does NOT require the host to be
 * `github.com`: it accepts custom SSH host aliases (e.g. `github-work`) so
 * that per-deploy-key setups — `Host github-work` → `HostName github.com` in
 * `~/.ssh/config` — are recognized. GitHub-ness is decided separately.
 */
export function parseRemote(remote: string): ParsedRemote | null {
  const trimmed = remote.trim();

  try {
    const url = new URL(trimmed);
    if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'ssh:') {
      const op = parsePath(url.pathname);
      return op ? { ...op, host: url.hostname.toLowerCase() } : null;
    }
    // Any other scheme (file:, etc.) is not a remote we can attribute to a host.
    return null;
  } catch {
    // Not a URL — fall through to scp-style SSH remotes.
  }

  // scp-style: [user@]host:owner/repo(.git). The host segment stops at the
  // first ':' or '/', so an alias like `github-work` is captured verbatim.
  const scp = trimmed.match(/^(?:[^@/]+@)?([^/:]+):(.+)$/);
  if (scp) {
    const op = parsePath('/' + scp[2]);
    return op ? { ...op, host: scp[1].toLowerCase() } : null;
  }
  return null;
}

/** True when a literal host is GitHub itself (not an alias that may point at it). */
export function isGithubHost(host: string): boolean {
  return host.toLowerCase() === 'github.com';
}

/**
 * Owner/repo for a remote that points literally at github.com. Back-compat
 * convenience for callers that don't resolve SSH aliases; alias-aware callers
 * should use {@link parseRemote} + host resolution instead.
 */
export function parseOwnerRepo(remote: string): { owner: string; repo: string } | null {
  const parsed = parseRemote(remote);
  return parsed && isGithubHost(parsed.host) ? { owner: parsed.owner, repo: parsed.repo } : null;
}
