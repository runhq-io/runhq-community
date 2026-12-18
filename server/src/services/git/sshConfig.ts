import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Parse the effective `hostname` from `ssh -G` output. `ssh -G` prints the
 * fully-resolved config for a host, one `keyword value` per line; `hostname`
 * holds the real host an alias maps to (or the alias itself when no `HostName`
 * is configured). Returns it lowercased, or null if absent.
 */
export function parseSshHostname(sshGOutput: string): string | null {
  const m = sshGOutput.match(/^hostname[ \t]+(.+)$/im);
  return m ? m[1].trim().toLowerCase() : null;
}

/**
 * Resolve an SSH host alias to the hostname it ultimately points at — the same
 * way git/ssh do, by applying `~/.ssh/config` via `ssh -G <host>`. This is what
 * lets us recognize a folder whose origin is `git@github-work:owner/repo.git`
 * as a GitHub checkout: the alias `github-work` resolves to `HostName
 * github.com`.
 *
 * Returns the lowercased resolved hostname, or null when it can't be resolved
 * (ssh missing, timeout, or an alias we won't pass to ssh). Never throws —
 * host detection is best-effort and must never break repo status.
 */
export async function resolveSshHostname(host: string): Promise<string | null> {
  // `ssh -G` only prints effective config; it never connects. Even so, guard the
  // alias: reject anything that isn't a plain hostname/alias so it can't be read
  // as an ssh option (a leading '-' would be argument injection) or smuggle
  // shell-meaningful characters (execFile is shell-free, but stay strict).
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) return null;
  try {
    const { stdout } = await execFileAsync('ssh', ['-G', host], { timeout: 3000 });
    return parseSshHostname(stdout);
  } catch {
    return null;
  }
}
