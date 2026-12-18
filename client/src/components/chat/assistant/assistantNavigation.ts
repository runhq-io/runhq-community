/**
 * Where the assistant's `navigate` tool can take the browser.
 *
 * The assistant names a SURFACE (`AssistantNavigateTarget`, declared in the
 * protocol); this resolves it into what the shell actually does to get there
 * — the store selections the routing layer keys on, and the URL to push. It
 * validates every id against the client's own registries (tabs, settings
 * sections, hub sections), so a hallucinated section becomes an error the
 * model can read rather than a blank page.
 *
 * Pure apart from `apply`, which performs the store writes; the URL is
 * computed up front so a test can assert it without a router.
 *
 * `label` is the action-log line for the navigation that happened ("Opened
 * Server settings › Team") — the same wording the UI uses for the surface,
 * taken from the tab registry rather than restated here.
 *
 * `focus` is the anchor (`ASSISTANT_ANCHORS`) to highlight once the page is
 * open; it is checked here, with the rest of the target, so an anchor no page
 * renders is refused before anything navigates.
 */
import {
  resolveToolDestination,
  isDeploySettingsTab,
  isToolId,
  LIBRARY_SELECTION,
  parseProjectSettingsTarget,
  resolveToolId,
  TOOLS,
  useAppStore,
  useChannelStore,
  useJobStore,
  useProjectStore,
  useTabStore,
  useChatDockStore,
} from '@runhq/ui';
import { isAssistantAnchor, type AssistantAnchorId, type AssistantNavigateTarget } from '@runhq/server-protocol';
import { humanizeSection as humanize, projectSettingsLabels, toolSectionLabel } from './sectionLabel';
import {
  buildServerDashboardPath,
  buildServerReportsPath,
  buildServerHomePath,
  buildServerSettingsPath,
  buildTabPath,
  buildToolLibraryPath,
  isServerSettingsSection,
  SERVER_HOME_SECTIONS,
  type ServerHomeSection,
} from '../../../pages/serverPath';

export type ResolvedNavigation =
  | { ok: true; path: string; label: string; apply: () => void; focus?: AssistantAnchorId }
  | { ok: false; error: string };

function projectExists(projectId: string): boolean {
  return useProjectStore.getState().projects.has(projectId);
}

/** Resolve a navigate target for a server; `serverId` is the connected server. */
export function resolveAssistantNavigation(serverId: string, target: AssistantNavigateTarget): ResolvedNavigation {
  if (target.focus !== undefined && !isAssistantAnchor(target.focus)) {
    return { ok: false, error: `Unknown focus anchor "${String(target.focus)}"` };
  }
  const resolved = resolveSurface(serverId, target);
  return resolved.ok && target.focus ? { ...resolved, focus: target.focus } : resolved;
}

/** The surface part of the target — everything but `focus`. */
function resolveSurface(serverId: string, target: AssistantNavigateTarget): ResolvedNavigation {
  switch (target.kind) {
    case 'project_tab': {
      if (!projectExists(target.projectId)) return { ok: false, error: `No project with id ${target.projectId}` };
      if (!isToolId(target.tab)) return { ok: false, error: `Unknown tab "${target.tab}"` };
      const tab = target.tab;
      // A section names a place in the tool's own strip (`ToolPlaces`) — a
      // section, or one of its views. An older server's retired ids resolve
      // to today's; the ones that left the tool for its settings open
      // Project settings there.
      const destination = target.section === undefined ? undefined : resolveToolDestination(tab, target.section);
      if (target.section !== undefined && destination === undefined) {
        return { ok: false, error: `The ${TOOLS[tab].label} tab has no section "${target.section}"` };
      }
      if (destination?.kind === 'settings') {
        return resolveSurface(serverId, { kind: 'project_settings', projectId: target.projectId, ...destination.target });
      }
      const section = destination?.place;
      return {
        ok: true,
        path: buildTabPath(serverId, target.projectId, tab),
        label: section ? `Opened ${TOOLS[tab].label} › ${toolSectionLabel(tab, section)}` : `Opened the ${TOOLS[tab].label} tab`,
        apply: () => {
          useAppStore.getState().setCurrentPage('home');
          useProjectStore.getState().selectProject(target.projectId);
          // Give the tool a tab BEFORE selecting it. The strip renders
          // `stripTabs`, and a project shows a subset of the library — so
          // selecting a tool the strip does not carry set a selection nothing
          // could display, and "take me to Deploy" left the page where it was.
          // `showTab` is a no-op when the tab is already there.
          useTabStore.getState().showTab(target.projectId, tab);
          if (section) useTabStore.getState().openToolPlace(target.projectId, tab, section);
          else useTabStore.getState().selectTab(target.projectId, tab);
        },
      };
    }
    case 'job': {
      if (!projectExists(target.projectId)) return { ok: false, error: `No project with id ${target.projectId}` };
      return {
        ok: true,
        path: buildTabPath(serverId, target.projectId, 'jobs', target.jobId),
        label: 'Opened the job',
        apply: () => {
          useAppStore.getState().setCurrentPage('home');
          useProjectStore.getState().selectProject(target.projectId);
          useTabStore.getState().selectTab(target.projectId, 'jobs');
          useJobStore.getState().selectJob(target.jobId);
        },
      };
    }
    case 'task': {
      if (!projectExists(target.projectId)) return { ok: false, error: `No project with id ${target.projectId}` };
      return {
        ok: true,
        path: `${buildTabPath(serverId, target.projectId, 'todo')}?todo=${encodeURIComponent(target.taskId)}`,
        label: 'Opened the ticket',
        apply: () => {
          useAppStore.getState().setCurrentPage('home');
          useProjectStore.getState().selectProject(target.projectId);
          useTabStore.getState().selectTab(target.projectId, 'todo');
        },
      };
    }
    case 'project_settings': {
      if (!projectExists(target.projectId)) return { ok: false, error: `No project with id ${target.projectId}` };
      // The parse boundary: retired ids (`stripe`, the CRM's `install`, …)
      // from older servers and conversations land where they are today.
      const place = target.section === undefined ? null : parseProjectSettingsTarget(target.section, target.tab);
      if (target.section !== undefined && !place) {
        return { ok: false, error: `Unknown project settings section "${target.section}"` };
      }
      // A tab must land: on a tab of its section, or (a retired one) wherever it moved.
      if (place && target.tab !== undefined && place.tab === undefined && place.section === target.section) {
        return { ok: false, error: `Unknown ${projectSettingsLabels(place)[0]} settings tab "${target.tab}"` };
      }
      const params = new URLSearchParams();
      if (place && place.section !== 'general') params.set('section', place.section);
      if (place?.tab) params.set('tab', place.tab);
      const query = params.toString() ? `?${params.toString()}` : '';
      return {
        ok: true,
        path: `${buildTabPath(serverId, target.projectId, 'settings')}${query}`,
        label: ['Opened Project settings', ...(place ? projectSettingsLabels(place) : [])].join(' › '),
        apply: () => {
          useAppStore.getState().setCurrentPage('home');
          useProjectStore.getState().selectProject(target.projectId);
          useTabStore.getState().selectTab(target.projectId, 'settings');
          if (place) useAppStore.getState().setProjectSettingsSection(place.section, place.tab);
        },
      };
    }
    case 'server_settings': {
      if (target.section !== undefined && !isServerSettingsSection(target.section)) {
        return { ok: false, error: `Unknown server settings section "${target.section}"` };
      }
      const section = target.section;
      return {
        ok: true,
        path: buildServerSettingsPath(serverId, section),
        label: `Opened Server settings${section ? ` › ${humanize(section)}` : ''}`,
        apply: () => { useAppStore.getState().setServerSettingsTab(null); },
      };
    }
    case 'home': {
      const section = (target.section ?? 'dashboard') as ServerHomeSection;
      if (!SERVER_HOME_SECTIONS.includes(section)) return { ok: false, error: `Unknown home section "${target.section}"` };
      return {
        ok: true,
        path: buildServerHomePath(serverId, section),
        label: `Opened Home${target.section ? ` › ${humanize(section.replace(/^settings\//, ''))}` : ''}`,
        apply: () => {},
      };
    }
    case 'dashboard':
      return { ok: true, path: buildServerDashboardPath(serverId), label: 'Opened the Dashboard', apply: () => {} };
    case 'server_reports':
      return { ok: true, path: buildServerReportsPath(serverId), label: 'Opened Server Reports', apply: () => {} };
    case 'tool_library': {
      if (!projectExists(target.projectId)) return { ok: false, error: `No project with id ${target.projectId}` };
      // A named tool is checked against the catalog rather than passed
      // through: the library would simply not scroll for an id nothing
      // renders, and the model would have been told it landed on a card.
      const tool = target.tool === undefined ? undefined : resolveToolId(target.tool);
      if (target.tool !== undefined && !tool) return { ok: false, error: `Unknown tool "${target.tool}"` };
      return {
        ok: true,
        path: buildToolLibraryPath(serverId, target.projectId, tool),
        label: tool ? `Opened the tool library at ${TOOLS[tool].label}` : 'Opened the tool library',
        apply: () => {
          useAppStore.getState().setCurrentPage('home');
          useProjectStore.getState().selectProject(target.projectId);
          // The library is a SELECTION of its own, not a tool — `selectTab`
          // could not name it.
          useTabStore.getState().select(target.projectId, LIBRARY_SELECTION);
        },
      };
    }
    case 'chat_room': {
      const channel = useChannelStore.getState().channels.get(target.channelId);
      if (!channel) return { ok: false, error: `No chat room with id ${target.channelId}` };
      return {
        ok: true,
        path: window.location.pathname,
        label: `Opened #${channel.name}`,
        apply: () => { useChatDockStore.getState().showChannel(target.channelId); },
      };
    }
    default:
      return { ok: false, error: `Unknown navigation target "${String((target as { kind?: unknown }).kind)}"` };
  }
}
