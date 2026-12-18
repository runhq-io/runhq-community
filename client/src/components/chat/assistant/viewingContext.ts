/**
 * What the user is LOOKING AT while they talk to an agent in the chat sidebar.
 *
 * The exact mirror of `assistantNavigation.ts`: that turns a surface the agent
 * names into a page; this turns the page the user is on back into a surface
 * the agent can name. One vocabulary both ways (`AssistantSurface`), so the
 * agent reads "you are on project X's Jobs tab, job <id>" in the same ids it
 * would use to send someone there — no second registry of page names, and
 * every id it is handed is one it can act on.
 *
 * It is derived from the URL rather than assembled from the stores, because
 * the URL is this app's own description of where the user is: the routing hook
 * keeps it canonical (`buildSelectionPath`), `?section=` is where a settings
 * page keeps its open section, and the stores that look like they know are not
 * dependable for reading — `appStore.projectSettingsSection` is a consume-once
 * deep link that resets to null the moment the page applies it, and
 * `jobStore.selectedJobId` is a single global shared by every project. The
 * stores are asked only for what the URL has not got: NAMES, and a tool's
 * open place (`tabStore.getToolPlace` — a section or one of its views — what
 * a tool with `ToolPlaces` keeps inside its tab without a URL of its own).
 *
 * `resolveViewingContext` is pure so the whole mapping is testable without a
 * router or a store; `useViewingContext` is the live wiring.
 */
import { useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { parseProjectSettingsTarget, resolveToolId, TOOLS, useConnectionStore, useJobStore, useProjectStore, useTabStore, type ToolId } from '@runhq/ui';
import { assistantSurfaceProjectId, type AssistantContext, type AssistantSurface } from '@runhq/server-protocol';
import {
  isServerDashboardPath,
  isServerReportsPath,
  isServerSettingsPath,
  isServerSettingsSection,
  parseServerHomeSection,
  parseTabPath,
  TOOL_LIBRARY_FOCUS_PARAM,
} from '../../../pages/serverPath';
import { humanizeSection, projectSettingsLabels, toolSectionLabel } from './sectionLabel';

/** What the URL cannot supply — looked up per id, so a missing name is just a missing name. */
export interface ViewingLookups {
  projectName: (projectId: string) => string | null;
  jobName: (jobId: string) => string | null;
  /** The place (`ToolPlaces`) a project's tool has open; undefined for a tool without places. */
  toolPlace: (projectId: string, tool: ToolId) => string | undefined;
}

export interface BrowserLocation {
  pathname: string;
  /** The query string, with or without its leading `?`. */
  search: string;
}

/** The names of the ids ONE surface holds — what a lookup produced for it. */
interface ResolvedNames {
  projectName: string | null;
  jobName: string | null;
}

/**
 * The page `location` names — the surface alone, with no store reads.
 *
 * Separate from the naming step so the live hook can find the surface first
 * and then subscribe to just the two names it needs. Reading whole store maps
 * would re-render the sidebar on every job tick.
 *
 * Exported because it is the one mapping from a URL back to a surface: a link
 * written in a chat message is a URL, and taking it in-app means knowing what
 * it names (see `chatHrefs`).
 */
export function resolveViewingSurface(serverId: string | null, location: BrowserLocation): AssistantSurface | null {
  return serverId ? resolveSurface(serverId, location.pathname, new URLSearchParams(location.search)) : null;
}

/**
 * The surface narrowed by what the URL does not hold: on a tool with places,
 * the one it has open — the CRM's "People" and "Campaigns" are different
 * conversations.
 */
function placeSurface(view: AssistantSurface | null, toolPlace: ViewingLookups['toolPlace']): AssistantSurface | null {
  if (view?.kind !== 'project_tab') return view;
  const tool = resolveToolId(view.tab);
  const place = tool ? toolPlace(view.projectId, tool) : undefined;
  return place ? { ...view, section: place } : view;
}

/** The names a surface needs, pulled out of a lookup. */
function namesForSurface(view: AssistantSurface | null, names: ViewingLookups): ResolvedNames {
  const projectId = assistantSurfaceProjectId(view);
  return {
    projectName: projectId ? names.projectName(projectId) : null,
    jobName: view?.kind === 'job' ? names.jobName(view.jobId) : null,
  };
}

/** The surface and its names as one context — what the header shows and a message carries. */
function describeViewingContext(
  view: AssistantSurface | null,
  location: BrowserLocation,
  names: ResolvedNames,
): AssistantContext {
  const { pathname } = location;
  if (!view) return { view: null, label: null, projectName: null, jobName: null, pathname };
  return {
    view,
    label: labelFor(view, names),
    projectName: names.projectName,
    jobName: names.jobName,
    pathname,
  };
}

/**
 * The page `location` names, as a surface plus the line to show the user.
 * Null when there is no connected server to resolve paths against.
 */
export function resolveViewingContext(
  serverId: string | null,
  location: BrowserLocation,
  lookups: ViewingLookups,
): AssistantContext | null {
  if (!serverId) return null;
  const view = placeSurface(resolveViewingSurface(serverId, location), lookups.toolPlace);
  return describeViewingContext(view, location, namesForSurface(view, lookups));
}

/**
 * The surface a pathname names, or null when the URL names none.
 *
 * Purely the URL: no names, no stores. `params` is its query string, which is
 * where a settings page keeps the section it has open.
 */
function resolveSurface(serverId: string, pathname: string, params: URLSearchParams): AssistantSurface | null {
  const project = parseTabPath(serverId, pathname);
  if (project.projectId) {
    // A project path with no tab is a way-point, not a page: the bare project
    // URL and a chat deep link both settle on the remembered tool a moment
    // later, and naming a surface here would name the wrong one.
    if (!project.selection) return null;
    const { projectId } = project;
    // The TOOL LIBRARY is a page of its own, not a tool: someone on it is
    // shopping for a tool, which is worth the agent knowing — it is the one
    // place where "there is a tool for that" is the answer they came for.
    if (project.selection.kind === 'library') {
      const tool = resolveToolId(params.get(TOOL_LIBRARY_FOCUS_PARAM));
      return { kind: 'tool_library', projectId, ...(tool ? { tool } : {}) };
    }
    const tab = project.selection.tab;

    if (tab === 'jobs' && project.jobId) return { kind: 'job', projectId, jobId: project.jobId };
    if (tab === 'settings') {
      // The settings page mirrors its open place into `?section=` (+ `&tab=` in
      // the CRM) and leaves them off for its default, so a bare settings URL is
      // General.
      const place = parseProjectSettingsTarget(params.get('section'), params.get('tab')) ?? { section: 'general' };
      return { kind: 'project_settings', projectId, section: place.section, ...(place.tab ? { tab: place.tab } : {}) };
    }
    return { kind: 'project_tab', projectId, tab };
  }

  if (isServerSettingsPath(serverId, pathname)) {
    const raw = params.get('section');
    return { kind: 'server_settings', section: isServerSettingsSection(raw) ? raw : 'general' };
  }
  if (isServerDashboardPath(serverId, pathname)) return { kind: 'dashboard' };
  if (isServerReportsPath(serverId, pathname)) return { kind: 'server_reports' };

  const home = parseServerHomeSection(serverId, pathname);
  return home ? { kind: 'home', section: home } : null;
}

/** How a breadcrumb's parts are joined into the one line `label` carries. */
const CRUMB_SEPARATOR = ' › ';

/**
 * The breadcrumb for a surface, in PARTS: `['initech-mono', 'Jobs', 'fix login']`.
 *
 * Parts rather than one string because a part is a NAME, and a name is free
 * to be anything — a project may be called "Jobs", or have a `›` in it — so
 * only the builder can say where one crumb ends and the next begins. Joining
 * happens once, at the end (`labelFor`).
 *
 * Where a surface belongs to a project, that project is ALWAYS the first part
 * — `assistantSurfaceProjectId` is the test for it. A project whose name has
 * not loaded is named by its id; a job with no name yet simply drops off the
 * end rather than showing a bare id to a human.
 */
function breadcrumbFor(view: AssistantSurface, names: ResolvedNames): string[] {
  const project = (projectId: string) => names.projectName ?? projectId;
  const toolLabel = (tool: string) => TOOLS[tool as ToolId]?.label ?? tool;
  switch (view.kind) {
    case 'job':
      return [project(view.projectId), TOOLS.jobs.label, ...(names.jobName ? [names.jobName] : [])];
    case 'project_settings':
      return [
        project(view.projectId),
        TOOLS.settings.label,
        ...projectSettingsLabels(parseProjectSettingsTarget(view.section ?? 'general', view.tab) ?? { section: 'general' }),
      ];
    case 'project_tab':
      return [project(view.projectId), toolLabel(view.tab), ...(view.section ? [toolSectionLabel(view.tab, view.section)] : [])];
    case 'task':
      return [project(view.projectId), TOOLS.todo.label];
    case 'server_settings':
      return ['Server settings', humanizeSection(view.section ?? 'general')];
    case 'home': {
      const section = view.section ?? 'dashboard';
      return section === 'dashboard' ? ['Home'] : ['Home', humanizeSection(section.replace(/^settings\//, ''))];
    }
    case 'dashboard':
      return ['Dashboard'];
    case 'server_reports':
      return ['Server Reports'];
    case 'chat_room':
      return ['Chat'];
    case 'tool_library':
      // Named for the card they are on when they are on one — "shopping for
      // Revenue" is a different question from "browsing the library".
      return [project(view.projectId), 'Tool library', ...(view.tool ? [toolLabel(view.tool)] : [])];
  }
}

/** The one line the wire carries: the whole breadcrumb, project and all. */
function labelFor(view: AssistantSurface, names: ResolvedNames): string {
  return breadcrumbFor(view, names).join(CRUMB_SEPARATOR);
}

/**
 * The same breadcrumb as the chat dock's header SHOWS it: without the leading
 * project crumb when the page's project is the one the header already names
 * on the line above it.
 *
 * The wire is untouched — `label` still carries the whole breadcrumb, because
 * the agent has no line above to read it from. This is only about the two
 * lines side by side: the header's first line is `project › # room`, so
 * repeating that project at the head of the second is not context, it is the
 * same word twice.
 *
 * It is dropped only when the projects MATCH. A chat in one project beside a
 * page in another — and any chat with no project at all — keeps the crumb,
 * since there the page's project is the one thing the line above does not
 * say. The comparison is on ids (`assistantSurfaceProjectId`), and the crumb
 * removed is the first PART of the breadcrumb, never a prefix chopped off a
 * string: a project may be called "Jobs", or have a `›` in its name, so only
 * the builder knows where the first crumb ends.
 */
export function viewingHeaderLine(
  context: AssistantContext | null | undefined,
  /** The project the shown CHAT belongs to; null for a server-wide chat. */
  chatProjectId: string | null,
): string | null {
  const view = context?.view;
  if (!view) return null;
  const crumbs = breadcrumbFor(view, {
    projectName: context?.projectName ?? null,
    jobName: context?.jobName ?? null,
  });
  const pageProjectId = assistantSurfaceProjectId(view);
  const redundant = pageProjectId !== null && pageProjectId === chatProjectId;
  // A surface whose breadcrumb is ONLY its project would vanish entirely;
  // there is none today, and if one appears it keeps its name rather than
  // rendering an empty line.
  const shown = redundant && crumbs.length > 1 ? crumbs.slice(1) : crumbs;
  return shown.join(CRUMB_SEPARATOR);
}

/** What the URL cannot supply, read from the live stores. */
function storeLookups(): ViewingLookups {
  return {
    projectName: (id) => useProjectStore.getState().projects.get(id)?.name ?? null,
    jobName: (id) => useJobStore.getState().jobs.get(id)?.name ?? null,
    toolPlace: (id, tool) => useTabStore.getState().getToolPlace(id, tool),
  };
}

/**
 * The viewing context AT THIS INSTANT — what a message carries.
 *
 * Read imperatively from `window.location` at send time rather than from a
 * render, because the page the user means is the one on screen when they hit
 * Enter: a value captured by a render could be a URL they have already left.
 */
export function currentViewingContext(): AssistantContext | null {
  return resolveViewingContext(
    useConnectionStore.getState().serverId,
    { pathname: window.location.pathname, search: window.location.search },
    storeLookups(),
  );
}

/**
 * The live viewing context, for display: the router's URL, named from the
 * stores.
 *
 * The surface is found from the URL first, and only what it needs is then
 * subscribed to — its two NAMES, and the open place on a tool with places. Each
 * selector returns a string, so the sidebar re-renders when that changes and
 * not on every job-store tick.
 */
export function useViewingContext(): AssistantContext | null {
  const serverId = useConnectionStore((s) => s.serverId);
  const location = useLocation();
  const { pathname, search } = location;

  const urlView = useMemo(
    () => resolveViewingSurface(serverId, { pathname, search }),
    [serverId, pathname, search],
  );
  const urlTool = urlView?.kind === 'project_tab' ? resolveToolId(urlView.tab) : undefined;
  const urlProjectId = urlView?.kind === 'project_tab' ? urlView.projectId : null;
  // getToolPlace, not the raw maps: the defaults are the store's to say.
  const place = useTabStore((s) => (urlProjectId && urlTool ? s.getToolPlace(urlProjectId, urlTool) : undefined));
  const view = useMemo(
    () => (place ? placeSurface(urlView, () => place) : urlView),
    [urlView, place],
  );
  const projectId = assistantSurfaceProjectId(view);
  const jobId = view?.kind === 'job' ? view.jobId : null;
  const projectName = useProjectStore((s) => (projectId ? s.projects.get(projectId)?.name ?? null : null));
  const jobName = useJobStore((s) => (jobId ? s.jobs.get(jobId)?.name ?? null : null));

  return useMemo(
    () => (serverId ? describeViewingContext(view, { pathname, search }, { projectName, jobName }) : null),
    [serverId, view, pathname, search, projectName, jobName],
  );
}
