import type { ServerSettingsTab } from '@runhq/ui';
import { TOOLS, resolveToolId, retiredToolSection, retiredToolSettings, type PaneSelection, type ProjectSettingsTarget, type ToolId } from '@runhq/ui';
import {
  ACCOUNT_SETTINGS_SECTIONS,
  isAccountSettingsSection,
  type AccountSettingsSection,
} from './accountSettingsSections';

/**
 * URL segment a chat room's DEEP LINK lives under:
 * `/project/:pid/chat/:channelId`.
 *
 * Chat is not a pane selection — a room opens in the chat dock beside
 * whatever tool the project is on — so this is not a canonical URL the
 * routing hook writes. It is what a notification, a shared link or an
 * `/agent` reply points at: opening it selects the project, settles on its
 * remembered tool, and opens the dock on the room (`useServerTabRouting`).
 *
 * Asserted in serverPath.test.ts to collide with no `TOOLS[...].segment`,
 * so `/project/:pid/<seg>` stays unambiguous — a tab whose segment were `chat`
 * would make a chat URL parse as that tab (or worse, silently shadow it).
 */
export const CHAT_SEGMENT = 'chat';

export interface ParsedTabPath {
  projectId?: string;
  /** The pane selection the URL names, or undefined when it names none. */
  selection?: PaneSelection;
  /**
   * The place in the selected tool (`ToolPlaces`) a RETIRED segment lands
   * on (`RETIRED_TOOLS[id].section`). Only ever set beside that tool's selection.
   */
  toolPlace?: string;
  /**
   * The page of project settings a RETIRED segment lands on
   * (`RETIRED_TOOLS[id].settings`). Only ever set beside a `settings` selection.
   */
  settingsTarget?: ProjectSettingsTarget;
  jobId?: string;
  /** A chat-room deep link: the room to open the chat sidebar on. Never set with `selection`. */
  chatChannelId?: string;
}

/**
 * URL segment of the TOOL LIBRARY — `/project/:pid/tools`.
 *
 * A page of its own rather than a menu: it lists every tool in the catalog,
 * which are enabled here and which are available to add (see
 * `ToolLibraryView`). Like `CHAT_SEGMENT`, `serverPath.test.ts` asserts it
 * collides with no tool's own segment, so `/project/:pid/<seg>` stays
 * unambiguous however many tools the catalog grows to.
 */
export const TOOL_LIBRARY_SEGMENT = 'tools';

/**
 * A deep link INTO the library, at one tool's card — what the chat agent
 * points at when it suggests a tool the user has not enabled. The tool is a
 * query parameter, not a path segment, because it selects nothing: the page
 * is the same page, scrolled.
 */
export const TOOL_LIBRARY_FOCUS_PARAM = 'tool';

/** Build the canonical URL for a project tool (optionally a specific job under the jobs tool). */
export function buildTabPath(serverId: string, projectId: string, tab: ToolId, jobId?: string): string {
  const base = `/server/${serverId}/project/${projectId}/${TOOLS[tab].segment}`;
  return tab === 'jobs' && jobId ? `${base}/${jobId}` : base;
}

/**
 * Where a pull request lives in RunHQ: the project's Git tab, deep-linked
 * (`?pr=N`, read by `GitView`) to that PR on its Pull Requests sub-tab.
 */
export function buildPullRequestPath(serverId: string, projectId: string, prNumber: number): string {
  return `${buildTabPath(serverId, projectId, 'commits')}?pr=${prNumber}`;
}

/**
 * Query parameter naming the deploy open on a project's Deploy tab —
 * `/deploy?run=<deploy id>`, read and kept current by `useDeployRunLink`.
 */
export const DEPLOY_RUN_PARAM = 'run';

/** One deploy, open on its project's Deploy tab: the link "Copy link" shares. */
export function buildDeployRunPath(serverId: string, projectId: string, deployId: string): string {
  return `${buildTabPath(serverId, projectId, 'deploy')}?${DEPLOY_RUN_PARAM}=${encodeURIComponent(deployId)}`;
}

/**
 * A branch's commits: the project's Git tab, Branches sub-tab, with the
 * branch selected (GitView reads `?branch=`).
 */
export function buildBranchCommitsPath(serverId: string, projectId: string, branch: string): string {
  return `${buildTabPath(serverId, projectId, 'commits')}?branch=${encodeURIComponent(branch)}`;
}

/** The tool library's URL, optionally scrolled to one tool's card. */
export function buildToolLibraryPath(serverId: string, projectId: string, focusTool?: ToolId): string {
  const base = `/server/${serverId}/project/${projectId}/${TOOL_LIBRARY_SEGMENT}`;
  return focusTool ? `${base}?${TOOL_LIBRARY_FOCUS_PARAM}=${focusTool}` : base;
}

/**
 * The canonical URL for ANY pane selection — the `buildTabPath` generalisation
 * the routing hook drives the URL from. `buildTabPath` stays for the call sites
 * that already hold a known `ToolId` and would otherwise have to wrap it in a
 * union just to unwrap it again here.
 */
export function buildSelectionPath(
  serverId: string,
  projectId: string,
  selection: PaneSelection,
  jobId?: string,
): string {
  return selection.kind === 'library'
    ? buildToolLibraryPath(serverId, projectId)
    : buildTabPath(serverId, projectId, selection.tab, jobId);
}

/** A chat room's deep link — see `CHAT_SEGMENT`. */
export function buildChatDeepLink(serverId: string, projectId: string, channelId: string): string {
  return `/server/${serverId}/project/${projectId}/${CHAT_SEGMENT}/${channelId}`;
}

/**
 * The link to ANY chat room — what "Share link" in the chat sidebar copies
 * and what a mention notification opens. A room that belongs to a project
 * is linked through its project (`buildChatDeepLink`); a room outside any
 * project has no project segment to hang from, so it is linked through the
 * `/channel/:cid` route, which `useServerTabRouting` opens in the sidebar
 * the same way (over the current project's remembered tool).
 */
export function buildChatRoomLink(serverId: string, projectId: string | null | undefined, channelId: string): string {
  return projectId
    ? buildChatDeepLink(serverId, projectId, channelId)
    : `/server/${serverId}/channel/${channelId}`;
}

/**
 * A project's TAB-LESS URL — "open this project, selection unspecified".
 *
 * It is the addressable ENTRY point for a project — what Server settings ›
 * Projects opens a project by, and what a link to "the project" points at.
 * `useServerTabRouting`
 * resolves it to the project's remembered selection (the canonical
 * `buildSelectionPath` URL) once the persisted layout has hydrated, which is
 * why it must NOT be read as naming a selection of its own.
 *
 * Navigations that already know the selection build `buildSelectionPath` /
 * `buildTabPath` instead.
 */
export function buildProjectPath(serverId: string, projectId: string): string {
  return `/server/${serverId}/project/${projectId}`;
}

/**
 * The sections of the Home hub — the ACCOUNT-level landing that sits above
 * every server: the cross-server Dashboard (every server as a card), the PR
 * reviews cockpit, the marketing portfolio, and every account-settings
 * section rendered in place. The hub's URL still hangs off a server
 * (`/server/:id/home/…`) so the shell it renders inside stays connected, but
 * nothing in it is scoped to that server.
 *
 * The account-settings sections are addressed as `settings/<section>` so a
 * hub section is always one string: `buildServerHomePath(id, 'settings/usage')`
 * and `section === 'settings/usage'` need no second parameter or comparator.
 * `serverHomeSettingsSection()` unpacks the settings section when rendering.
 *
 * The server-scoped Dashboard (the project grid) is NOT one of these — see
 * `buildServerDashboardPath`.
 */
export type ServerHomeSection = 'dashboard' | 'pulls' | 'marketing' | `settings/${AccountSettingsSection}`;

/** Every hub section, in nav order: the three cross-server pages, then the account sections. */
export const SERVER_HOME_SECTIONS: readonly ServerHomeSection[] = [
  'dashboard',
  'pulls',
  'marketing',
  ...ACCOUNT_SETTINGS_SECTIONS.map((s): ServerHomeSection => `settings/${s}`),
];

const SERVER_HOME_SECTION_SET = new Set<string>(SERVER_HOME_SECTIONS);

/**
 * Retired hub URLs and where they live now: the old server roster's cards are
 * the Dashboard's cards; the old hub Billing page is the Billing account
 * section. Old links (bookmarks, notification deep links) land there.
 */
const LEGACY_HOME_SEGMENTS: Record<string, ServerHomeSection> = {
  servers: 'dashboard',
  billing: 'settings/billing',
};

/**
 * The hub's URL for a section. The Dashboard is the hub's landing, so it IS
 * the bare `/home`; Account is the settings group's landing, so it is the bare
 * `/home/settings`. Every other section gets its explicit segment(s).
 */
export function buildServerHomePath(serverId: string, section: ServerHomeSection = 'dashboard'): string {
  const base = `/server/${serverId}/home`;
  if (section === 'dashboard') return base;
  if (section === 'settings/account') return `${base}/settings`;
  return `${base}/${section}`;
}

/** True when `pathname` is one of this server's addresses: `/server/<serverId>` or below it. */
export function isOnServer(serverId: string, pathname: string): boolean {
  const base = `/server/${serverId}`;
  return pathname === base || pathname.startsWith(`${base}/`);
}

/** Parse the hub section from a pathname; null when it isn't a home path for this server. */
export function parseServerHomeSection(serverId: string, pathname: string): ServerHomeSection | null {
  const sub = pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
  const parts = sub.split('/').filter(Boolean);
  if (parts[0] !== 'home') return null;
  const rest = parts.slice(1).join('/');
  if (rest === '') return 'dashboard';
  if (rest === 'settings') return 'settings/account';
  if (rest in LEGACY_HOME_SEGMENTS) return LEGACY_HOME_SEGMENTS[rest];
  return SERVER_HOME_SECTION_SET.has(rest) ? (rest as ServerHomeSection) : null;
}

/** True when `pathname` is the Home hub (any section) for the given server. */
export function isServerHomePath(serverId: string, pathname: string): boolean {
  return parseServerHomeSection(serverId, pathname) !== null;
}

/** The account-settings section a `settings/…` hub section names; null for the other sections. */
export function serverHomeSettingsSection(section: ServerHomeSection): AccountSettingsSection | null {
  if (!section.startsWith('settings/')) return null;
  const inner = section.slice('settings/'.length);
  return isAccountSettingsSection(inner) ? inner : null;
}

/**
 * True when `pathname` is the RETIRED Agents project tab
 * (`/project/:pid/agents`). Agents are the server's, not a project's, so the
 * tab became the Agents section of Server settings; ServerPage redirects old
 * links there (`buildServerSettingsPath(serverId, 'agents')`).
 */
export function isLegacyProjectAgentsPath(serverId: string, pathname: string): boolean {
  const sub = pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
  const parts = sub.split('/').filter(Boolean);
  return parts.length === 3 && parts[0] === 'project' && parts[2] === 'agents';
}

/**
 * The Dashboard — the server-scoped project grid. A URL-driven page of its own
 * (like server settings below) rather than a section of the home hub: it is the
 * one surface here that needs the connected server's live data, and it sits in
 * the pane's server menu directly above Server settings.
 */
export function buildServerDashboardPath(serverId: string): string {
  return `/server/${serverId}/dashboard`;
}

/** True when `pathname` is the dashboard page for the given server. */
export function isServerDashboardPath(serverId: string, pathname: string): boolean {
  const sub = pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
  const parts = sub.split('/').filter(Boolean);
  return parts.length === 1 && parts[0] === 'dashboard';
}

/**
 * The server-wide Reports — every project's task activity in one place, opened
 * from the Server Dashboard's Reports card. A URL-driven page like the
 * Dashboard (never a `currentPage` overlay, which nothing but its own back
 * button reset and so sat over whatever tool you picked next). Each project
 * also has its own Reports tool, scoped to that project.
 */
export function buildServerReportsPath(serverId: string): string {
  return `/server/${serverId}/reports`;
}

/** True when `pathname` is the server-wide Reports page for the given server. */
export function isServerReportsPath(serverId: string, pathname: string): boolean {
  const sub = pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
  const parts = sub.split('/').filter(Boolean);
  return parts.length === 1 && parts[0] === 'reports';
}

/**
 * Every section of the server-settings page, in no particular order — the
 * single source of truth shared by the page itself (which renders the sections
 * and validates `?section=`) and by callers that deep-link into one.
 */
export const SERVER_SETTINGS_SECTIONS = [
  'general',
  'projects',
  'machine',
  'usage',
  'storage',
  'agent-defaults',
  'jobs',
  'agents',
  'inference',
  'ai-models',
  'browser',
  'remote-browser',
  'tools',
  'prompts',
  'secrets',
  'github',
  'team',
  'roles',
  'security',
  'ports',
  'logs',
  'migrations',
] as const satisfies readonly ServerSettingsTab[];

export type ServerSettingsSection = (typeof SERVER_SETTINGS_SECTIONS)[number];

/** Narrow an untrusted value (a URL query param) to a known settings section. */
export function isServerSettingsSection(value: string | null | undefined): value is ServerSettingsSection {
  return !!value && (SERVER_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/**
 * Server settings is a URL-driven page (like the home hub above), NOT a
 * store-driven overlay — so navigating anywhere else (server home, a project
 * tab) naturally replaces it instead of leaving it pinned over the new view.
 *
 * A `section` deep-links straight to that section via the same `?section=`
 * param the page keeps in sync as the user clicks around inside it. 'general'
 * is the page's default and is left implicit, matching what the page writes
 * back to the URL — so the two never disagree about the canonical link.
 */
export function buildServerSettingsPath(serverId: string, section?: ServerSettingsSection): string {
  const base = `/server/${serverId}/settings`;
  return section && section !== 'general' ? `${base}?section=${section}` : base;
}

/**
 * Blocks INSIDE a settings section that something elsewhere in the app links
 * straight to. A section is a page of its own; some of them are long enough
 * that "the section" is not a useful destination, so a link that dropped the
 * reader at its top would leave them hunting.
 *
 * An anchor carries the section it lives in, so a link built from one can
 * never name a section that will not render its block. The page keys the
 * block's `id` off the same entry and scrolls it into view once the section
 * has loaded it (`ServerSettings`).
 */
export const SERVER_SETTINGS_ANCHORS = {
  /** The CPU / memory admission queue toggles — what a queued job is waiting on. */
  jobQueue: { section: 'jobs', id: 'job-queue' },
} as const satisfies Record<string, { section: ServerSettingsSection; id: string }>;

export type ServerSettingsAnchor = (typeof SERVER_SETTINGS_ANCHORS)[keyof typeof SERVER_SETTINGS_ANCHORS];

const SERVER_SETTINGS_ANCHOR_IDS = new Set<string>(Object.values(SERVER_SETTINGS_ANCHORS).map((a) => a.id));

/** Narrow an untrusted value (a URL hash without its `#`) to a declared anchor id. */
export function isServerSettingsAnchorId(value: string | null | undefined): value is ServerSettingsAnchor['id'] {
  return !!value && SERVER_SETTINGS_ANCHOR_IDS.has(value);
}

/**
 * A deep link to one block of the settings page: the section's own link with
 * the block's id as the URL hash, which the page reads on arrival.
 */
export function buildServerSettingsAnchorPath(serverId: string, anchor: ServerSettingsAnchor): string {
  return `${buildServerSettingsPath(serverId, anchor.section)}#${anchor.id}`;
}

/** True when `pathname` is the server-settings page for the given server. */
export function isServerSettingsPath(serverId: string, pathname: string): boolean {
  const sub = pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
  const parts = sub.split('/').filter(Boolean);
  return parts.length === 1 && parts[0] === 'settings';
}

/**
 * Map a channel to the project tab it now lives under. Standalone chat channels
 * were removed, so an unmatched/chat channel falls back to the jobs tab. Shared
 * by the URL→store routing and the server-home navigation handlers so a channel
 * always resolves to the same tab everywhere.
 */
export function tabForChannelType(type: string | undefined, name: string | undefined): ToolId {
  const effective = type && type !== 'chat' ? type : name;
  switch (effective) {
    case 'todo':
      return 'todo';
    case 'browser':
    case 'preview':
      return 'preview';
    case 'files':
      return 'files';
    default:
      return 'jobs';
  }
}

/**
 * Parse a pathname under a given server into its project / selection / job
 * parts. Returns `{}` if it's not a project path at all.
 */
export function parseTabPath(serverId: string, pathname: string): ParsedTabPath {
  const sub = pathname.replace(`/server/${serverId}`, '').replace(/^\//, '');
  const parts = sub.split('/').filter(Boolean);
  if (parts[0] !== 'project' || !parts[1]) return {};
  const projectId = parts[1];
  const seg = parts[2];
  if (seg === TOOL_LIBRARY_SEGMENT) {
    // The library names a selection of its own — it is a page, not a tool.
    return { projectId, selection: { kind: 'library' } };
  }
  if (seg === CHAT_SEGMENT) {
    // Chat names NO selection: the caller settles on the project's
    // remembered tool and opens the sidebar on the room a deep link names
    // (a bare `/chat`, from when Chat was briefly a tab, names nothing).
    const channelId = parts[3];
    return channelId ? { projectId, chatChannelId: channelId } : { projectId };
  }
  // resolveToolId also maps retired segments (e.g. the old `pulls` URL → the
  // unified Git tab; a tool folded into another's settings → that settings
  // page) so bookmarked links keep working.
  const settingsTarget = retiredToolSettings(seg);
  const tab = settingsTarget ? 'settings' : resolveToolId(seg);
  const toolPlace = retiredToolSection(seg);
  return {
    projectId,
    selection: tab ? { kind: 'tab', tab } : undefined,
    ...(toolPlace ? { toolPlace } : {}),
    ...(settingsTarget ? { settingsTarget } : {}),
    jobId: tab === 'jobs' ? parts[3] : undefined,
  };
}
