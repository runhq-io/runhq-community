import { create } from 'zustand';
import type { ProjectSettingsSection, ProjectSettingsTab } from '@runhq/server-protocol';
import { isSettingsTabOf } from '@runhq/server-protocol';
import { platform as getPlatform } from '../platform';

// Note: server settings is NOT an AppPage — it's a URL-driven page
// (/server/:id/settings, see client serverPath.ts) so in-app navigation
// replaces it like any other route instead of leaving it pinned on top.
export type AppPage = 'home' | 'dashboard' | 'settings' | 'channel-settings' | 'agent-entity-settings' | 'project-settings' | 'agents';

// Mirrors `SERVER_SETTINGS_SECTIONS` in the client's `pages/serverPath.ts`,
// which declares itself `satisfies readonly ServerSettingsTab[]` — so a
// section added there without a name here fails the typecheck, and a
// programmatic `setServerSettingsTab` can reach every section the page has.
export type ServerSettingsTab =
  | 'general' | 'projects' | 'machine' | 'usage' | 'storage' | 'agent-defaults' | 'jobs' | 'agents' | 'inference' | 'ai-models' | 'browser' | 'remote-browser' | 'tools'
  | 'prompts' | 'secrets' | 'github' | 'team' | 'roles' | 'security' | 'ports' | 'logs' | 'migrations';
export type SettingsTab = 'account' | 'billing' | 'shortcuts' | 'security' | 'data' | 'about';
// Project settings addresses (sections, the tabbed sections' tabs, the
// retired-id aliases) live in the protocol, shared with the tool catalog's requirements
// and the assistant's navigate targets. Re-exported so the UI reaches them
// from one place.
export {
  PROJECT_SETTINGS_SECTIONS,
  DEPLOY_SETTINGS_TABS,
  isDeploySettingsTab,
  isProjectSettingsSection,
  parseProjectSettingsTarget,
  projectSettingsTabs,
  isSettingsTabOf,
  PROJECT_SETTINGS_TOOL_SECTIONS,
  projectSettingsSectionTool,
  toolSettingsSection,
} from '@runhq/server-protocol';
export type { ProjectSettingsSection, DeploySettingsTab, ProjectSettingsTab, ProjectSettingsTarget, SettingsTabOf } from '@runhq/server-protocol';

/**
 * A CRM person handed from somewhere else in the CRM to its Campaigns, ready
 * to call: who (a `crm_people.id` — a sales lead need never have signed into
 * the widget, so it frequently has no `widget_users.id` at all), and which
 * project's CRM asked.
 */
export interface PersonHandoff {
  projectId: string;
  personId: string;
}

interface AppState {
  // State
  currentPage: AppPage;
  serverSettingsTab: ServerSettingsTab | null;
  settingsTab: SettingsTab | null;
  // Deep-link target for ProjectSettingsPage. Consumed-once: the page applies
  // it to its active section then resets to null (mirrors serverSettingsTab).
  projectSettingsSection: ProjectSettingsSection | null;
  // With section 'crm' or 'deploy': the tab to open (null = the section's own
  // default). Set and consumed together with projectSettingsSection.
  projectSettingsTab: ProjectSettingsTab | null;
  // A person's page → the CRM settings' AI calls, ready to call them ("Add to
  // campaign"). Consume-once (the same mechanism as the settings deep links:
  // a tab switch drops the URL's query string, so the intent rides the store)
  // and project-named: CampaignsView drops one raised in another project.
  salesCallPerson: PersonHandoff | null;
  // Anywhere → a person's page in that project's CRM (the softphone's caller
  // card, from any page). Consume-once and project-named, like salesCallPerson.
  crmPerson: PersonHandoff | null;
  // A person's or account's feed → one of their messages, in the CRM settings'
  // Your messages. Consume-once and project-named, like salesCallPerson.
  crmAutomation: { projectId: string; automationId: string } | null;
  showInviteModal: boolean;
  isInitialized: boolean;
  appVersion: string;
  platform: NodeJS.Platform | null;

  // Server version
  latestServerVersion: string | null;

  // Cloud connection
  isConnected: boolean;
  connectionError: string | null;

  // Mobile drawer
  mobileDrawerOpen: boolean;


  // Process manager modal — opened from system-usage panel's process count
  isProcessManagerOpen: boolean;

  // Desktop sidebar collapse — hides server-icon rail + workspace sidebar;
  // a floating expand button is the only affordance when collapsed.
  sidebarCollapsed: boolean;

  // Actions
  setCurrentPage: (page: AppPage) => void;
  setServerSettingsTab: (tab: ServerSettingsTab | null) => void;
  setSettingsTab: (tab: SettingsTab | null) => void;
  /** Deep-link into project settings; `tab` is kept only when it is one of that section's tabs (the CRM's, Deploy's). */
  setProjectSettingsSection: (section: ProjectSettingsSection | null, tab?: ProjectSettingsTab) => void;
  setSalesCallPerson: (handoff: PersonHandoff | null) => void;
  setCrmPerson: (handoff: PersonHandoff | null) => void;
  setCrmAutomation: (handoff: { projectId: string; automationId: string } | null) => void;
  setShowInviteModal: (show: boolean) => void;
  setMobileDrawerOpen: (open: boolean) => void;
  setProcessManagerOpen: (open: boolean) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  initialize: () => Promise<void>;
  setLatestServerVersion: (version: string | null) => void;
  setConnected: (connected: boolean) => void;
  setConnectionError: (error: string | null) => void;
}

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'runhq:sidebarCollapsed';

// sidebarCollapsed is hydrated asynchronously from Platform.Storage during
// initialize() — see action body below. Initial state defaults to `false`;
// on web this means a one-microtask flash to the persisted state. On native
// the persisted state hydrates from AsyncStorage; same behavior.

export const useAppStore = create<AppState>((set) => ({
  // Initial state
  currentPage: 'home',
  serverSettingsTab: null,
  settingsTab: null,
  projectSettingsSection: null,
  projectSettingsTab: null,
  salesCallPerson: null,
  crmPerson: null,
  crmAutomation: null,
  showInviteModal: false,
  isInitialized: false,
  appVersion: '0.0.0',
  platform: null,
  latestServerVersion: null,
  isConnected: false,
  connectionError: null,
  mobileDrawerOpen: false,
  isProcessManagerOpen: false,
  sidebarCollapsed: false,

  // Actions
  setCurrentPage: (page) => set({ currentPage: page }),
  setMobileDrawerOpen: (open) => set({ mobileDrawerOpen: open }),
  setProcessManagerOpen: (open) => set({ isProcessManagerOpen: open }),
  setServerSettingsTab: (tab) => set({ serverSettingsTab: tab }),
  setSettingsTab: (tab) => set({ settingsTab: tab }),
  setProjectSettingsSection: (section, tab) => set({
    projectSettingsSection: section,
    projectSettingsTab:
      section && isSettingsTabOf(section, tab) ? tab : null,
  }),
  setSalesCallPerson: (handoff) => set({ salesCallPerson: handoff }),
  setCrmPerson: (handoff) => set({ crmPerson: handoff }),
  setCrmAutomation: (handoff) => set({ crmAutomation: handoff }),
  setShowInviteModal: (show) => set({ showInviteModal: show }),
  setSidebarCollapsed: (collapsed) => {
    set({ sidebarCollapsed: collapsed });
    // Fire-and-forget: persistence is a cross-session convenience.
    void getPlatform()
      .storage.set(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0')
      .catch(() => {});
  },

  initialize: async () => {
    try {
      // Hydrate persisted sidebar state from Platform.Storage before the rest
      // of init (parallel-safe; doesn't depend on the cloud bridge).
      void getPlatform()
        .storage.get(SIDEBAR_COLLAPSED_STORAGE_KEY)
        .then((raw) => {
          if (raw === '1') set({ sidebarCollapsed: true });
        })
        .catch(() => {});

      const version = await window.server.app.getVersion();
      const platform = await window.server.app.getPlatform();

      // Check current cloud connection status
      const cloudStatus = await window.server.cloud?.getStatus?.();
      const isConnected = cloudStatus === 'connected';

      // Set up cloud connection listeners if available
      if (window.server.cloud?.onConnected) {
        window.server.cloud.onConnected(() => {
          set({ isConnected: true, connectionError: null });
        });
      }

      if (window.server.cloud?.onDisconnected) {
        window.server.cloud.onDisconnected(() => {
          set({ isConnected: false });
        });
      }

      if (window.server.cloud?.onError) {
        window.server.cloud.onError((error: string) => {
          set({ connectionError: error });
        });
      }

      set({
        appVersion: version,
        platform,
        isConnected,
        isInitialized: true,
      });
    } catch (error) {
      console.error('Failed to initialize app:', error);
      set({ isInitialized: true });
    }
  },

  setLatestServerVersion: (version) => set({ latestServerVersion: version }),
  setConnected: (connected) => set({ isConnected: connected }),
  setConnectionError: (error) => set({ connectionError: error }),
}));
