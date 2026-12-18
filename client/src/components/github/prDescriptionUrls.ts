/**
 * URL policy for rendering an untrusted pull-request description.
 *
 * Two problems a naive markdown render has, both visible the moment a PR body
 * contains anything but plain prose:
 *
 * 1. **Relative links.** GitHub resolves `[design](docs/design.md)` against the
 *    repository. Rendered as-is inside the workspace they would resolve against
 *    the RunHQ app and land on a 404.
 * 2. **Remote images.** `![x](https://attacker.example/one-off-id)` makes the
 *    reviewer's browser call that host the instant the PR is opened, handing a
 *    stranger the reviewer's IP, user agent and the exact time they looked —
 *    from an authenticated app, on content anyone who can open a pull request
 *    controls. GitHub itself never does this: it proxies user content. We have
 *    no proxy, so images load only from GitHub's own asset hosts and anything
 *    else is shown as a link the reader may follow deliberately.
 */

/** Bases that relative link/image targets in a description resolve against. */
export interface DescriptionUrlContext {
  /** Origin of the GitHub instance the PR lives on (github.com, or Enterprise). */
  origin: string;
  /** The pull request's own page — what a bare `#anchor` refers to. */
  pageUrl: string;
  /** Base for relative links — GitHub's `/blob/<ref>/` view. */
  linkBase: string;
  /** Base for relative images — GitHub's `/raw/<ref>/` bytes. */
  imageBase: string;
}

/** Percent-encodes a git ref for use as a URL path, one path segment at a time. */
const encodeRefPath = (ref: string): string => ref.split('/').map(encodeURIComponent).join('/');

/**
 * Derives the description's URL context from the pull request's own URL
 * (`https://github.com/<owner>/<repo>/pull/<n>`) and the ref its relative paths
 * should resolve against (the PR's base branch). Returns null for a URL that
 * isn't a recognizable pull-request URL — the renderer then leaves every URL
 * exactly as the author wrote it.
 */
export function urlContextForPr(prUrl: string | undefined, ref: string | undefined): DescriptionUrlContext | null {
  if (!prUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(prUrl);
  } catch {
    return null;
  }
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/\d+/);
  if (!match) return null;
  const [, owner, repo] = match;
  // A ref is a PATH in GitHub's blob/raw URLs, and most branch names here have
  // slashes in them (`ticket-…`, `release/2.0`, `feature/x`). Encoding the whole
  // ref would turn those separators into `%2F`, which GitHub's router does not
  // expand back — every relative link on such a PR would 404. Encode each
  // segment instead, so spaces/`?`/`#` are escaped and `/` stays a separator.
  const branch = encodeRefPath(ref && ref.trim() ? ref : 'HEAD');
  return {
    origin: parsed.origin,
    pageUrl: `${parsed.origin}${parsed.pathname}`,
    linkBase: `${parsed.origin}/${owner}/${repo}/blob/${branch}/`,
    imageBase: `${parsed.origin}/${owner}/${repo}/raw/${branch}/`,
  };
}

/**
 * Which base a link target resolves against. A target that is only a fragment
 * or a query (`#contents`, `?tab=checks`) names a place on the page the
 * description is ON — the pull request — not a path in the repository;
 * resolving those against the repository tree would send the reader to the repo
 * root. Everything else is a repository path.
 */
export function linkBaseFor(href: string | undefined, context: DescriptionUrlContext | null): string | undefined {
  if (!context) return undefined;
  const pageRelative = href?.startsWith('#') || href?.startsWith('?');
  return pageRelative ? context.pageUrl : context.linkBase;
}

/**
 * Resolves a description URL against `base`. Absolute URLs (including
 * `mailto:`) pass through untouched — `URL` resolution is a no-op for them.
 */
export function resolveDescriptionUrl(raw: string | undefined, base: string | undefined): string | undefined {
  if (!raw || !base) return raw;
  try {
    return new URL(raw, base).toString();
  } catch {
    return raw;
  }
}

/**
 * GitHub's own asset hosts — where its editor uploads pasted screenshots
 * (`user-images.githubusercontent.com`), serves repository bytes
 * (`raw.githubusercontent.com`) and proxies third-party images (camo). Loading
 * from these tells GitHub nothing it does not already know.
 */
const GITHUB_ASSET_HOSTS = ['githubusercontent.com', 'githubassets.com', 'github.com'];

/**
 * Whether an image we refuse to LOAD may still be offered as a link to open.
 *
 * `isLoadableImageUrl` returning false says only "don't fetch this"; it is not a
 * verdict on putting the URL in an `href`, and the two must not be conflated —
 * an anchor built from an unchecked image URL is how a markdown renderer grows
 * an XSS hole. react-markdown blanks the scheme it considers dangerous
 * (`javascript:`, `data:`, `vbscript:`) before this code ever runs, but its
 * safe-list is written for prose links and also passes `mailto:`, `xmpp:`,
 * `irc:` and plain `http:` — none of which belong behind a control that says
 * "external image, open it". So this states the policy locally instead of
 * inheriting it: an image link is https or it is not a link at all.
 */
export function isFollowableImageUrl(src: string | undefined): boolean {
  return !!src && src.startsWith('https://');
}

/**
 * Whether an image may load directly. Anything outside GitHub's asset hosts (or
 * the PR's own GitHub instance, for Enterprise) is a potential beacon and is
 * rendered as a link instead — see the module comment.
 */
export function isLoadableImageUrl(src: string | undefined, context: DescriptionUrlContext | null): boolean {
  if (!src) return false;
  let parsed: URL;
  try {
    parsed = new URL(src, context?.imageBase);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (context && parsed.origin === context.origin) return true;
  return GITHUB_ASSET_HOSTS.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`));
}
