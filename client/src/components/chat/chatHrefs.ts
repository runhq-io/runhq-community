/**
 * Where a link a chat message WROTE actually goes.
 *
 * The sibling of {@link ./chatEntityLinks}: that one resolves an identifier a
 * message named (`job_…`, `ticket-…`, `#123`); this one resolves an `href` the
 * message spelled out — a markdown link, or a bare URL GFM autolinked.
 *
 * The distinction that matters is not "link vs id", it is **inside vs
 * outside**. A chat surface used to hand every href to `target="_blank"`, so a
 * link to a page of this very app threw the reader into a second window — a
 * fresh boot of the client, the chat they were reading left behind in the
 * first one. That is never what a link to "the job you just asked about"
 * means. So:
 *
 *  - Same origin as the page the chat is being read on → an IN-APP
 *    destination. A plain click is a selection change (`DestinationLink`), and
 *    the surface it names — the job, the tab, the settings section — is
 *    applied to the stores on the way, exactly as the assistant's `navigate`
 *    tool would. `resolveViewingSurface` is what reads a surface back out of a
 *    URL; it is the same map `navigate` uses, run backwards, so there is no
 *    second table of what a path means.
 *  - A FILE on the workspace → opened in the project's Files tool. Coding
 *    agents link the files they touched by absolute path — Codex is told to
 *    write `[app.py](/abs/path/app.py:12)`, line optional — and `file://`
 *    URLs say the same thing. Such a path is same-origin too, so it is told
 *    apart from a page by the app's route table: a root-relative path no
 *    route matches cannot be a page, and following it used to land on the
 *    404 screen.
 *  - Anything else — another host, `mailto:`, a workspace preview on its own
 *    domain — stays external and opens in a new tab, which is what leaving the
 *    app should do.
 *
 * Pure: the page and the workspace are passed in, so the whole rule is
 * testable without a router, a store or a browser.
 */
import type { AssistantSurface } from '@runhq/server-protocol';
import { isAppRoute } from '../../appRoutes';
import type { FilesOpenRequest } from '../files/filesOpenRequests';
import { resolveViewingSurface } from './assistant/viewingContext';
import type { AppDestination } from './surfaceLink';

/** What a message's href resolves against. */
export interface ChatHrefLookups {
  /** The page the chat is being read on — `window.location.href` in the app. */
  pageUrl: string;
  /** The connected workspace, or null when there is none. */
  serverId: string | null;
  /**
   * A surface's URL and the store writes that open it —
   * `resolveAssistantNavigation` bound to the connected server. Null when the
   * surface does not resolve (a project this workspace has not got).
   */
  surface: (target: AssistantSurface) => { path: string; apply: () => void } | null;
  /**
   * The Files tab's URL and the store writes that open `file` in it. Null
   * when there is nowhere to open it (no project in view, no Files tool).
   */
  file: (file: FilesOpenRequest) => { path: string; apply: () => void } | null;
}

/** The two schemes a page can be reached by; everything else leaves the app. */
const WEB_PROTOCOLS = new Set(['http:', 'https:']);

/** `path:12` or `path:12:4` — the line (and column) a file link points at. */
const LINE_SUFFIX = /:(\d+)(?::\d+)?$/;
/** `#L12` / `#L12-L20` — GitHub's spelling of the same thing. */
const LINE_HASH = /^#L(\d+)(?:-L?\d+)?$/;

/**
 * The workspace file `href` names, or null when it names none.
 *
 * `file://` always does. A root-relative path (`/…`, never protocol-relative
 * `//host`) does when the app routes no page there.
 */
export function workspaceFileOf(href: string, url: URL): FilesOpenRequest | null {
  let pathname: string;
  if (url.protocol === 'file:') {
    if (url.host && url.host !== 'localhost') return null;
    pathname = url.pathname;
  } else if (href.startsWith('/') && !href.startsWith('//') && !isAppRoute(url.pathname)) {
    pathname = url.pathname;
  } else {
    return null;
  }
  let path: string;
  try {
    // Markdown percent-encodes the target (`<My Project/a.md>` → `My%20Project`).
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const hashLine = LINE_HASH.exec(url.hash)?.[1];
  const suffix = LINE_SUFFIX.exec(path);
  if (suffix) path = path.slice(0, suffix.index);
  const line = Number(hashLine ?? suffix?.[1]);
  if (!path || path === '/') return null;
  return line > 0 ? { path, line } : { path };
}

/**
 * Where `href` goes, or null when there is nothing to link (an empty or
 * unparseable href — markdown will happily produce `[text]()`).
 */
export function resolveChatHref(
  href: string | undefined | null,
  { pageUrl, serverId, surface, file }: ChatHrefLookups,
): AppDestination | null {
  if (!href) return null;
  let url: URL;
  let page: URL;
  try {
    page = new URL(pageUrl);
    url = new URL(href, pageUrl);
  } catch {
    return null;
  }
  const workspaceFile = workspaceFileOf(href, url);
  if (workspaceFile) {
    // Nowhere to open it is nothing to link — never a page that is not there.
    const opened = file(workspaceFile);
    if (!opened) return null;
    const title = workspaceFile.line ? `${workspaceFile.path}:${workspaceFile.line}` : workspaceFile.path;
    return { href: opened.path, external: false, title, apply: opened.apply };
  }
  // `external` is decided by the ORIGIN, not by how the href was written: a
  // relative path and this app's own absolute URL name the same page and must
  // behave the same way.
  if (!WEB_PROTOCOLS.has(url.protocol) || url.origin !== page.origin) {
    // Kept verbatim so "Copy link address" gives back what the message said.
    return { href, external: true };
  }
  // In-app, so the app's own path — an absolute URL would make the router
  // treat it as a page load.
  const path = `${url.pathname}${url.search}${url.hash}`;
  const view = resolveViewingSurface(serverId, { pathname: url.pathname, search: url.search });
  const nav = view ? surface(view) : null;
  // A path this app routes but no surface names (a share link, the home hub)
  // is still in-app: pushing it IS the navigation, there is just nothing to
  // select on the way.
  return { href: path, external: false, ...(nav ? { apply: nav.apply } : {}) };
}
