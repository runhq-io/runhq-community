/**
 * The hosts a confined process may reach: package registries, the project's git host, the configured
 * model endpoints, and whatever the project's owner approved. Everything else
 * is refused by the allowlist proxy, or held for a person's approval when the
 * edition's policy asks for that (EgressPolicy.unknownHost).
 *
 * Patterns use AllowlistProxy's syntax: an exact host, or `*.example.com`
 * (any subdomain, not the apex).
 */

/** Package registries every build needs, by ecosystem. */
export const PACKAGE_REGISTRY_HOSTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  npm: Object.freeze(['registry.npmjs.org', 'registry.yarnpkg.com']),
  pypi: Object.freeze(['pypi.org', 'files.pythonhosted.org']),
  crates: Object.freeze(['crates.io', 'index.crates.io', 'static.crates.io']),
  go: Object.freeze(['proxy.golang.org', 'sum.golang.org']),
  rubygems: Object.freeze(['rubygems.org', 'index.rubygems.org']),
});

/** The edition default: every package registry above. */
export const DEFAULT_EGRESS_HOSTS: readonly string[] = Object.freeze(
  Object.values(PACKAGE_REGISTRY_HOSTS).flat(),
);

/** Hosts that serve a git host's repositories over HTTPS, keyed by the remote's host. */
const GIT_HOST_COMPANIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // `git clone/fetch/push` talks to github.com; tarballs and LFS come from these.
  'github.com': Object.freeze(['github.com', 'codeload.github.com', 'objects.githubusercontent.com']),
  'gitlab.com': Object.freeze(['gitlab.com']),
  'bitbucket.org': Object.freeze(['bitbucket.org']),
});

const HOST_PATTERN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Normalise and validate an allowlist entry; null when it is not a host pattern. */
export function normalizeEgressHost(raw: string): string | null {
  const h = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!h || h.length > 253) return null;
  // Raw IPs are never allowlisted by name: an allowlist is a set of DNS names the
  // owner vouches for, and an IP literal is how SSRF to internal ranges is spelled.
  if (/^[\d.]+$/.test(h) || h.includes(':')) return null;
  return HOST_PATTERN.test(h) ? h : null;
}

/**
 * The host of a git remote URL (`https://github.com/a/b.git`,
 * `git@github.com:a/b.git`, `ssh://git@host:22/a/b`), or null.
 */
export function gitRemoteHost(remoteUrl: string): string | null {
  const url = remoteUrl.trim();
  const scp = url.match(/^[^@/\s]+@([^:/\s]+):/); // git@github.com:owner/repo.git
  if (scp && !url.includes('://')) return normalizeEgressHost(scp[1]);
  try {
    return normalizeEgressHost(new URL(url).hostname);
  } catch {
    return null;
  }
}

/** The host of a model endpoint base URL (`https://api.anthropic.com`), or null. */
export function endpointHost(baseUrl: string): string | null {
  try {
    return normalizeEgressHost(new URL(baseUrl).hostname);
  } catch {
    return normalizeEgressHost(baseUrl);
  }
}

export interface ProjectEgressInputs {
  /** The edition's default hosts (EgressPolicy.defaultHosts). */
  defaultHosts: readonly string[];
  /** The project's git remotes (any URL form). */
  gitRemotes?: readonly string[];
  /** Base URLs of the model endpoints configured for this workspace (coder CLIs, BYO keys). */
  modelEndpoints?: readonly string[];
  /** Hosts the owner approved for this project. */
  approvedHosts?: readonly string[];
}

/** The full allowlist for one project, deduplicated and validated. */
export function projectEgressAllowlist(inputs: ProjectEgressInputs): string[] {
  const out = new Set<string>();
  const add = (h: string | null) => {
    if (h) out.add(h);
  };
  for (const h of inputs.defaultHosts) add(normalizeEgressHost(h));
  for (const remote of inputs.gitRemotes ?? []) {
    const host = gitRemoteHost(remote);
    if (!host) continue;
    for (const companion of GIT_HOST_COMPANIONS[host] ?? [host]) add(companion);
  }
  for (const endpoint of inputs.modelEndpoints ?? []) add(endpointHost(endpoint));
  for (const h of inputs.approvedHosts ?? []) add(normalizeEgressHost(h));
  return [...out].sort();
}

/** Whether `host` matches one of `patterns` (AllowlistProxy semantics). */
export function hostMatches(patterns: readonly string[], host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return patterns.some((rule) =>
    rule.startsWith('*.') ? h.endsWith(rule.slice(1)) && h !== rule.slice(2) : h === rule,
  );
}

/**
 * Hosts the coder CLIs RunHQ runs must reach to work at all — their model
 * APIs and sign-in endpoints. Part of "configured model endpoints": a
 * confined coder that can't reach its own API can't do anything.
 */
export const CODER_CLI_HOSTS: Readonly<Record<'claude' | 'codex', readonly string[]>> = Object.freeze({
  claude: Object.freeze(['api.anthropic.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com']),
  codex: Object.freeze(['api.openai.com', 'chatgpt.com', 'auth.openai.com']),
});

/** Remote URLs listed in a git config file's `[remote "…"]` sections. */
export function gitRemoteUrlsFromConfig(configText: string): string[] {
  const urls: string[] = [];
  let inRemote = false;
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inRemote = /^\[remote\s+"[^"]*"\]$/.test(line);
      continue;
    }
    if (!inRemote) continue;
    const m = line.match(/^(push)?url\s*=\s*(.+)$/i);
    if (m) urls.push(m[2].trim().replace(/^"(.*)"$/, '$1'));
  }
  return urls;
}

/**
 * The port of a model endpoint on this machine's loopback (`http://127.0.0.1:11434`,
 * `http://localhost:11434/v1`), or null for any other host: what a confined run
 * must have forwarded to reach it (confinementSpec.ts `loopbackPorts`).
 */
export function loopbackPortOf(baseUrl: string): number | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return null;
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : null;
}
